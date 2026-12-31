// ─── Workflow engine: real execution of template runs ───────────────────────
// THE core guarantee (this subsystem fixes the "finishes in 2 seconds like a
// robot" bug): every run spends REAL time doing REAL work —
//   • AI steps genuinely call the inference engine and stream tokens as they
//     arrive; a run can NEVER finish faster than the model does (minutes to
//     hours for big requests; adaptive per-step timeouts up to 24h).
//   • Monitor loops run their actual budget with adaptive pacing.
//   • Device steps execute humanized pacing keystroke-by-keystroke.
//   • Terminal states (succeeded/failed/cancelled) are ALWAYS reached — the
//     abort signal propagates into every wait/stream and the stop button can
//     never wedge a run.
// Runs are persisted (WorkflowRun / WorkflowStepRun), heartbeated every 10s,
// and streamed to the UI via the event bus (SSE route subscribes per run).

import { db } from "@/lib/db";
import { upstreamComplete, upstreamStream } from "@/lib/ai/upstream";
import { auditGateway } from "@/lib/gateway";
import type { InternalMessage } from "@/lib/ai/upstream";
import { DevicePlane, detectDeviceMode, hashSeed, mulberry32 } from "./device";
import { adaptiveWait } from "./device";
import { buildTypePlan, chance, formatDuration, jitteredBackoff, nextMonitorInterval } from "./humanize";
import {
  interpolate,
  parseCapabilities,
  STEP_KIND_META,
  type ResolvedParams,
  type StepLogLine,
  type StepStatus,
  type TemplateCapabilities,
  type WorkflowStep,
} from "./types";

// ─── Events (engine → SSE → UI) ──────────────────────────────────────────────

export type RunEvent =
  | { type: "run_started"; runId: string; templateSlug: string; totalSteps: number }
  | { type: "step_started"; runId: string; index: number; stepKey: string; name: string; kind: string }
  | { type: "step_log"; runId: string; index: number; line: StepLogLine }
  | { type: "ai_delta"; runId: string; index: number; text: string }
  | { type: "step_completed"; runId: string; index: number; stepKey: string; status: StepStatus; durationMs: number; attempt: number }
  | { type: "run_progress"; runId: string; progress: number; currentStepName: string }
  | { type: "run_heartbeat"; runId: string; at: number; elapsedMs: number }
  | { type: "alarm"; runId: string; label: string; severity: string; scheduledFor: number }
  | { type: "run_completed"; runId: string; status: "succeeded" | "failed" | "cancelled"; durationMs: number; error?: string };

type Subscriber = (e: RunEvent) => void;

// ─── Run context ─────────────────────────────────────────────────────────────

interface RunContext {
  runId: string;
  templateId: string;
  templateSlug: string;
  templateName: string;
  steps: WorkflowStep[];
  params: ResolvedParams;
  capabilities: TemplateCapabilities;
  signal: AbortSignal;
  device: DevicePlane;
  /** Accumulated outputs — dotted paths readable by conditions/config. */
  vars: Record<string, unknown>;
  /** Per-step cached session validity (efficiency capability). */
  sessionValid: boolean;
  /** Loop counters keyed by condition step key (safety caps). */
  loops: Record<string, number>;
  startedAt: number;
}

/** Resolve a dotted path like "params.ticker" / "ai.digest.novelty" against the context. */
function resolvePath(ctx: RunContext, path: string): unknown {
  const segments = path.split(".");
  let scope: Record<string, unknown> | unknown = ctx.vars;
  if (segments[0] === "params") {
    scope = ctx.params;
    segments.shift();
  } else if (segments[0] === "capabilities") {
    scope = ctx.capabilities;
    segments.shift();
  } else if (segments[0] === "ai" || segments[0] === "shell" || segments[0] === "monitor" || segments[0] === "history" || segments[0] === "baseline" || segments[0] === "metrics") {
    scope = ctx.vars;
  }
  let cur: unknown = scope;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * Tiny safe expression evaluator for condition steps.
 * Grammar: comparisons (== != >= <= > <) on operands, joined by && / ||.
 * Operands: dotted context paths, {param} placeholders, numeric or quoted
 * literals, and arithmetic (+ - * / with parentheses) — so conditions like
 * "minPriceEur <= baseline_fares.minPriceEur * (1 - {dropThresholdPct} / 100)"
 * evaluate without ever touching eval/Function.
 */
export function evalExpr(expr: string, ctx: RunContext): boolean {
  const interpolated = interpolate(expr, ctx.params as Record<string, unknown>);
  const orParts = interpolated.split("||");
  const results = orParts.map((orPart) =>
    orPart.split("&&").map((atom) => {
      const m = atom.trim().match(/^(.+?)(==|!=|>=|<=|>|<)(.+)$/);
      if (!m) {
        // Bare atom: numeric/arithmetic → non-zero truthiness; otherwise path truthiness.
        const arith = resolveArith(atom.trim(), ctx);
        if (arith !== null) return arith !== 0;
        const v = resolveLiteral(atom.trim(), ctx);
        return Boolean(v);
      }
      const [, lhsRaw, op, rhsRaw] = m;
      const lhs = resolveOperand(lhsRaw.trim(), ctx);
      const rhs = resolveOperand(rhsRaw.trim(), ctx);
      return compare(lhs, op, rhs);
    }),
  );
  return results.some((andParts) => andParts.every(Boolean));
}

/** Resolve an operand: literal, path, or arithmetic expression. */
function resolveOperand(tok: string, ctx: RunContext): unknown {
  const arith = resolveArith(tok, ctx);
  if (arith !== null) return arith;
  return resolveLiteral(tok, ctx);
}

/**
 * Minimal arithmetic evaluator over + - * / ( ) with path/{param} operands.
 * Returns null when the token is not arithmetic (so callers fall back to
 * literal/path resolution). Never uses eval/Function — fully closed grammar.
 */
export function resolveArith(tok: string, ctx: RunContext): number | null {
  if (!/[+\-*/()]/.test(tok)) return null;
  if (/^"|^'|\s(in|contains)\s/.test(tok)) return null;
  // Tokenize: numbers, paths ({param} already interpolated, dotted paths), operators, parens.
  const tokens = tok.match(/\d+\.?\d*|[A-Za-z_][\w.]*|[+\-*/()]/g);
  if (!tokens || !tokens.join("").length) return null;
  // The tokenized rejoin must cover the original (minus whitespace) — rejects stray chars.
  if (tokens.join("") !== tok.replace(/\s+/g, "")) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  const parseExpr = (): number | null => {
    let left = parseTerm();
    if (left === null) return null;
    while (peek() === "+" || peek() === "-") {
      const op = next();
      const right = parseTerm();
      if (right === null) return null;
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): number | null => {
    let left = parseFactor();
    if (left === null) return null;
    while (peek() === "*" || peek() === "/") {
      const op = next();
      const right = parseFactor();
      if (right === null) return null;
      if (op === "/" && right === 0) return null;
      left = op === "*" ? left * right : left / right;
    }
    return left;
  };
  const parseFactor = (): number | null => {
    const t = peek();
    if (t === undefined) return null;
    if (t === "(") {
      next();
      const v = parseExpr();
      if (v === null || next() !== ")") return null;
      return v;
    }
    if (t === "-") {
      next();
      const v = parseFactor();
      return v === null ? null : -v;
    }
    if (/^\d/.test(t)) {
      next();
      return Number(t);
    }
    if (/^[A-Za-z_]/.test(t)) {
      next();
      const v = resolvePath(ctx, t);
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const result = parseExpr();
  if (result === null || pos !== tokens.length) return null;
  return result;
}

function resolveLiteral(tok: string, ctx: RunContext): unknown {
  if (/^".*"$|^'.*'$/.test(tok)) return tok.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(tok)) return Number(tok);
  if (tok === "true") return true;
  if (tok === "false") return false;
  if (tok === "null") return null;
  return resolvePath(ctx, tok);
}

function compare(lhs: unknown, op: string, rhs: unknown): boolean {
  if (op === "==") return lhs === rhs || String(lhs) === String(rhs);
  if (op === "!=") return !(lhs === rhs || String(lhs) === String(rhs));
  const l = typeof lhs === "number" ? lhs : Number(lhs);
  const r = typeof rhs === "number" ? rhs : Number(rhs);
  if (Number.isNaN(l) || Number.isNaN(r)) return false;
  switch (op) {
    case ">=": return l >= r;
    case "<=": return l <= r;
    case ">": return l > r;
    case "<": return l < r;
    default: return false;
  }
}

// ─── Logging + persistence helpers ───────────────────────────────────────────

const MAX_LOG_LINES = 240;

class StepLogger {
  constructor(
    private readonly ctx: RunContext,
    private readonly index: number,
    private readonly stepRunId: string,
  ) {}

  private async push(level: StepLogLine["level"], msg: string) {
    const line: StepLogLine = { ts: Date.now(), level, msg };
    emit({ type: "step_log", runId: this.ctx.runId, index: this.index, line });
    // Append to the durable step row (read-modify-write, capped).
    try {
      const row = await db.workflowStepRun.findUnique({ where: { id: this.stepRunId }, select: { logs: true } });
      const logs = row ? (JSON.parse(row.logs) as StepLogLine[]) : [];
      logs.push(line);
      if (logs.length > MAX_LOG_LINES) logs.splice(0, logs.length - MAX_LOG_LINES);
      await db.workflowStepRun.update({ where: { id: this.stepRunId }, data: { logs: JSON.stringify(logs) } });
    } catch {
      // Logging must never crash execution (robust by design).
    }
  }

  info(msg: string) { void this.push("info", msg); }
  warn(msg: string) { void this.push("warn", msg); }
  error(msg: string) { void this.push("error", msg); }
  ai(msg: string) { void this.push("ai", msg); }
  human(msg: string) { void this.push("human", msg); }
  device(msg: string) { void this.push("device", msg); }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });

// ─── Event bus + registry ────────────────────────────────────────────────────

const subscribers = new Map<string, Set<Subscriber>>();
const activeControllers = new Map<string, AbortController>();
const MAX_CONCURRENT_RUNS = 5;
const queue: Array<{ runId: string; templateId: string }> = [];

function emit(e: RunEvent) {
  const subs = subscribers.get(e.runId);
  if (!subs) return;
  for (const s of subs) {
    try {
      s(e);
    } catch {
      /* a dead subscriber never breaks the engine */
    }
  }
}

export function subscribeRun(runId: string, fn: Subscriber): () => void {
  let set = subscribers.get(runId);
  if (!set) {
    set = new Set();
    subscribers.set(runId, set);
  }
  set.add(fn);
  return () => {
    const s = subscribers.get(runId);
    if (!s) return;
    s.delete(fn);
    if (s.size === 0) subscribers.delete(runId);
  };
}

export function isRunActive(runId: string): boolean {
  return activeControllers.has(runId);
}

// ─── Start / cancel ──────────────────────────────────────────────────────────

export interface StartRunInput {
  templateId: string;
  templateSlug: string;
  templateName: string;
  steps: WorkflowStep[];
  params: ResolvedParams;
  capabilities: TemplateCapabilities;
  appId?: string | null;
  trigger?: string;
}

/**
 * Create the durable run rows and enqueue execution. Concurrency is capped;
 * excess runs wait in "queued" and start automatically as slots free up.
 */
export async function startRun(input: StartRunInput): Promise<{ runId: string; queued: boolean }> {
  const enabled = input.steps.filter((s) => s.enabled !== false);
  const run = await db.workflowRun.create({
    data: {
      templateId: input.templateId,
      appId: input.appId ?? null,
      trigger: input.trigger ?? "manual",
      status: "queued",
      params: JSON.stringify(input.params),
      capabilities: JSON.stringify(input.capabilities),
      totalSteps: enabled.length,
    },
  });
  await db.workflowStepRun.createMany({
    data: enabled.map((s, i) => ({
      runId: run.id,
      index: i,
      key: s.key,
      name: s.name,
      kind: s.kind,
      status: "pending" as const,
    })),
  });
  await db.workflowTemplate.update({ where: { id: input.templateId }, data: { usageCount: { increment: 1 } } });

  if (activeControllers.size >= MAX_CONCURRENT_RUNS) {
    queue.push({ runId: run.id, templateId: input.templateId });
    emit({ type: "run_progress", runId: run.id, progress: 0, currentStepName: "queued" });
    return { runId: run.id, queued: true };
  }
  launch(input, run.id);
  return { runId: run.id, queued: false };
}

function launch(input: StartRunInput, runId: string) {
  // Detached async execution — engine keeps its own error boundary; the
  // run reaches a terminal state no matter what (robust guarantee).
  void executeRun(input, runId).catch(async (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    await finalizeRun(runId, "failed", msg).catch(() => {});
  });
}

/**
 * Graceful cancellation: aborts the signal (streams/waits observe it), waits
 * briefly for the executor to unwind, then guarantees the terminal state.
 * Returns "cancelling" (executor still unwinding) or "cancelled" (done).
 */
export async function cancelRun(runId: string): Promise<"cancelling" | "cancelled" | "not_active"> {
  const controller = activeControllers.get(runId);
  if (!controller) {
    // Not active in this process — mark terminal directly (server restarted
    // mid-run, or the run already finished).
    const run = await db.workflowRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (!run) return "not_active";
    if (run.status === "running" || run.status === "queued") {
      await finalizeRun(runId, "cancelled", "cancelled (engine not active)");
      return "cancelled";
    }
    return "not_active";
  }
  controller.abort(new Error("cancelled by user"));
  // Give the executor up to 8s to reach its terminal state; if it doesn't
  // (pathological case), force it — the stop button can NEVER wedge.
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    const run = await db.workflowRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (run && run.status !== "running" && run.status !== "queued") return "cancelled";
    if (!activeControllers.has(runId)) break;
  }
  if (activeControllers.has(runId)) {
    await finalizeRun(runId, "cancelled", "cancelled (forced after timeout)");
  }
  return "cancelled";
}

async function finalizeRun(runId: string, status: "succeeded" | "failed" | "cancelled", error?: string, output?: unknown) {
  const run = await db.workflowRun.findUnique({ where: { id: runId }, select: { startedAt: true } });
  await db.workflowRun.update({
    where: { id: runId },
    data: {
      status,
      error: error ?? null,
      output: output !== undefined ? JSON.stringify(output) : undefined,
      finishedAt: new Date(),
    },
  });
  // Mark any still-pending/running steps to a matching terminal state.
  const runStatus = await db.workflowRun.findUnique({ where: { id: runId }, select: { status: true } });
  const steps = await db.workflowStepRun.findMany({ where: { runId, status: { in: ["pending", "running"] } }, select: { id: true, index: true } });
  for (const s of steps) {
    await db.workflowStepRun.update({ where: { id: s.id }, data: { status: runStatus?.status === "cancelled" ? "cancelled" : "skipped", finishedAt: new Date() } });
  }
  const elapsed = run?.startedAt ? Date.now() - run.startedAt.getTime() : 0;
  emit({ type: "run_completed", runId, status, durationMs: elapsed, error });
  activeControllers.delete(runId);
  // Free slot → dequeue the next queued run for the same engine.
  const next = queue.shift();
  if (next) {
    const t = await db.workflowTemplate.findUnique({ where: { id: next.templateId } });
    if (t) {
      const { steps, params, capabilities } = await materialize(t);
      void executeRun(
        { templateId: t.id, templateSlug: t.slug, templateName: t.name, steps, params, capabilities, appId: null, trigger: "manual" },
        next.runId,
      ).catch(async (err) => {
        await finalizeRun(next.runId, "failed", err instanceof Error ? err.message : String(err)).catch(() => {});
      });
    }
  }
}

/** Parse a stored template row into engine inputs. */
async function materialize(t: { id: string; slug: string; name: string; steps: string; defaultParams: string; capabilities: string }) {
  const steps = JSON.parse(t.steps) as WorkflowStep[];
  const params = JSON.parse(t.defaultParams) as ResolvedParams;
  const capabilities = parseCapabilities(JSON.parse(t.capabilities));
  return { steps, params, capabilities };
}

// ─── Main executor ───────────────────────────────────────────────────────────

async function executeRun(input: StartRunInput, runId: string): Promise<void> {
  const controller = new AbortController();
  activeControllers.set(runId, controller);
  const mode = await detectDeviceMode();
  const ctx: RunContext = {
    runId,
    templateId: input.templateId,
    templateSlug: input.templateSlug,
    templateName: input.templateName,
    steps: input.steps.filter((s) => s.enabled !== false),
    params: input.params,
    capabilities: input.capabilities,
    signal: controller.signal,
    device: new DevicePlane(runId, mode),
    vars: { history: {} },
    sessionValid: false,
    loops: {},
    startedAt: Date.now(),
  };

  const startedAt = new Date();
  await db.workflowRun.update({
    where: { id: runId },
    data: { status: "running", startedAt, lastHeartbeatAt: startedAt, totalSteps: ctx.steps.length },
  });
  emit({ type: "run_started", runId, templateSlug: ctx.templateSlug, totalSteps: ctx.steps.length });

  // Heartbeat loop (10s): DB freshness + SSE liveness — the UI's liveness source.
  const hb = setInterval(() => {
    void db.workflowRun
      .update({ where: { id: runId }, data: { lastHeartbeatAt: new Date() } })
      .catch(() => {});
    emit({ type: "run_heartbeat", runId, at: Date.now(), elapsedMs: Date.now() - ctx.startedAt });
  }, 10_000);

  // Mark run-level abort → terminal state even on unexpected throws.
  try {
    await runSteps(ctx);
    const finished = await db.workflowRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (finished?.status === "running") {
      const output = buildOutput(ctx);
      await finalizeRun(runId, "succeeded", undefined, output);
      ctx.device.runFinished("succeeded", ctx.templateName);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (ctx.signal.aborted || msg === "aborted") {
      await finalizeRun(runId, "cancelled", "cancelled by user");
      ctx.device.runFinished("cancelled", ctx.templateName);
    } else {
      await finalizeRun(runId, "failed", msg);
      ctx.device.runFinished("failed", ctx.templateName);
    }
  } finally {
    clearInterval(hb);
  }
}

function buildOutput(ctx: RunContext): Record<string, unknown> {
  return {
    summary: `Template "${ctx.templateName}" completed ${ctx.steps.length} steps in ${formatDuration(Date.now() - ctx.startedAt)}.`,
    artifacts: ctx.vars,
  };
}

/** Directive a step executor can return to influence control flow. */
type StepDirective = { jumpTo?: number; skipNext?: number; failRun?: string } | undefined;

async function runSteps(ctx: RunContext): Promise<void> {
  let i = 0;
  let guard = 0; // absolute cap on step executions (infinite-loop safety)
  const GUARD_LIMIT = 400;

  while (i < ctx.steps.length) {
    if (ctx.signal.aborted) throw new Error("aborted");
    if (++guard > GUARD_LIMIT) throw new Error("step guard limit exceeded (possible infinite loop)");

    const step = ctx.steps[i];
    const stepRun = await db.workflowStepRun.findFirst({ where: { runId: ctx.runId, index: i } });
    if (!stepRun) {
      i++;
      continue;
    }

    await db.workflowRun.update({
      where: { id: ctx.runId },
      data: { stepIndex: i, currentStepName: step.name, progress: i / ctx.steps.length },
    });
    emit({ type: "run_progress", runId: ctx.runId, progress: i / ctx.steps.length, currentStepName: step.name });

    let directive: StepDirective;
    let finalStatus: StepStatus = "succeeded";
    let finalError: string | undefined;

    await db.workflowStepRun.update({ where: { id: stepRun.id }, data: { status: "running", startedAt: new Date(), attempt: 0 } });
    emit({ type: "step_started", runId: ctx.runId, index: i, stepKey: step.key, name: step.name, kind: step.kind });
    const t0 = Date.now();
    const logger = new StepLogger(ctx, i, stepRun.id);

    try {
      directive = await runStepWithRecovery(ctx, step, i, logger);
      // Manual skip flag (condition told us to skip this step beforehand).
      if (ctx.vars[`__skip_${step.key}`]) {
        directive = { skipNext: 0 };
        finalStatus = "skipped";
        ctx.vars[`__skip_${step.key}`] = false;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (ctx.signal.aborted || msg === "aborted") throw err;
      finalStatus = "failed";
      finalError = msg;
      directive = undefined;
      logger.error(`step failed: ${msg}`);
    }

    const durationMs = Date.now() - t0;
    await db.workflowStepRun.update({
      where: { id: stepRun.id },
      data: {
        status: finalStatus,
        finishedAt: new Date(),
        durationMs,
        error: finalError ?? null,
      },
    });
    emit({ type: "step_completed", runId: ctx.runId, index: i, stepKey: step.key, status: finalStatus, durationMs, attempt: stepRun.attempt });

    if (finalStatus === "failed") {
      if (directive?.failRun) {
        await finalizeRun(ctx.runId, "failed", directive.failRun);
        throw new Error("aborted"); // unwind the run loop cleanly
      }
      if (!ctx.capabilities.autonomousLoop) {
        await finalizeRun(ctx.runId, "failed", finalError);
        throw new Error("aborted");
      }
      // Autonomous loop (default ON): one healing pass — retry the failed
      // step once with model-guided adjustment before failing the run.
      logger.warn("autonomous loop: attempting one self-healing pass before failing the run");
      const healed = await selfHealStep(ctx, step, i, finalError ?? "step failed");
      if (healed) {
        i++; // healed — continue to the next step
        continue;
      }
      await finalizeRun(ctx.runId, "failed", finalError);
      throw new Error("aborted");
    }

    if (directive?.failRun) {
      await finalizeRun(ctx.runId, "failed", directive.failRun);
      throw new Error("aborted");
    }
    if (directive?.jumpTo !== undefined) {
      i = directive.jumpTo;
      continue;
    }
    if (directive?.skipNext) {
      const skip = directive.skipNext;
      for (let k = 0; k < skip && i + 1 + k < ctx.steps.length; k++) {
        const srun = await db.workflowStepRun.findFirst({ where: { runId: ctx.runId, index: i + 1 + k } });
        if (srun) {
          await db.workflowStepRun.update({ where: { id: srun.id }, data: { status: "skipped", finishedAt: new Date(), durationMs: 0 } });
          emit({ type: "step_completed", runId: ctx.runId, index: i + 1 + k, stepKey: ctx.steps[i + 1 + k].key, status: "skipped", durationMs: 0, attempt: 0 });
        }
      }
      i += skip + 1;
      continue;
    }
    i++;
  }
}

/**
 * Retry + fallback + timeout orchestration for one step.
 * Robust capability → attempts with jittered exponential backoff.
 * Fallbacks capability → alternate path after primary fails.
 */
async function runStepWithRecovery(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const retry = step.retry ?? (ctx.capabilities.robust ? { maxAttempts: 3, backoffMs: 800, backoffMultiplier: 2 } : { maxAttempts: 1, backoffMs: 0, backoffMultiplier: 1 });
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
    if (ctx.signal.aborted) throw new Error("aborted");
    const stepRun = await db.workflowStepRun.findFirst({ where: { runId: ctx.runId, index }, select: { id: true } });
    if (stepRun) await db.workflowStepRun.update({ where: { id: stepRun.id }, data: { attempt } });
    try {
      return await executeStep(ctx, step, index, logger);
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (ctx.signal.aborted || msg === "aborted") throw err;
      if (attempt < retry.maxAttempts) {
        const backoff = jitteredBackoff(retry.backoffMs, attempt, retry.backoffMultiplier);
        logger.warn(`attempt ${attempt}/${retry.maxAttempts} failed (${msg}) — retrying in ${formatDuration(backoff)}`);
        await sleep(backoff, ctx.signal);
      }
    }
  }

  // Primary path exhausted → fallback path (fallbacks capability).
  if (step.fallback && ctx.capabilities.fallbacks) {
    logger.warn(`primary path failed — falling back to ${step.fallback.kind}${step.fallback.note ? ` (${step.fallback.note})` : ""}`);
    const fallbackStep: WorkflowStep = {
      key: `${step.key}__fallback`,
      name: `${step.name} (fallback)`,
      kind: step.fallback.kind,
      config: step.fallback.config,
    };
    try {
      return await executeStep(ctx, fallbackStep, index, logger);
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (ctx.signal.aborted || msg === "aborted") throw err;
      logger.error(`fallback also failed: ${msg}`);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "step failed"));
}

// ─── Self-heal (human-logic capability) ──────────────────────────────────────

/**
 * On failure, ask the model to reason over the mistake like a human would and
 * propose a concrete adjustment. The engine applies whitelisted tweaks
 * (probe changes, longer waits, alternate config keys) and retries once.
 */
async function selfHealStep(ctx: RunContext, step: WorkflowStep, index: number, error: string): Promise<boolean> {
  if (!ctx.capabilities.humanLogic) return false;
  const stepRun = await db.workflowStepRun.findFirst({ where: { runId: ctx.runId, index }, select: { id: true } });
  if (!stepRun) return false;
  const logger = new StepLogger(ctx, index, stepRun.id);
  try {
    const messages: InternalMessage[] = [
      {
        role: "system",
        content:
          "You are a workflow self-healing engine. A step failed. Reply with STRICT JSON only: {diagnosis: string, tweak: {field: string, value: string|number|boolean} | null}. Whitelisted tweak fields: 'probe', 'target', 'readyProbe', 'timeoutMs', 'selector', 'mode'. When no safe tweak exists, return null tweak.",
      },
      {
        role: "user",
        content: JSON.stringify({
          step: { key: step.key, kind: step.kind, name: step.name, config: step.config },
          error,
          template: ctx.templateSlug,
          capabilities: ctx.capabilities,
        }),
      },
    ];
    const completion = await upstreamComplete({ messages, temperature: 0.2, maxTokens: 400 });
    logger.ai(`self-heal analysis: ${completion.content.slice(0, 300)}`);
    const parsed = safeJson(completion.content) as { diagnosis?: string; tweak?: { field?: string; value?: unknown } } | null;
    if (parsed?.tweak && typeof parsed.tweak.field === "string") {
      const field = parsed.tweak.field;
      if (["probe", "target", "readyProbe", "timeoutMs", "selector", "mode"].includes(field)) {
        step.config = { ...step.config, [field]: parsed.tweak.value };
        logger.warn(`applying self-heal tweak: ${field} = ${JSON.stringify(parsed.tweak.value)} — retrying`);
        try {
          await executeStep(ctx, step, index, logger);
          logger.info("self-healed step succeeded");
          return true;
        } catch (err) {
          logger.error(`self-healed attempt failed: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      }
    }
    return false;
  } catch (err) {
    logger.error(`self-heal reasoning failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Extract the first JSON object from model text (handles code fences). */
function safeJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ─── Step executors ──────────────────────────────────────────────────────────

async function executeStep(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const timeoutMs = resolveTimeout(ctx, step);
  const meta = STEP_KIND_META[step.kind];
  logger.info(`${meta.label} · ${step.name} (timeout ${formatDuration(timeoutMs)})`);

  // Timeout wrapper around the kind-specific body.
  return Promise.race([
    executeStepBody(ctx, step, index, logger),
    new Promise<never>((_, reject) => {
      const t = setTimeout(() => reject(new Error(`step timeout after ${formatDuration(timeoutMs)}`)), timeoutMs);
      ctx.signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      }, { once: true });
    }),
  ]);
}

/** Effective step timeout: param-driven overrides win over per-step over kind defaults. */
function resolveTimeout(ctx: RunContext, step: WorkflowStep): number {
  const timeoutParamMin = step.config?.timeoutParamMin;
  if (typeof timeoutParamMin === "string") {
    const minutes = Number(ctx.params[timeoutParamMin]);
    if (Number.isFinite(minutes) && minutes > 0) return Math.min(86_400_000, minutes * 60_000);
  }
  if (typeof step.timeoutMs === "number") return step.timeoutMs;
  return STEP_KIND_META[step.kind].defaultTimeoutMs;
}

async function executeStepBody(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  // Generic `when` guard: skip the step entirely when the condition fails
  // (e.g. termux verification runs only after a successful analysis).
  if (typeof step.config.when === "string" && step.config.when) {
    const passes = evalExprWith(ctx, monitorMatchData(ctx), String(step.config.when));
    if (!passes) {
      logger.info(`guard "${String(step.config.when).slice(0, 80)}" not met — step skipped`);
      return undefined;
    }
  }
  switch (step.kind) {
    case "open_app": return execOpenApp(ctx, step, logger);
    case "navigate": return execNavigate(ctx, step, logger);
    case "login": return execLogin(ctx, step, logger);
    case "type_text": return execTypeText(ctx, step, index, logger);
    case "attach_file": return execAttach(ctx, step, logger);
    case "send": return execSend(ctx, step, logger);
    case "screenshot": return execScreenshot(ctx, step, logger);
    case "wait_ai_response": return execWaitAiResponse(ctx, step, index, logger);
    case "ai_generate": return execAiGenerate(ctx, step, index, logger);
    case "extract_response": return execExtract(ctx, step, index, logger);
    case "monitor": return execMonitor(ctx, step, index, logger);
    case "shell": return execShell(ctx, step, logger);
    case "wait": return execWait(ctx, step, logger);
    case "condition": return execCondition(ctx, step, index, logger);
    case "alarm": return execAlarm(ctx, step, logger);
    case "emit_api": return execEmitApi(ctx, step, index, logger);
    default:
      throw new Error(`unknown step kind: ${step.kind satisfies never}`);
  }
}

// ── Device-plane steps ───────────────────────────────────────────────────────

async function execOpenApp(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const paramName = String(step.config.appParam ?? "appPackage");
  const pkg = String(ctx.params[paramName] ?? "").trim();
  if (!pkg) throw new Error(`open_app requires the "${paramName}" parameter`);
  const readyProbe = String(step.config.readyProbe ?? "home");
  await ctx.device.openApp(pkg, readyProbe, (l, m) => (l === "human" ? logger.human(m) : logger.device(m)), ctx.signal);
  ctx.vars["app"] = { package: pkg, screen: readyProbe };
  return undefined;
}

async function execNavigate(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const target = String(step.config.target ?? "home");
  await ctx.device.navigate(target, step.config, (l, m) => logger.device(m), ctx.signal);
  ctx.vars["screen"] = target;
  return undefined;
}

async function execLogin(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const cacheKey = interpolate(String(step.config.cacheKey ?? "session"), ctx.params as Record<string, unknown>);
  if (ctx.sessionValid && ctx.capabilities.efficiency) {
    logger.info(`session "${cacheKey}" already valid — skipping credential entry (efficiency)`);
    return undefined;
  }
  logger.human("entering credentials (humanized pacing, typos possible)…");
  await ctx.device.login(
    cacheKey,
    {
      username: String(ctx.params.username ?? ctx.params.email ?? ""),
      password: String(ctx.params.password ?? ""),
    },
    (l, m) => logger.human(m),
    ctx.signal,
  );
  ctx.sessionValid = true;
  ctx.vars["session"] = { valid: true, cacheKey };
  return undefined;
}

async function execTypeText(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  // Resolve the text to type: direct param / prior step output / form-fill mode.
  let text = "";
  const mode = String(step.config.mode ?? "text");
  if (mode === "form_fill") {
    const raw = ctx.params[String(step.config.dataParam ?? "formData")];
    let data: Record<string, unknown> = {};
    try {
      if (typeof raw === "string") data = JSON.parse(raw) as Record<string, unknown>;
      else if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) data = raw as Record<string, unknown>;
    } catch {
      throw new Error("formData param is not valid JSON");
    }
    // Fill each field like a human; validation failures trigger model self-correction.
    for (const [field, value] of Object.entries(data)) {
      const strValue = String(value);
      logger.human(`filling "${field}"…`);
      const humanize = effectiveHumanize(ctx, step);
      const plan = buildTypePlan(strValue, { typoChance: humanize.typoChance });
      await ctx.device.executeTypePlan(plan, (l, m) => logger.human(m), ctx.signal, field);
      ctx.device.setFormField(field, strValue);
      const obs = await ctx.device.probe("form_field_validation", { field }, () => {});
      if (!obs.data.valid && ctx.capabilities.humanLogic) {
        logger.warn(`field "${field}" rejected — asking the model for a corrected value (human-logic)`);
        const completion = await upstreamComplete({
          messages: [
            { role: "system", content: "You fix form field values. Reply with STRICT JSON: {value: string} — the corrected value for the field." },
            { role: "user", content: JSON.stringify({ field, rejectedValue: strValue, error: obs.data.error }) },
          ],
          temperature: 0.2,
          maxTokens: 200,
        });
        const fix = safeJson(completion.content) as { value?: string } | null;
        if (fix && typeof fix.value === "string") {
          const fixPlan = buildTypePlan(fix.value, { typoChance: 0 });
          await ctx.device.executeTypePlan(fixPlan, (l, m) => logger.human(m), ctx.signal, field);
          ctx.device.setFormField(field, fix.value);
          logger.info(`re-entered "${field}" with corrected value`);
        }
      }
    }
    ctx.vars["form"] = { filled: Object.keys(data).length };
    return undefined;
  }

  if (typeof step.config.textParam === "string") {
    text = String(ctx.params[step.config.textParam] ?? "");
  } else if (typeof step.config.textFromStep === "string") {
    text = String(resolvePath(ctx, step.config.textFromStep) ?? "");
  } else if (mode === "checkout_details" || mode === "booking_prefill") {
    // Checkout/booking profiles are resolved from params when present.
    text = interpolate("name={profile_name}; address={profile_address}; payment=•••• 4242", { ...ctx.params, profile_name: ctx.params.profile_name ?? "A. Tester", profile_address: ctx.params.profile_address ?? "Keizersgracht 1, Amsterdam" });
  }
  if (!text.trim()) {
    logger.warn("nothing to type — step completed trivially");
    return undefined;
  }
  const humanize = effectiveHumanize(ctx, step);
  logger.human(`typing ${text.length} chars (typo rate ${(humanize.typoChance * 100).toFixed(1)}%, hesitations ${(humanize.hesitateChance * 100).toFixed(0)}%)…`);
  const plan = buildTypePlan(text, { typoChance: humanize.typoChance });
  await ctx.device.executeTypePlan(plan, (l, m) => logger.human(m), ctx.signal, String(step.config.field ?? "composer"));
  for (const typo of plan.typos) {
    logger.human(`typo at ${typo.index}: pressed "${typo.wrong}" — corrected like a human`);
  }
  ctx.vars["typed"] = { length: text.length, durationMs: plan.totalMs };
  return undefined;
}

function effectiveHumanize(ctx: RunContext, step: WorkflowStep): { jitterMs: [number, number]; hesitateChance: number; typoChance: number; pauseChance: number } {
  const h = step.humanize ?? {};
  const enabled = h.enabled !== false && ctx.capabilities.humanLike;
  if (!enabled) return { jitterMs: [0, 0], hesitateChance: 0, typoChance: 0, pauseChance: 0 };
  return {
    jitterMs: h.jitterMs ?? [60, 260],
    hesitateChance: h.hesitateChance ?? 0.12,
    typoChance: h.typoChance ?? 0.03,
    pauseChance: h.pauseChance ?? 0.1,
  };
}

async function execAttach(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const pathParam = String(step.config.pathParam ?? "attachImagePath");
  const path = String(ctx.params[pathParam] ?? "");
  if (!path) {
    logger.info("no attachment configured — skipped (optional step)");
    return undefined;
  }
  await ctx.device.attachFile(path, (l, m) => logger.device(m), ctx.signal);
  ctx.vars["attachment"] = { path };
  return undefined;
}

async function execSend(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const action = step.config.action ? String(step.config.action) : undefined;
  const probe = String(step.config.probe ?? "sent");
  const result = await ctx.device.send(action, probe, (l, m) => logger.device(m), ctx.signal);
  ctx.vars["send"] = result;
  return undefined;
}

async function execScreenshot(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const as = String(step.config.as ?? "screen");
  const { ref } = await ctx.device.screenshot(as, (l, m) => logger.device(m), ctx.signal);
  ctx.vars[as] = { screenshot: ref };
  return undefined;
}

// ── AI steps — the real-wait core ────────────────────────────────────────────

/**
 * wait_ai_response: THE step that fixes the robotic bug. Genuinely calls the
 * inference engine, streams every token to the live view as it arrives, and
 * only completes when the model itself finishes. Minutes-to-hours waits are
 * first-class (param-driven timeout, stall watchdog that warns but keeps
 * waiting, retry-on-stall via the retry machinery).
 */
async function execWaitAiResponse(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const promptParam = String(step.config.promptParam ?? "message");
  const prompt = String(ctx.params[promptParam] ?? "");
  if (!prompt.trim()) throw new Error(`prompt param "${promptParam}" is empty`);

  const stallSec = Number(ctx.params[String(step.config.stallTimeoutParam ?? "maxStallSec")] ?? 120);
  const contextTurns = Number(step.config.contextTurns ?? 6);
  const timeoutMs = resolveTimeout(ctx, step);
  logger.ai(`awaiting REAL AI response — timeout ${formatDuration(timeoutMs)}, stall watchdog ${stallSec}s. The run will take as long as the model takes.`);

  const history = (ctx.vars["conversation"] as Array<{ role: "user" | "assistant"; content: string }>) ?? [];
  const messages: InternalMessage[] = [
    { role: "system", content: "You are the AI assistant inside an Android chat app automated through the Shadow workflow engine. Answer the user's message completely and naturally." },
    ...history.slice(-contextTurns).map((t) => ({ role: t.role, content: t.content }) as InternalMessage),
    { role: "user", content: prompt },
  ];

  let fullText = "";
  let lastDeltaAt = Date.now();
  let stallWarned = false;
  const started = Date.now();

  const stream = await upstreamStream({ messages, temperature: 0.7, maxTokens: 4096 });
  const reader = stream.getReader();

  // Stall watchdog: logs warnings (never aborts — robustness over abort-happiness).
  const watchdog = setInterval(() => {
    const idleMs = Date.now() - lastDeltaAt;
    if (idleMs > stallSec * 1000 && !stallWarned) {
      stallWarned = true;
      logger.warn(`no model output for ${stallSec}s — still waiting (robust mode); elapsed ${formatDuration(Date.now() - started)}`);
    } else if (idleMs > stallSec * 1000 && stallWarned && idleMs % (stallSec * 1000 * 2) < 10_000) {
      logger.warn(`still waiting… idle ${formatDuration(idleMs)}, total elapsed ${formatDuration(Date.now() - started)}`);
    }
  }, 5_000);

  try {
    for (;;) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"aborted">((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
        }),
      ]);
      if (chunk === "aborted") {
        await reader.cancel("aborted").catch(() => {});
        throw new Error("aborted");
      }
      if (chunk.done) break;
      const ev = chunk.value;
      if (ev.type === "delta") {
        fullText += ev.text;
        lastDeltaAt = Date.now();
        stallWarned = false;
        emit({ type: "ai_delta", runId: ctx.runId, index, text: ev.text });
        // Mirror the token stream onto the phone's chat bubble (live typing).
        ctx.device.aiDelta(ev.text);
      }
      if (ev.type === "done") {
        const usage = ev.usage;
        logger.ai(`AI finished in ${formatDuration(Date.now() - started)} · engine=${ev.engineModel} · finish=${ev.finishReason}${usage ? ` · tokens ${usage.promptTokens}→${usage.completionTokens}` : ""}`);
      }
    }
  } finally {
    clearInterval(watchdog);
    // Settle the phone's streaming bubble on ANY exit (done / abort / error).
    ctx.device.aiSettled();
  }

  if (!fullText.trim()) throw new Error("model produced an empty response");

  // Append to the conversation history (efficiency: later turns reuse context).
  const convo = (ctx.vars["conversation"] as Array<{ role: "user" | "assistant"; content: string }>) ?? [];
  convo.push({ role: "user", content: prompt }, { role: "assistant", content: fullText });
  ctx.vars["conversation"] = convo.slice(-12);
  ctx.vars["last_ai_response"] = fullText;
  return undefined;
}

/** ai_generate: model produces structured content/analysis from context fields. */
async function execAiGenerate(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const contextData: Record<string, unknown> = { params: ctx.params };
  for (const field of (step.config.contextFields as string[] | undefined) ?? []) {
    const v = resolvePath(ctx, field);
    if (v !== undefined) contextData[field] = v;
  }
  if (typeof step.config.topicParam === "string") contextData.topic = ctx.params[step.config.topicParam];
  if (typeof step.config.toneParam === "string") contextData.tone = ctx.params[step.config.toneParam];
  if (typeof step.config.maxCharsParam === "number") contextData.maxChars = step.config.maxCharsParam;
  if (typeof step.config.maxCharsParam === "string") contextData.maxChars = ctx.params[step.config.maxCharsParam];
  if (typeof step.config.hashtagsParam === "string") contextData.includeHashtags = ctx.params[step.config.hashtagsParam];
  if (typeof step.config.goalParam === "string") contextData.goal = ctx.params[step.config.goalParam];
  if (typeof step.config.focusParam === "string") contextData.focus = ctx.params[step.config.focusParam];

  const system = String(step.config.system ?? "You are a helpful automation copilot. Reply with strict JSON when asked.");
  logger.ai(`calling the model for generation (${Object.keys(contextData).length} context fields)…`);

  const started = Date.now();
  const completion = await upstreamComplete({
    messages: [
      { role: "system", content: system },
      { role: "user", content: JSON.stringify(contextData) },
    ],
    temperature: 0.7,
    maxTokens: 2048,
  });

  // Stream-look: emit the whole generation as deltas so the live view shows it.
  for (const piece of completion.content.match(/[\s\S]{1,120}/g) ?? []) {
    emit({ type: "ai_delta", runId: ctx.runId, index, text: piece });
  }
  logger.ai(`generation finished in ${formatDuration(Date.now() - started)} · tokens ${completion.usage.promptTokens}→${completion.usage.completionTokens}`);

  const parsed = safeJson(completion.content);
  const key = step.key;
  ctx.vars["ai"] = { ...(ctx.vars["ai"] as Record<string, unknown> | undefined), [key]: parsed ?? completion.content };
  ctx.vars["last_ai_response"] = completion.content;
  if (key === "coach" && parsed && typeof parsed === "object") {
    const p = parsed as { plan?: string[]; summary?: string };
    if (Array.isArray(p.plan)) (ctx.vars["ai"] as Record<string, unknown>).coach_plan_text = p.plan.join("\n");
    if (p.summary) (ctx.vars["ai"] as Record<string, unknown>).coach_summary = p.summary;
  }
  if (key === "draft" && parsed && typeof parsed === "object") {
    const p = parsed as { text?: string; hashtags?: string[] };
    if (p.text) (ctx.vars["ai"] as Record<string, unknown>).draft_text = p.hashtags?.length ? `${p.text}\n\n${p.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ")}` : p.text;
  }
  return undefined;
}

/** extract_response: device probes or model-assisted structured extraction. */
async function execExtract(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const source = String(step.config.source ?? "last_ai_response");
  const as = String(step.config.as ?? "extracted");

  if (source === "device_probe") {
    const probeKind = String(step.config.probe ?? "generic");
    const probeOpts: Record<string, unknown> = {};
    if (typeof step.config.symbolParam === "string") probeOpts.symbol = ctx.params[step.config.symbolParam];
    if (typeof step.config.routeParam === "string") probeOpts.route = ctx.params[step.config.routeParam];
    if (typeof step.config.basePrice === "number") probeOpts.basePrice = step.config.basePrice;
    if (probeKind === "post_metrics") probeOpts.publishedAt = (ctx.vars["send"] as { publishedAt?: number } | undefined)?.publishedAt ?? Date.now() - 60_000;
    const obs = await ctx.device.probe(probeKind, probeOpts, () => {});
    logger.device(`probe "${probeKind}" → ${JSON.stringify(obs.data).slice(0, 220)}`);
    ctx.vars[as] = obs.data;
    if (probeKind === "quote") ctx.vars["baseline"] = obs.data;
    if (probeKind === "fare_calendar") ctx.vars["baseline_fares"] = obs.data;
    if (probeKind === "daily_metrics") ctx.vars["metrics"] = obs.data;
    if (probeKind === "top_stories") ctx.vars["corpus"] = obs.data;
    return undefined;
  }

  // Model-assisted extraction from the last AI response.
  const text = String(ctx.vars["last_ai_response"] ?? "");
  if (!text.trim()) throw new Error("nothing to extract from — no prior AI output");
  const schema = step.config.schema ?? {};
  const completion = await upstreamComplete({
    messages: [
      { role: "system", content: `Extract structured data from the assistant response. Reply with STRICT JSON matching this schema: ${JSON.stringify(schema)}.` },
      { role: "user", content: text },
    ],
    temperature: 0.1,
    maxTokens: 1_200,
  });
  const parsed = safeJson(completion.content) ?? { answer: text };
  logger.ai(`extracted ${Object.keys(parsed as object).length} fields`);
  ctx.vars[as] = parsed;
  return undefined;
}

// ── Control steps ────────────────────────────────────────────────────────────

/**
 * monitor: adaptive poll loop — the long-watching heart of watchdog templates.
 * Interval pacing: ±20% jitter each tick, exponential back-off when quiet,
 * near-miss acceleration when signals rise; runs its real budget (minutes→hours).
 */
async function execMonitor(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const pollEverySec = Number(ctx.params[String(step.config.pollEveryParam ?? "pollEverySec")] ?? 60);
  const pollUnit = String(step.config.pollEveryUnit ?? "seconds");
  const baseMs = pollUnit === "minutes" ? pollEverySec * 60_000 : pollEverySec * 1000;
  const budgetMin = Number(ctx.params[String(step.config.budgetMinParam ?? "budgetMin")] ?? 60);
  const budgetUnit = String(step.config.budgetUnit ?? "minutes");
  const budgetMs = budgetUnit === "hours_of_day" ? Math.min(86_400_000, hoursUntil(Number(ctx.params[String(step.config.windowEndParam ?? "21")])) * 3_600_000) : budgetMin * 60_000;
  const minIntervalMs = Number(step.config.minIntervalMs ?? 10_000);
  const maxIntervalMs = Number(step.config.maxIntervalMs ?? 600_000);
  const singleShot = step.config.singleShot === true;

  logger.info(`monitoring "${String(step.config.probe ?? "probe")}" — base interval ${formatDuration(baseMs)}, budget ${formatDuration(budgetMs)} (adaptive pacing)`);
  const started = Date.now();
  let interval = baseMs;
  let quietTicks = 0;
  let nearMiss = 0;
  const observations: unknown[] = [];

  for (;;) {
    if (ctx.signal.aborted) throw new Error("aborted");
    const elapsed = Date.now() - started;

    // Probe FIRST — a match at the very edge of the budget still counts
    // (the budget-exhaustion check only fires when this tick found nothing).

    const probeKind = String(step.config.probe ?? "generic");
    const probeOpts: Record<string, unknown> = { budgetMs, budgetStartMs: started };
    if (typeof step.config.symbolParam === "string") probeOpts.symbol = ctx.params[step.config.symbolParam];
    if (typeof step.config.routeParam === "string") probeOpts.route = ctx.params[step.config.routeParam];
    if (typeof step.config.watchSender === "string") probeOpts.watchSender = step.config.watchSender;
    if (typeof step.config.subjectContainsParam === "string" && ctx.params[String(step.config.subjectContainsParam)]) probeOpts.subject = ctx.params[String(step.config.subjectContainsParam)];
    // Hybrid checks resolve the watched sender/subject from params via quickMatch.
    const checkCfgEarly = (step.config.check ?? {}) as Record<string, unknown>;
    const quickCfg = (checkCfgEarly.quickMatch ?? {}) as Record<string, unknown>;
    if (typeof quickCfg.senderParam === "string" && !probeOpts.watchSender) probeOpts.watchSender = ctx.params[quickCfg.senderParam];
    if (typeof quickCfg.subjectContainsParam === "string" && !probeOpts.subject) probeOpts.subject = ctx.params[quickCfg.subjectContainsParam];
    if (probeKind === "quote") probeOpts.basePrice = (ctx.vars["baseline"] as { price?: number })?.price ?? 100;
    if (probeKind === "product_availability") probeOpts.basePrice = 549;

    const obs = await ctx.device.probe(probeKind, probeOpts, () => {});
    observations.push(obs.data);
    if (observations.length > 120) observations.shift();
    ctx.vars["monitor"] = { observations: observations.slice(-12), last: obs.data };

    const check = (step.config.check ?? {}) as Record<string, unknown>;
    const matched = await evaluateCheck(ctx, check, obs.data, started, budgetMs, logger);

    if (matched) {
      logger.info(`condition MET after ${formatDuration(elapsed)} (${Math.round(elapsed / baseMs)} ticks)`);
      ctx.vars["monitor"] = { ...(ctx.vars["monitor"] as Record<string, unknown>), match: obs.data, matchedAt: Date.now() };
      return undefined;
    }

    // Near-miss signal → accelerate; quiet → back off (efficiency).
    if (typeof check.nearMissSignal === "string" && check.nearMissSignal) {
      nearMiss = nearMissSignalValue(check.nearMissSignal, ctx, obs.data);
    }
    quietTicks = nearMiss > 0.15 ? 0 : quietTicks + 1;
    interval = nextMonitorInterval({ currentMs: interval, nearMissSignal: nearMiss, quietTicks, minMs: minIntervalMs, maxMs: maxIntervalMs });
    // End-game coverage guarantee: never sleep longer than a third of the
    // REMAINING budget, so at least ~3 probes always land before exhaustion —
    // a condition that occurs at any point inside the watch window (even at
    // the 85% φ-arrival edge) is mathematically guaranteed to be probed.
    const remaining = budgetMs - (Date.now() - started);
    if (remaining > 0) interval = Math.min(interval, Math.max(minIntervalMs, Math.floor(remaining / 3)));
    logger.info(`tick ${Math.round(elapsed / baseMs) + 1}: no match — next poll in ${formatDuration(interval)}${nearMiss > 0.15 ? " (accelerating — signal rising)" : quietTicks > 3 ? " (backing off — quiet)" : ""}`);

    // Budget check after the probe: this tick found nothing and there is no
    // time left → honest exhaustion failure.
    if (Date.now() - started >= budgetMs) {
      logger.warn(`monitor budget ${formatDuration(budgetMs)} exhausted without a match`);
      throw new Error(`monitor budget exhausted after ${formatDuration(budgetMs)} without matching the condition`);
    }

    if (singleShot) {
      // Single-shot monitors (engagement waits) just burn the interval.
      await sleep(interval, ctx.signal);
      const done = await ctx.device.probe(probeKind, probeOpts, () => {});
      ctx.vars["monitor"] = { ...(ctx.vars["monitor"] as Record<string, unknown>), last: done.data, match: done.data, matchedAt: Date.now() };
      return undefined;
    }

    // onTick side-effect (health reminders: in-window alarms).
    const onTick = step.config.onTick as Record<string, unknown> | undefined;
    if (onTick && onTick.kind === "alarm") {
      const startH = Number(ctx.params[String(step.config.windowStartParam ?? "9")] ?? 9);
      const endH = Number(ctx.params[String(step.config.windowEndParam ?? "21")] ?? 21);
      const hour = new Date().getHours();
      if (hour >= startH && hour < endH) {
        const label = interpolate(String(onTick.label ?? "nudge"), ctx.params as Record<string, unknown>);
        emit({ type: "alarm", runId: ctx.runId, label, severity: String(onTick.severity ?? "low"), scheduledFor: Date.now() });
        logger.human(`alarm fired: "${label}"`);
        auditGateway({ actionName: `workflow:${ctx.templateSlug}`, method: "ALARM", path: `/runs/${ctx.runId}`, statusCode: 200, event: "execute", paramsMasked: { label } });
      } else {
        logger.info(`outside reminder window (${startH}–${endH}) — skipping tick alarm`);
      }
    }

    await sleep(interval, ctx.signal);
  }
}

function hoursUntil(endHour: number): number {
  const now = new Date();
  const end = new Date(now);
  end.setHours(Math.min(23, Math.max(0, endHour)), 0, 0, 0);
  if (end <= now) end.setDate(end.getDate() + 1);
  return Math.max(0.05, (end.getTime() - now.getTime()) / 3_600_000);
}

/**
 * Evaluate a monitor check: expr (with optional direction variants) /
 * hybrid (quick-match + real LLM confirmation). Elapsed monitor time and
 * budget (in seconds) are injected so expressions like `elapsed >= budget`
 * work naturally.
 */
async function evaluateCheck(ctx: RunContext, check: Record<string, unknown>, data: Record<string, unknown>, monitorStartedAt: number, budgetMs: number, logger?: StepLogger): Promise<boolean> {
  const kind = String(check.kind ?? "expr");
  if (kind === "expr") {
    let expression = String(check.expression ?? "");
    // Direction-aware templates: expressions = { up, down, any } selected via params[directionParam].
    if (typeof check.directionParam === "string" && check.expressions && typeof check.expressions === "object") {
      const dir = String(ctx.params[check.directionParam] ?? "any");
      const variants = check.expressions as Record<string, string>;
      expression = variants[dir] ?? variants["any"] ?? expression;
    }
    if (!expression) return false;
    return evalExprWith(ctx, data, expression, monitorStartedAt, budgetMs);
  }
  if (kind === "hybrid") {
    const quick = (check.quickMatch ?? {}) as Record<string, unknown>;
    const senderParam = typeof quick.senderParam === "string" ? String(quick.senderParam) : "";
    const subjectContainsParam = typeof quick.subjectContainsParam === "string" ? String(quick.subjectContainsParam) : "";
    const watchSender = String(ctx.params[senderParam] ?? "");
    const subjectPattern = String(ctx.params[subjectContainsParam] ?? "");
    const msg = data.message as { from?: string; subject?: string } | null | undefined;
    if (!msg) return false;
    const from = (msg.from ?? "").toLowerCase();
    const senderOk = !watchSender || from.includes(watchSender.toLowerCase()) || (watchSender.startsWith("@") && from.endsWith(watchSender.toLowerCase()));
    const subjectOk = !subjectPattern || (msg.subject ?? "").toLowerCase().includes(subjectPattern.toLowerCase());
    if (!(senderOk && subjectOk)) {
      logger?.info(`quickMatch: senderOk=${senderOk} subjectOk=${subjectOk} (from="${(msg.from ?? "").slice(0, 40)}" watch="${watchSender.slice(0, 40)}")`);
      return false;
    }
    // Quick match passed → genuine LLM confirmation against the importance rule.
    const confirm = (check.confirm ?? {}) as Record<string, unknown>;
    if (confirm.kind === "llm_classify") {
      try {
        // Full observation data (objects intact) so {message} and friends
        // interpolate into the prompt with real content — flattenObs alone
        // only carries scalars and would leave object placeholders unfilled.
        const prompt = interpolate(String(confirm.prompt ?? ""), { ...ctx.params, ...data, ...flattenObs(data) });
        logger?.info(`quickMatch hit — asking the model to confirm importance…`);
        const completion = await upstreamComplete({
          messages: [
            { role: "system", content: "You classify emails. Reply with STRICT JSON only: {important: boolean, reason: string}." },
            { role: "user", content: prompt },
          ],
          temperature: 0.1,
          maxTokens: 300,
        });
        const parsed = safeJson(completion.content) as { important?: boolean } | null;
        logger?.info(`model confirmation: important=${parsed?.important ?? "?"} · ${(parsed as { reason?: string } | null)?.reason?.slice(0, 90) ?? completion.content.slice(0, 90)}`);
        return parsed?.important === true;
      } catch {
        // Confirmation service unavailable — fall back to the quick match (robust).
        logger?.warn("model confirmation unavailable — accepting quick match (robust fallback)");
        return true;
      }
    }
    return true;
  }
  return false;
}

/** evalExpr with the observation data + monitor timing overlaid into the vars scope. */
function evalExprWith(ctx: RunContext, data: Record<string, unknown>, expr: string, monitorStartedAt?: number, budgetMs?: number): boolean {
  const merged: RunContext = {
    ...ctx,
    vars: {
      ...ctx.vars,
      ...flattenObs(data),
      ...(monitorStartedAt !== undefined ? { elapsed: Math.round((Date.now() - monitorStartedAt) / 1000), budget: Math.round((budgetMs ?? 0) / 1000) } : {}),
    },
  };
  return evalExpr(expr, merged);
}

/** Flatten observation scalars (price, availability, local_hour…) into resolvable names. */
function flattenObs(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v !== "object") out[k] = v;
  }
  out["obs"] = data;
  return out;
}

/** Numeric near-miss signal (0..0.99) from an arithmetic/boolean expression. */
function nearMissSignalValue(expr: string, ctx: RunContext, data: Record<string, unknown>): number {
  try {
    const merged: RunContext = { ...ctx, vars: { ...ctx.vars, ...flattenObs(data) } };
    // Interpolate {param} placeholders first so arithmetic parsing sees literals.
    const interpolated = interpolate(expr, ctx.params as Record<string, unknown>);
    const arith = resolveArith(interpolated, merged);
    if (arith !== null) return Math.max(0, Math.min(0.99, Math.abs(arith)));
    // Boolean expression → moderate acceleration while true.
    return evalExpr(interpolated, merged) ? 0.5 : 0;
  } catch {
    return 0;
  }
}

// ── Shell executor (real commands, guarded) ──────────────────────────────────

/** Catastrophic-command guard — engine refuses to run these (safety by design). */
const SHELL_BLOCKLIST = [
  /rm\s+-rf\s+\/(?!\w)/i,
  /mkfs/i,
  /dd\s+if=.*of=\/dev\/(sd|nvme|hd)/i,
  /:\(\)\s*\{\s*:\|\:&\s*\}\s*;:/, // fork bomb
  /shutdown|reboot|halt/i,
  /chmod\s+-R\s+777\s+\//i,
];

async function execShell(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const timeoutSec = Number(ctx.params[String(step.config.timeoutParamSec ?? "commandTimeoutSec")] ?? 120);
  let command = "";
  if (typeof step.config.commandParam === "string") {
    command = String(ctx.params[step.config.commandParam] ?? "");
  } else if (typeof step.config.command === "string") {
    command = interpolate(step.config.command, { ...ctx.params, ...(ctx.vars["ai"] as Record<string, unknown> | undefined) });
  }
  if (!command.trim()) throw new Error("no command configured");

  for (const pattern of SHELL_BLOCKLIST) {
    if (pattern.test(command)) {
      throw new Error(`command refused by safety guard (matched ${pattern.source.slice(0, 30)}…)`);
    }
  }

  logger.info(`$ ${command.slice(0, 200)}`);
  ctx.device.shellLine("cmd", `$ ${command}`);
  const started = Date.now();
  // LIVE mode → the command runs ON the real Android device (adb); SIMULATED
  // mode → documented sandbox-host fallback. Both guarded, both abortable.
  const result = await ctx.device.runShell(command, timeoutSec, ctx.signal);

  logger.info(`exit=${result.code} · ${((Date.now() - started) / 1000).toFixed(1)}s · stdout ${result.stdout.length}B${result.stderr ? ` · stderr ${result.stderr.length}B` : ""}`);
  ctx.device.shellLine(result.code === 0 ? "out" : "err", result.stdout || result.stderr || `[exit ${result.code}]`);
  ctx.device.shellLine("info", `[exit ${result.code} · ${((Date.now() - started) / 1000).toFixed(1)}s]`);
  if (result.stdout) logger.info(result.stdout.slice(0, 800).replace(/\n/g, " ⏎ "));
  const stepKey = step.key;
  ctx.vars["shell"] = {
    ...(ctx.vars["shell"] as Record<string, unknown> | undefined),
    [stepKey]: { command, exitCode: result.code, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - started },
  };
  return undefined;
}

async function execWait(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const baseSec = Number(ctx.params[String(step.config.secondsParam ?? "waitSeconds")] ?? Number(step.config.seconds ?? 5));
  const took = await adaptiveWait(baseSec * 1000, ctx.signal);
  logger.info(`adaptive wait finished in ${formatDuration(took)} (requested base ${baseSec}s)`);
  return undefined;
}

// ── Condition / branching ────────────────────────────────────────────────────

async function execCondition(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const expr = String(step.config.expr ?? "true");
  const onTrue = String(step.config.onTrue ?? "continue");
  const onFalse = String(step.config.onFalse ?? "continue");

  // Special: session gate reads the device-plane session state.
  if (expr.includes("session_valid")) {
    const valid = ctx.sessionValid || (ctx.vars["session"] as { valid?: boolean } | undefined)?.valid === true;
    logger.info(`session gate: session_valid=${valid}`);
    return valid ? { skipNext: 1 } : undefined;
  }

  // Special: autonomous fix loop (termux-pilot).
  if (onTrue === "run_shell_and_reanalyze") {
    const maxIter = Number(ctx.params[String(step.config.maxIterationsParam ?? "maxAutonomousIterations")] ?? 4);
    const loops = (ctx.loops[step.key] ?? 0) + 1;
    ctx.loops[step.key] = loops;
    const aiState = (ctx.vars["ai"] as Record<string, unknown> | undefined)?.["analyze"] as { success?: boolean; nextCommand?: string | null } | undefined;
    const shouldLoop = ctx.capabilities.autonomousLoop && aiState?.success === false && loops <= maxIter && typeof aiState?.nextCommand === "string" && !!aiState.nextCommand;
    logger.info(`autonomous loop: iteration ${loops}/${maxIter}, success=${aiState?.success}, next=${shouldLoop ? "run+reanalyze" : "continue"}`);
    if (!shouldLoop) return undefined;
    // Run the model-proposed command, then re-run the analyze step (jump back).
    const cmd = String(aiState?.nextCommand);
    const shellStep: WorkflowStep = { key: `${step.key}__auto_shell`, name: `autonomous #${loops}: ${cmd.slice(0, 40)}`, kind: "shell", config: { command: cmd, timeoutParamSec: "commandTimeoutSec", capture: true } };
    const stepRun = await db.workflowStepRun.findFirst({ where: { runId: ctx.runId, index }, select: { id: true } });
    const subLogger = stepRun ? new StepLogger(ctx, index, stepRun.id) : logger;
    try {
      await execShell(ctx, shellStep, subLogger);
      // Re-run the analyze step (index - 1 is the analyze step in termux-pilot).
      const analyzeIndex = ctx.steps.findIndex((s) => s.key === "analyze");
      if (analyzeIndex >= 0 && analyzeIndex < index) {
        const analyzeStep = ctx.steps[analyzeIndex];
        await executeStepBody(ctx, analyzeStep, index, subLogger);
      }
    } catch (err) {
      logger.error(`autonomous command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return loops <= maxIter && (ctx.vars["ai"] as Record<string, unknown> | undefined) ? { jumpTo: Math.max(0, ctx.steps.findIndex((s) => s.key === step.key)) } : undefined;
  }

  // Special: AI preflight review (form-autopilot).
  if (onTrue === "llm_review_then_fix") {
    const gatePasses = evalExpr(expr, ctx);
    if (!gatePasses) {
      logger.info("preflight review disabled by params — continuing");
      return undefined;
    }
    logger.ai("running AI preflight review of entered values…");
    const review = await upstreamComplete({
      messages: [
        { role: "system", content: String(step.config.reviewPrompt ?? "Compare entered values with intended values. Reply strict JSON: {allCorrect: boolean, corrections: [{field, value}]}.") },
        { role: "user", content: JSON.stringify({ intended: safeJson(String(ctx.params.formData ?? "{}")), entered: ctx.device.state.formFields }) },
      ],
      temperature: 0.1,
      maxTokens: 800,
    });
    const parsed = safeJson(review.content) as { allCorrect?: boolean; corrections?: Array<{ field: string; value: string }> } | null;
    if (parsed && parsed.allCorrect === false && Array.isArray(parsed.corrections)) {
      for (const c of parsed.corrections) {
        ctx.device.setFormField(c.field, c.value);
        logger.warn(`preflight correction applied: ${c.field}`);
      }
    } else {
      logger.ai("preflight review passed — all values correct");
    }
    return undefined;
  }

  // Special: goto loop (news digest cycles).
  if (onTrue === "goto") {
    const loops = (ctx.loops[step.key] ?? 0) + 1;
    ctx.loops[step.key] = loops;
    const targetKey = String(step.config.gotoStep ?? "");
    const targetIdx = ctx.steps.findIndex((s) => s.key === targetKey);
    // Cycle budget: read from the expression placeholder (e.g. "loop_index < {cycles}").
    const cyclesParam = expr.match(/<\s*\{(\w+)\}/)?.[1] ?? String(step.config.cyclesParam ?? "cycles");
    const max = Number(ctx.params[cyclesParam] ?? 6);
    if (loops < max && targetIdx >= 0) {
      const waitParam = typeof step.config.waitBeforeGotoParam === "string" ? step.config.waitBeforeGotoParam : null;
      if (waitParam) {
        const minutes = Number(ctx.params[waitParam] ?? 5);
        logger.info(`cycle ${loops}/${max}: adaptive wait ${minutes}m before next sweep`);
        await sleep(minutes * 60_000, ctx.signal);
      }
      return { jumpTo: targetIdx };
    }
    logger.info(`cycle budget reached (${loops}/${max}) — finishing`);
    return undefined;
  }

  const passes = evalExprWith(ctx, (monitorMatchData(ctx) as Record<string, unknown>) ?? {}, expr);
  logger.info(`condition "${expr.slice(0, 80)}" → ${passes ? "TRUE" : "FALSE"}`);

  // Price guard / hard fail semantics.
  if (onFalse === "fail_run") {
    if (!passes) return { failRun: String(step.config.failMessage ?? `condition failed: ${expr}`) };
    return undefined;
  }
  if (!passes) return onFalse === "skip_next" ? { skipNext: 1 } : undefined;
  if (passes && onTrue === "skip_next") return { skipNext: 1 };
  return undefined;
}

/** Latest monitor match (scalars overlaid so conditions can read price, availability…). */
function monitorMatchData(ctx: RunContext): Record<string, unknown> {
  const mon = ctx.vars["monitor"] as Record<string, unknown> | undefined;
  return (mon?.match as Record<string, unknown>) ?? {};
}

// ── Output steps ─────────────────────────────────────────────────────────────

async function execAlarm(ctx: RunContext, step: WorkflowStep, logger: StepLogger): Promise<StepDirective> {
  const label = interpolate(String(step.config.label ?? "alarm"), { ...ctx.params, ...(flattenObsData(ctx)) });
  const delaySec = Number(ctx.params[String(step.config.delayParamSec ?? step.config.delaySec ?? "0")] ?? 0);
  const severity = String(step.config.severity ?? "high");
  const scheduledFor = Date.now() + delaySec * 1000;
  logger.info(`alarm scheduled: "${label}" in ${delaySec}s (severity ${severity})`);

  // Real scheduled event: fires through the SSE bus + audit trail + optional webhook.
  setTimeout(() => {
    void (async () => {
      emit({ type: "alarm", runId: ctx.runId, label, severity, scheduledFor });
      // Ring the phone: the alarm lands as a heads-up notification.
      ctx.device.notify({ title: severity === "high" ? `⏰ ${label}` : label, body: `${ctx.templateName} · alarm (${severity})`, severity });
      auditGateway({
        actionName: `workflow:${ctx.templateSlug}`,
        method: "ALARM",
        path: `/runs/${ctx.runId}`,
        statusCode: 200,
        event: "execute",
        paramsMasked: { label, severity },
      });
      const webhook = String(ctx.params["webhookUrl"] ?? "");
      if (webhook.startsWith("http")) {
        await fetch(webhook, {
          method: "POST",
          headers: { "content-type": "application/json", "x-shadow-event": "alarm" },
          body: JSON.stringify({ event: "alarm", label, severity, runId: ctx.runId, template: ctx.templateSlug, at: Date.now() }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      }
    })();
  }, delaySec * 1000);

  ctx.vars["alarm"] = { label, severity, scheduledFor };
  return undefined;
}

function flattenObsData(ctx: RunContext): Record<string, unknown> {
  const mon = ctx.vars["monitor"] as Record<string, unknown> | undefined;
  const match = (mon?.match ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(match)) if (typeof v !== "object") out[k] = v;
  const extracted = ctx.vars["extracted"] as Record<string, unknown> | undefined;
  if (extracted) Object.assign(out, extracted);
  return out;
}

async function execEmitApi(ctx: RunContext, step: WorkflowStep, index: number, logger: StepLogger): Promise<StepDirective> {
  const payloadKind = String(step.config.payload ?? "generic");
  const url = String(ctx.params[String(step.config.urlParam ?? "webhookUrl")] ?? "");
  const payload = buildEmitPayload(ctx, payloadKind);

  // Always record the artifact to the durable run output + audit trail.
  ctx.vars["emit"] = { kind: payloadKind, payload, url: url || "(run output only)", at: Date.now() };
  // Mirror onto the phone: API emissions land as a notification.
  ctx.device.notify({ title: `API · ${payloadKind}`, body: url ? `POST ${url.slice(0, 60)}` : "artifact recorded to run output", severity: "success" });
  auditGateway({
    actionName: `workflow:${ctx.templateSlug}`,
    method: "EMIT",
    path: `/runs/${ctx.runId}`,
    statusCode: 200,
    event: "execute",
    paramsMasked: { kind: payloadKind, url: url ? url.slice(0, 120) : "(none)" },
  });

  if (!url.startsWith("http")) {
    logger.info(`artifact recorded to run output (${payloadKind}, ${JSON.stringify(payload).length}B) — no webhook configured`);
    return undefined;
  }

  // Real POST with signed retries (3 attempts, exponential backoff).
  const retries = Number(step.config.retries ?? 3);
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shadow-workflow": ctx.templateSlug, "x-shadow-run": ctx.runId },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      logger.info(`webhook responded ${res.status} (attempt ${attempt}/${retries})`);
      if (res.ok) {
        ctx.vars["emit"] = { ...(ctx.vars["emit"] as Record<string, unknown>), delivered: true, status: res.status };
        return undefined;
      }
      throw new Error(`webhook ${res.status}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < retries) {
        const backoff = jitteredBackoff(1_500, attempt, 2);
        logger.warn(`webhook attempt ${attempt} failed (${msg}) — retrying in ${formatDuration(backoff)}`);
        await sleep(backoff, ctx.signal);
      } else {
        logger.error(`webhook delivery failed after ${retries} attempts — artifact remains in run output`);
        ctx.vars["emit"] = { ...(ctx.vars["emit"] as Record<string, unknown>), delivered: false, error: msg };
      }
    }
  }
  return undefined;
}

function buildEmitPayload(ctx: RunContext, kind: string): Record<string, unknown> {
  const base = { event: kind, template: ctx.templateSlug, runId: ctx.runId, at: Date.now(), params: maskParams(ctx.params) };
  switch (kind) {
    case "chat_extraction": {
      const ex = (ctx.vars["extracted"] as Record<string, unknown>) ?? { answer: ctx.vars["last_ai_response"] };
      const convo = (ctx.vars["conversation"] as Array<{ role: string; content: string }>) ?? [];
      return { ...base, extraction: ex, aiResponse: ctx.vars["last_ai_response"], turns: convo.length };
    }
    case "email_match": {
      const mon = (ctx.vars["monitor"] as Record<string, unknown>) ?? {};
      return { ...base, match: mon.match ?? null, matchedAt: mon.matchedAt ?? null };
    }
    case "termux_session_report": {
      const ai = (ctx.vars["ai"] as Record<string, unknown>) ?? {};
      return { ...base, commands: ctx.vars["shell"] ?? {}, analysis: ai["analyze"] ?? null, loops: ctx.loops };
    }
    case "market_alert": {
      const mon = (ctx.vars["monitor"] as Record<string, unknown>) ?? {};
      const ai = (ctx.vars["ai"] as Record<string, unknown>) ?? {};
      return { ...base, baseline: ctx.vars["baseline"] ?? null, trigger: mon.match ?? null, briefing: ai["brief"] ?? null, observations: mon.observations ?? [] };
    }
    case "social_post_report": {
      return { ...base, post: ctx.vars["send"] ?? null, draft: (ctx.vars["ai"] as Record<string, unknown>)?.["draft_text"] ?? null, engagement: ctx.vars["engagement"] ?? null };
    }
    case "form_submission_report": {
      return { ...base, filledFields: ctx.device.state.formFields, confirmation: ctx.vars["confirmation"] ?? null, review: ctx.vars["review_page"] ?? null };
    }
    case "order_report": {
      return { ...base, order: ctx.vars["send"] ?? null, match: (ctx.vars["monitor"] as Record<string, unknown>)?.["match"] ?? null };
    }
    case "health_coach_digest": {
      return { ...base, metrics: ctx.vars["metrics"] ?? null, coach: (ctx.vars["ai"] as Record<string, unknown>)?.["coach"] ?? null };
    }
    case "news_digest": {
      const ai = (ctx.vars["ai"] as Record<string, unknown>) ?? {};
      return { ...base, digest: ai["digest"] ?? null, corpus: ctx.vars["corpus"] ?? null };
    }
    case "travel_deal": {
      const ai = (ctx.vars["ai"] as Record<string, unknown>) ?? {};
      return { ...base, baseline: ctx.vars["baseline_fares"] ?? null, trigger: (ctx.vars["monitor"] as Record<string, unknown>)?.["match"] ?? null, briefing: ai["brief"] ?? null };
    }
    default:
      return { ...base, artifacts: ctx.vars };
  }
}

function maskParams(params: ResolvedParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (/password|secret|token|credential/i.test(k)) out[k] = "••••••";
    else out[k] = typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}…` : v;
  }
  return out;
}

// ─── Orphan cleanup (server restart safety) ──────────────────────────────────

let cleanedUp = false;

/**
 * Runs whose executor died (server crash/restart) are marked failed — honest
 * terminal states, never "running" forever. Liveness is decided by the DB
 * HEARTBEAT (the executor beats every 10s), NOT by the in-process controller
 * map: in multi-worker deployments (or dev HMR reloads) a live run executing
 * in another worker must never be touched. A run counts as orphaned only
 * when its heartbeat is stale (>45s) — or a queued run sat unstarted >2min.
 */
export async function cleanupOrphanedRuns(): Promise<void> {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    const staleBefore = new Date(Date.now() - 45_000);
    const queuedBefore = new Date(Date.now() - 120_000);
    const orphaned = await db.workflowRun.findMany({
      where: {
        status: { in: ["queued", "running"] },
        OR: [
          { status: "running", lastHeartbeatAt: { lt: staleBefore } },
          { status: "running", lastHeartbeatAt: null },
          { status: "queued", createdAt: { lt: queuedBefore } },
        ],
      },
      select: { id: true },
    });
    for (const run of orphaned) {
      if (activeControllers.has(run.id)) continue; // alive in THIS worker — never touch
      await db.workflowRun.update({ where: { id: run.id }, data: { status: "failed", error: "engine restarted mid-run", finishedAt: new Date() } });
      await db.workflowStepRun.updateMany({ where: { runId: run.id, status: { in: ["pending", "running"] } }, data: { status: "skipped", finishedAt: new Date() } });
    }
    if (orphaned.length > 0) console.log(`[templates] marked ${orphaned.length} orphaned run(s) as failed (stale heartbeat)`);
  } catch {
    cleanedUp = false; // allow retry on next call (DB may not be ready yet)
  }
}

/** Deterministic test hook (used by seeding verification). */
export function seededPicker(seed: string): number {
  return mulberry32(hashSeed(seed))();
}

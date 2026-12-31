// ─── Workflow Template DSL — shared types, defaults & validation ────────────
// A template is an ordered chain of typed steps. Steps carry per-step retry /
// fallback / timeout / humanize overrides on top of the template-level
// capability stack. This module is the single source of truth for the DSL
// shape; the engine (engine.ts), the AI-chat customizer (chat route) and the
// UI editor all validate through `validateSteps` / `validateParamsSchema`.

// ─── Step kinds ──────────────────────────────────────────────────────────────

/**
 * Every primitive the engine can execute. Grouped by plane:
 *  • device  — app-surface automation (delegated to the stealth device plane)
 *  • ai      — genuine model inference; the run ALWAYS waits real model latency
 *  • control — flow / timing / monitoring
 *  • output  — alarms, API emission, reports
 */
export type WorkflowStepKind =
  | "open_app"
  | "navigate"
  | "login"
  | "type_text"
  | "attach_file"
  | "send"
  | "screenshot"
  | "wait_ai_response"
  | "ai_generate"
  | "extract_response"
  | "monitor"
  | "shell"
  | "wait"
  | "condition"
  | "alarm"
  | "emit_api";

export type WorkflowStepPlane = "device" | "ai" | "control" | "output";

/** Static metadata per step kind (UI badges + engine defaults). */
export const STEP_KIND_META: Record<
  WorkflowStepKind,
  { plane: WorkflowStepPlane; label: string; defaultTimeoutMs: number; summary: string }
> = {
  open_app:        { plane: "device",  label: "Open app",       defaultTimeoutMs: 120_000,    summary: "Launch the target app (adaptive load wait)" },
  navigate:        { plane: "device",  label: "Navigate",       defaultTimeoutMs: 120_000,    summary: "Move to a screen / section inside the app" },
  login:           { plane: "device",  label: "Login",          defaultTimeoutMs: 300_000,    summary: "Credential entry — executed once, session-cached" },
  type_text:       { plane: "device",  label: "Type text",      defaultTimeoutMs: 300_000,    summary: "Humanized text entry (jitter · hesitations · typos + fixes)" },
  attach_file:     { plane: "device",  label: "Attach file",    defaultTimeoutMs: 180_000,    summary: "Attach an image / document to the composer" },
  send:            { plane: "device",  label: "Send / submit",  defaultTimeoutMs: 120_000,    summary: "Send the composed message or submit the form" },
  screenshot:      { plane: "device",  label: "Screenshot",     defaultTimeoutMs: 60_000,     summary: "Capture the current screen state for review" },
  wait_ai_response:{ plane: "ai",      label: "Await AI reply", defaultTimeoutMs: 1_800_000,  summary: "Genuinely wait for the full AI response (minutes–hours, streamed)" },
  ai_generate:     { plane: "ai",      label: "AI generate",    defaultTimeoutMs: 600_000,    summary: "Produce content / analysis with the real model" },
  extract_response:{ plane: "ai",      label: "Extract",        defaultTimeoutMs: 300_000,    summary: "Pull structured data out of the last output" },
  monitor:         { plane: "control", label: "Monitor loop",   defaultTimeoutMs: 3_600_000,  summary: "Poll a condition with adaptive pacing until met (or budget spent)" },
  shell:           { plane: "control", label: "Shell command",  defaultTimeoutMs: 600_000,    summary: "Run a command / script and capture its output" },
  wait:            { plane: "control", label: "Adaptive wait",  defaultTimeoutMs: 600_000,    summary: "Context-aware sleep (respects observed load, golden-ratio jitter)" },
  condition:       { plane: "control", label: "Condition",      defaultTimeoutMs: 120_000,    summary: "Branch: continue, skip or stop based on run context" },
  alarm:           { plane: "output",  label: "Alarm",          defaultTimeoutMs: 3_600_000,  summary: "Schedule a labelled alert (toast + audit + optional webhook)" },
  emit_api:        { plane: "output",  label: "Emit to API",    defaultTimeoutMs: 300_000,    summary: "POST the artifact to the gateway / webhook with retries" },
};

// ─── Capability stack (always present; user may disable pieces) ─────────────

export interface TemplateCapabilities {
  /** Adaptive expect-loading-time / sleep that respects observed workflow latency. */
  adaptiveWait: boolean;
  /** Robust execution: step isolation, bounded retries, never crashes the run. */
  robust: boolean;
  /** Fallbacks: alternate executor path when the primary path fails. */
  fallbacks: boolean;
  /** Efficiency: session reuse, redundant-step skipping, adaptive poll back-off. */
  efficiency: boolean;
  /** Human-like actions: jitter, hesitations, typing errors + fixes, random timeouts. */
  humanLike: boolean;
  /** Human-logic understanding + self-correction (model-guided recovery on failure). */
  humanLogic: boolean;
  /** Autonomous loop / self-heal: keep retrying around transient failures unless disabled. */
  autonomousLoop: boolean;
}

export const DEFAULT_CAPABILITIES: TemplateCapabilities = {
  adaptiveWait: true,
  robust: true,
  fallbacks: true,
  efficiency: true,
  humanLike: true,
  humanLogic: true,
  autonomousLoop: true,
};

export const CAPABILITY_META: { key: keyof TemplateCapabilities; label: string; description: string }[] = [
  { key: "adaptiveWait",   label: "Adaptive waits",     description: "Expect-loading times and sleeps adapt to the observed pace of the workflow instead of fixed guesses." },
  { key: "robust",         label: "Robust execution",    description: "Every step is isolated; transient failures are retried with exponential backoff and never crash the run." },
  { key: "fallbacks",      label: "Fallbacks",           description: "When the primary path fails, a configured alternate path is attempted automatically." },
  { key: "efficiency",     label: "Efficiency",          description: "Sessions are reused (login once), redundant steps skipped and quiet monitors back off exponentially." },
  { key: "humanLike",      label: "Human-like actions",  description: "Gaussian jitter, hesitations, realistic typing errors (with corrections) and randomized timeouts." },
  { key: "humanLogic",     label: "Human logic + self-correct", description: "On failure the model reasons over the mistake and proposes a corrected path — like a human would." },
  { key: "autonomousLoop", label: "Autonomous loop",     description: "The workflow keeps operating and self-heals around failures until its goal is met, unless disabled." },
];

// ─── Steps ───────────────────────────────────────────────────────────────────

export interface StepRetry {
  maxAttempts: number;
  backoffMs: number;
  backoffMultiplier: number;
}

export interface StepFallback {
  /** Alternate executor to try when all attempts of the primary path failed. */
  kind: WorkflowStepKind;
  config: Record<string, unknown>;
  note?: string;
}

export interface StepHumanize {
  enabled?: boolean;
  /** [minMs, maxMs] gaussian jitter band applied to inter-action delays. */
  jitterMs?: [number, number];
  /** Probability of a multi-second "human" hesitation before the action. */
  hesitateChance?: number;
  /** Probability a typed character is wrong (and corrected like a human). */
  typoChance?: number;
  /** Probability of an unexpected extra pause mid-sequence. */
  pauseChance?: number;
}

export interface WorkflowStep {
  /** Stable id within the template (referenced by logs / conditions). */
  key: string;
  /** Display name. */
  name: string;
  kind: WorkflowStepKind;
  /** Human-readable description of what this step does in THIS template. */
  description?: string;
  /** Kind-specific configuration (documented per kind in catalog + engine). */
  config: Record<string, unknown>;
  retry?: StepRetry;
  fallback?: StepFallback | null;
  /** Per-step timeout override (engine default from STEP_KIND_META otherwise). */
  timeoutMs?: number;
  humanize?: StepHumanize | null;
  enabled?: boolean;
}

// ─── Params ──────────────────────────────────────────────────────────────────

export type TemplateParamType = "string" | "text" | "number" | "boolean" | "select" | "secret";

export interface TemplateParam {
  key: string;
  label: string;
  type: TemplateParamType;
  /** string | number | boolean (matching the type). */
  default?: string | number | boolean;
  help?: string;
  options?: string[];
  required?: boolean;
  placeholder?: string;
}

export type ResolvedParams = Record<string, string | number | boolean>;

// ─── Run-time types (engine ↔ UI) ────────────────────────────────────────────

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type StepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled";

export interface StepLogLine {
  ts: number;
  level: "info" | "warn" | "error" | "ai" | "human" | "device";
  msg: string;
}

// ─── Validation ──────────────────────────────────────────────────────────────

const STEP_KINDS = new Set(Object.keys(STEP_KIND_META));

/** Narrow + default an unknown step object into a valid WorkflowStep (or null). */
export function parseStep(raw: unknown): WorkflowStep | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === "string" && STEP_KINDS.has(r.kind) ? (r.kind as WorkflowStepKind) : null;
  const key = typeof r.key === "string" && r.key.trim().length > 0 ? r.key.trim().slice(0, 64) : null;
  if (!kind || !key) return null;
  const name = typeof r.name === "string" && r.name.trim().length > 0 ? r.name.trim().slice(0, 120) : STEP_KIND_META[kind].label;
  const config = typeof r.config === "object" && r.config !== null && !Array.isArray(r.config) ? (r.config as Record<string, unknown>) : {};
  const out: WorkflowStep = { key, name, kind, config };
  if (typeof r.description === "string") out.description = r.description.slice(0, 400);
  if (typeof r.enabled === "boolean") out.enabled = r.enabled;
  if (typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs) && r.timeoutMs >= 1_000 && r.timeoutMs <= 86_400_000) {
    out.timeoutMs = Math.floor(r.timeoutMs);
  }
  if (typeof r.retry === "object" && r.retry !== null) {
    const t = r.retry as Record<string, unknown>;
    const maxAttempts = typeof t.maxAttempts === "number" ? Math.min(10, Math.max(1, Math.floor(t.maxAttempts))) : 3;
    const backoffMs = typeof t.backoffMs === "number" ? Math.min(600_000, Math.max(100, Math.floor(t.backoffMs))) : 800;
    const backoffMultiplier = typeof t.backoffMultiplier === "number" ? Math.min(6, Math.max(1, t.backoffMultiplier)) : 2;
    out.retry = { maxAttempts, backoffMs, backoffMultiplier };
  }
  if (typeof r.fallback === "object" && r.fallback !== null) {
    const f = r.fallback as Record<string, unknown>;
    if (typeof f.kind === "string" && STEP_KINDS.has(f.kind)) {
      out.fallback = {
        kind: f.kind as WorkflowStepKind,
        config: typeof f.config === "object" && f.config !== null ? (f.config as Record<string, unknown>) : {},
        note: typeof f.note === "string" ? f.note.slice(0, 200) : undefined,
      };
    }
  }
  if (typeof r.humanize === "object" && r.humanize !== null) {
    const h = r.humanize as Record<string, unknown>;
    const hm: StepHumanize = {};
    if (typeof h.enabled === "boolean") hm.enabled = h.enabled;
    if (Array.isArray(h.jitterMs) && h.jitterMs.length === 2 && h.jitterMs.every((n) => typeof n === "number")) {
      hm.jitterMs = [Math.max(0, h.jitterMs[0] as number), Math.min(60_000, h.jitterMs[1] as number)];
    }
    for (const k of ["hesitateChance", "typoChance", "pauseChance"] as const) {
      if (typeof h[k] === "number") hm[k] = Math.min(1, Math.max(0, h[k]));
    }
    out.humanize = hm;
  }
  return out;
}

/** Validate a full steps array — returns the parsed steps plus human-readable errors. */
export function validateSteps(raw: unknown): { steps: WorkflowStep[]; errors: string[] } {
  const errors: string[] = [];
  const steps: WorkflowStep[] = [];
  if (!Array.isArray(raw)) return { steps, errors: ["steps must be an array"] };
  const seen = new Set<string>();
  raw.forEach((entry, i) => {
    const step = parseStep(entry);
    if (!step) {
      errors.push(`step[${i}]: invalid shape (needs a known kind + key)`);
      return;
    }
    if (seen.has(step.key)) {
      errors.push(`step[${i}]: duplicate key "${step.key}"`);
      return;
    }
    seen.add(step.key);
    steps.push(step);
  });
  if (steps.length === 0) errors.push("at least one step is required");
  return { steps, errors };
}

/** Validate a template param schema array. */
export function validateParamsSchema(raw: unknown): { params: TemplateParam[]; errors: string[] } {
  const errors: string[] = [];
  const params: TemplateParam[] = [];
  if (!Array.isArray(raw)) return { params, errors: ["paramsSchema must be an array"] };
  const seen = new Set<string>();
  raw.forEach((entry, i) => {
    if (typeof entry !== "object" || entry === null) {
      errors.push(`param[${i}]: must be an object`);
      return;
    }
    const p = entry as Record<string, unknown>;
    const key = typeof p.key === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(p.key) ? p.key : null;
    if (!key) {
      errors.push(`param[${i}]: key must match [a-zA-Z][a-zA-Z0-9_]*`);
      return;
    }
    if (seen.has(key)) {
      errors.push(`param[${i}]: duplicate key "${key}"`);
      return;
    }
    seen.add(key);
    const type = (["string", "text", "number", "boolean", "select", "secret"] as TemplateParamType[]).includes(p.type as TemplateParamType)
      ? (p.type as TemplateParamType)
      : "string";
    const param: TemplateParam = { key, label: typeof p.label === "string" ? p.label.slice(0, 120) : key, type };
    if (p.default !== undefined) {
      if (type === "number" && typeof p.default === "number" && Number.isFinite(p.default)) param.default = p.default;
      else if (type === "boolean" && typeof p.default === "boolean") param.default = p.default;
      else if ((type === "string" || type === "text" || type === "select" || type === "secret") && typeof p.default === "string") param.default = p.default.slice(0, 4000);
      else errors.push(`param[${i}]: default type mismatch for ${type}`);
    }
    if (typeof p.help === "string") param.help = p.help.slice(0, 300);
    if (typeof p.placeholder === "string") param.placeholder = p.placeholder.slice(0, 200);
    if (typeof p.required === "boolean") param.required = p.required;
    if (type === "select") {
      if (Array.isArray(p.options) && p.options.every((o) => typeof o === "string") && p.options.length > 0) {
        param.options = (p.options as string[]).slice(0, 24);
      } else {
        errors.push(`param[${i}]: select params need non-empty string options`);
      }
      if (param.default !== undefined && param.options && !param.options.includes(String(param.default))) {
        errors.push(`param[${i}]: default must be one of the options`);
      }
    }
    params.push(param);
  });
  return { params, errors };
}

/** Validate a capabilities object (partial allowed → merged over defaults). */
export function parseCapabilities(raw: unknown): TemplateCapabilities {
  const out: TemplateCapabilities = { ...DEFAULT_CAPABILITIES };
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const key of Object.keys(DEFAULT_CAPABILITIES) as (keyof TemplateCapabilities)[]) {
      const v = (raw as Record<string, unknown>)[key];
      if (typeof v === "boolean") out[key] = v;
    }
  }
  return out;
}

/** Resolve run params against the schema: defaults + coercion + required checks. */
export function resolveParams(schema: TemplateParam[], provided: Record<string, unknown>): { params: ResolvedParams; errors: string[] } {
  const params: ResolvedParams = {};
  const errors: string[] = [];
  for (const p of schema) {
    const rawVal = provided[p.key];
    if (rawVal === undefined || rawVal === null || rawVal === "") {
      if (p.default !== undefined) params[p.key] = p.default;
      if (p.required && (p.default === undefined || p.default === "")) errors.push(`"${p.label}" is required`);
      continue;
    }
    if (p.type === "number") {
      const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (Number.isFinite(n)) params[p.key] = n;
      else errors.push(`"${p.label}" must be a number`);
    } else if (p.type === "boolean") {
      params[p.key] = rawVal === true || rawVal === "true" || rawVal === 1;
    } else {
      if (p.type === "select" && p.options && !p.options.includes(String(rawVal))) {
        errors.push(`"${p.label}" must be one of: ${p.options.join(", ")}`);
        continue;
      }
      params[p.key] = String(rawVal).slice(0, 8000);
    }
  }
  return { params, errors };
}

/** Interpolate {param} placeholders inside a string using resolved params + context. */
export function interpolate(text: string, vars: Record<string, unknown>): string {
  return text.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (match, name: string) => {
    const v = vars[name];
    if (v === undefined || v === null) return match;
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  });
}

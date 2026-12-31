// ─── Template store: seeding + DTO mapping ──────────────────────────────────
// Built-ins are auto-seeded on first use (sandbox rebuilds reset the DB —
// the first templates API call restores the catalog idempotently).

import { db } from "@/lib/db";
import { TEMPLATE_DEFS } from "./catalog";
import { DEFAULT_CAPABILITIES, parseCapabilities, validateParamsSchema, validateSteps, type TemplateCapabilities, type TemplateParam, type WorkflowStep } from "./types";

export interface TemplateDTO {
  id: string;
  slug: string;
  name: string;
  category: string;
  icon: string;
  accent: string;
  description: string;
  version: number;
  paramsSchema: TemplateParam[];
  defaultParams: Record<string, string | number | boolean>;
  steps: WorkflowStep[];
  capabilities: TemplateCapabilities;
  isBuiltIn: boolean;
  enabled: boolean;
  usageCount: number;
  runsTotal: number;
  runsSucceeded: number;
  runsFailed: number;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunStepDTO {
  id: string;
  index: number;
  key: string;
  name: string;
  kind: string;
  status: string;
  attempt: number;
  logs: Array<{ ts: number; level: string; msg: string }>;
  detail: Record<string, unknown>;
  error: string | null;
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RunDTO {
  id: string;
  templateId: string;
  templateSlug: string;
  templateName: string;
  templateAccent: string;
  trigger: string;
  status: string;
  params: Record<string, unknown>;
  capabilities: TemplateCapabilities;
  progress: number;
  stepIndex: number;
  totalSteps: number;
  currentStepName: string;
  output: Record<string, unknown> | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastHeartbeatAt: string | null;
  createdAt: string;
  steps: RunStepDTO[];
}

type TemplateRow = {
  id: string; slug: string; name: string; category: string; icon: string; accent: string; description: string;
  version: number; paramsSchema: string; defaultParams: string; steps: string; capabilities: string;
  isBuiltIn: boolean; enabled: boolean; usageCount: number; createdAt: Date; updatedAt: Date;
};

function toTemplateDTO(t: TemplateRow, extra: { runsTotal: number; runsSucceeded: number; runsFailed: number; lastRunAt: string | null }): TemplateDTO {
  let params: TemplateParam[] = [];
  let defaults: Record<string, string | number | boolean> = {};
  let steps: WorkflowStep[] = [];
  try { params = JSON.parse(t.paramsSchema) as TemplateParam[]; } catch { /* seeded fresh below */ }
  try { defaults = JSON.parse(t.defaultParams) as Record<string, string | number | boolean>; } catch { defaults = {}; }
  try { steps = JSON.parse(t.steps) as WorkflowStep[]; } catch { steps = []; }
  let capabilities: TemplateCapabilities;
  try { capabilities = parseCapabilities(JSON.parse(t.capabilities)); } catch { capabilities = { ...DEFAULT_CAPABILITIES }; }
  return {
    id: t.id,
    slug: t.slug,
    name: t.name,
    category: t.category,
    icon: t.icon,
    accent: t.accent,
    description: t.description,
    version: t.version,
    paramsSchema: params,
    defaultParams: defaults,
    steps,
    capabilities,
    isBuiltIn: t.isBuiltIn,
    enabled: t.enabled,
    usageCount: t.usageCount,
    ...extra,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

/**
 * Idempotent built-in seeding: upserts the 10 catalog templates by slug.
 * Returns the number of templates ensured.
 */
export async function ensureSeeded(): Promise<number> {
  let count = 0;
  for (const def of TEMPLATE_DEFS) {
    const existing = await db.workflowTemplate.findUnique({ where: { slug: def.slug } });
    const data = {
      name: def.name,
      category: def.category,
      icon: def.icon,
      accent: def.accent,
      description: def.description,
      paramsSchema: JSON.stringify(def.paramsSchema),
      defaultParams: JSON.stringify(def.defaultParams),
      steps: JSON.stringify(def.steps),
      capabilities: JSON.stringify(def.capabilities),
      isBuiltIn: true,
    };
    if (existing) {
      // Built-ins stay in sync with the catalog unless the user customized
      // them (version bump beyond 1) — then the user's version wins.
      if (existing.isBuiltIn && existing.version <= 1) {
        await db.workflowTemplate.update({ where: { slug: def.slug }, data });
      }
    } else {
      await db.workflowTemplate.create({ data: { slug: def.slug, ...data } });
    }
    count++;
  }
  return count;
}

/** List templates with run aggregates. */
export async function listTemplates(): Promise<TemplateDTO[]> {
  await ensureSeeded();
  const rows = await db.workflowTemplate.findMany({ orderBy: { createdAt: "asc" } });
  const out: TemplateDTO[] = [];
  for (const row of rows) {
    const [runsTotal, runsSucceeded, runsFailed, lastRun] = await Promise.all([
      db.workflowRun.count({ where: { templateId: row.id } }),
      db.workflowRun.count({ where: { templateId: row.id, status: "succeeded" } }),
      db.workflowRun.count({ where: { templateId: row.id, status: "failed" } }),
      db.workflowRun.findFirst({ where: { templateId: row.id }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    ]);
    out.push(
      toTemplateDTO(row, {
        runsTotal,
        runsSucceeded,
        runsFailed,
        lastRunAt: lastRun?.createdAt.toISOString() ?? null,
      }),
    );
  }
  return out;
}

export async function getTemplate(idOrSlug: string): Promise<TemplateDTO | null> {
  const row = await db.workflowTemplate.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
  });
  if (!row) return null;
  const [runsTotal, runsSucceeded, runsFailed, lastRun] = await Promise.all([
    db.workflowRun.count({ where: { templateId: row.id } }),
    db.workflowRun.count({ where: { templateId: row.id, status: "succeeded" } }),
    db.workflowRun.count({ where: { templateId: row.id, status: "failed" } }),
    db.workflowRun.findFirst({ where: { templateId: row.id }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
  ]);
  return toTemplateDTO(row, { runsTotal, runsSucceeded, runsFailed, lastRunAt: lastRun?.createdAt.toISOString() ?? null });
}

export async function getRun(runId: string): Promise<RunDTO | null> {
  const run = await db.workflowRun.findUnique({
    where: { id: runId },
    include: { template: { select: { slug: true, name: true, accent: true } }, steps: { orderBy: { index: "asc" } } },
  });
  if (!run) return null;
  return {
    id: run.id,
    templateId: run.templateId,
    templateSlug: run.template.slug,
    templateName: run.template.name,
    templateAccent: run.template.accent,
    trigger: run.trigger,
    status: run.status,
    params: safeParse(run.params, {}),
    capabilities: parseCapabilities(safeParse(run.capabilities, {})),
    progress: run.progress,
    stepIndex: run.stepIndex,
    totalSteps: run.totalSteps,
    currentStepName: run.currentStepName,
    output: run.output ? safeParse(run.output, null) : null,
    error: run.error,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    lastHeartbeatAt: run.lastHeartbeatAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
    steps: run.steps.map((s) => ({
      id: s.id,
      index: s.index,
      key: s.key,
      name: s.name,
      kind: s.kind,
      status: s.status,
      attempt: s.attempt,
      logs: safeParse(s.logs, []),
      detail: safeParse(s.detail, {}),
      error: s.error,
      durationMs: s.durationMs,
      startedAt: s.startedAt?.toISOString() ?? null,
      finishedAt: s.finishedAt?.toISOString() ?? null,
    })),
  };
}

export async function listRuns(opts: { templateId?: string; status?: string; limit?: number }): Promise<RunDTO[]> {
  const runs = await db.workflowRun.findMany({
    where: {
      ...(opts.templateId ? { templateId: opts.templateId } : {}),
      ...(opts.status ? { status: opts.status } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(100, Math.max(1, opts.limit ?? 25)),
    include: { template: { select: { slug: true, name: true, accent: true } }, steps: { orderBy: { index: "asc" } } },
  });
  return runs.map((run) => ({
    id: run.id,
    templateId: run.templateId,
    templateSlug: run.template.slug,
    templateName: run.template.name,
    templateAccent: run.template.accent,
    trigger: run.trigger,
    status: run.status,
    params: safeParse(run.params, {}),
    capabilities: parseCapabilities(safeParse(run.capabilities, {})),
    progress: run.progress,
    stepIndex: run.stepIndex,
    totalSteps: run.totalSteps,
    currentStepName: run.currentStepName,
    output: run.output ? safeParse(run.output, null) : null,
    error: run.error,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    lastHeartbeatAt: run.lastHeartbeatAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
    steps: run.steps.map((s) => ({
      id: s.id,
      index: s.index,
      key: s.key,
      name: s.name,
      kind: s.kind,
      status: s.status,
      attempt: s.attempt,
      logs: safeParse(s.logs, []),
      detail: safeParse(s.detail, {}),
      error: s.error,
      durationMs: s.durationMs,
      startedAt: s.startedAt?.toISOString() ?? null,
      finishedAt: s.finishedAt?.toISOString() ?? null,
    })),
  }));
}

/** Validate + persist a template patch (steps/params/capabilities/name/…). */
export async function applyTemplatePatch(
  id: string,
  patch: {
    name?: string;
    description?: string;
    paramsSchema?: unknown;
    defaultParams?: unknown;
    steps?: unknown;
    capabilities?: unknown;
    enabled?: boolean;
  },
): Promise<{ ok: true; errors: string[] } | { ok: false; errors: string[] }> {
  const row = await db.workflowTemplate.findUnique({ where: { id } });
  if (!row) return { ok: false, errors: ["template not found"] };
  const errors: string[] = [];
  const data: Record<string, unknown> = {};

  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (name.length < 2 || name.length > 80) errors.push("name must be 2-80 chars");
    else data.name = name;
  }
  if (patch.description !== undefined) data.description = String(patch.description).slice(0, 800);
  if (patch.enabled !== undefined) data.enabled = Boolean(patch.enabled);

  let paramsSchema = JSON.parse(row.paramsSchema) as TemplateParam[];
  if (patch.paramsSchema !== undefined) {
    const v = validateParamsSchema(patch.paramsSchema);
    errors.push(...v.errors);
    paramsSchema = v.params;
    data.paramsSchema = JSON.stringify(v.params);
  }
  if (patch.defaultParams !== undefined) {
    const provided = (typeof patch.defaultParams === "object" && patch.defaultParams !== null ? patch.defaultParams : {}) as Record<string, unknown>;
    const resolved: Record<string, string | number | boolean> = {};
    for (const p of paramsSchema) {
      const raw = provided[p.key];
      if (raw === undefined || raw === null) {
        if (p.default !== undefined) resolved[p.key] = p.default;
        continue;
      }
      if (p.type === "number") {
        const n = Number(raw);
        if (Number.isFinite(n)) resolved[p.key] = n;
        else errors.push(`defaultParams.${p.key} must be a number`);
      } else if (p.type === "boolean") {
        resolved[p.key] = raw === true || raw === "true";
      } else {
        resolved[p.key] = String(raw).slice(0, 8000);
      }
    }
    data.defaultParams = JSON.stringify(resolved);
  }
  if (patch.steps !== undefined) {
    const v = validateSteps(patch.steps);
    errors.push(...v.errors);
    if (v.errors.length === 0) data.steps = JSON.stringify(v.steps);
  }
  if (patch.capabilities !== undefined) {
    data.capabilities = JSON.stringify(parseCapabilities(patch.capabilities));
  }

  if (errors.length > 0) return { ok: false, errors };
  await db.workflowTemplate.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  return { ok: true, errors: [] };
}

function safeParse<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

// GET / PATCH / DELETE /api/templates/[templateId]
// GET returns the full template (steps + params + capabilities + runs).
// PATCH applies a validated customization (UI editor or AI chat patch) and
// bumps the version. DELETE removes a user-created template (built-ins are
// protected — disable them instead).

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { applyTemplatePatch, getRun, getTemplate, listRuns } from "@/lib/templates/store";

export async function GET(_req: Request, { params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  try {
    const template = await getTemplate(templateId);
    if (!template) return NextResponse.json({ error: "template_not_found" }, { status: 404 });
    const runs = await listRuns({ templateId: template.id, limit: 10 });
    return NextResponse.json({ template, runs });
  } catch (err) {
    return NextResponse.json({ error: "template_get_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const result = await applyTemplatePatch(templateId, {
      name: body.name !== undefined ? String(body.name) : undefined,
      description: body.description !== undefined ? String(body.description) : undefined,
      paramsSchema: body.paramsSchema,
      defaultParams: body.defaultParams,
      steps: body.steps,
      capabilities: body.capabilities,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
    });
    if (!result.ok) return NextResponse.json({ error: "validation_failed", errors: result.errors }, { status: 422 });
    const template = await getTemplate(templateId);
    return NextResponse.json({ ok: true, template, errors: result.errors });
  } catch (err) {
    return NextResponse.json({ error: "template_patch_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  try {
    const row = await db.workflowTemplate.findUnique({ where: { id: templateId } });
    if (!row) return NextResponse.json({ error: "template_not_found" }, { status: 404 });
    if (row.isBuiltIn) {
      return NextResponse.json({ error: "builtin_protected", detail: "Built-in templates cannot be deleted — disable them instead." }, { status: 409 });
    }
    const active = await db.workflowRun.findFirst({ where: { templateId, status: { in: ["queued", "running"] } } });
    if (active) {
      return NextResponse.json({ error: "active_runs", detail: "Cancel active runs before deleting this template." }, { status: 409 });
    }
    await db.workflowTemplate.delete({ where: { id: templateId } }); // runs cascade via FK
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: "template_delete_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// POST on the detail route = quick run lookup convenience (used by the UI deep-link).
export async function POST(req: NextRequest, { params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  try {
    const body = (await req.json()) as { runId?: string };
    if (!body.runId) return NextResponse.json({ error: "runId_required" }, { status: 400 });
    const run = await getRun(body.runId);
    if (!run || run.templateId !== templateId) return NextResponse.json({ error: "run_not_found" }, { status: 404 });
    return NextResponse.json({ run });
  } catch (err) {
    return NextResponse.json({ error: "run_lookup_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

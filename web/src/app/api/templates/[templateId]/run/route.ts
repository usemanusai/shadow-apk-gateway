// POST /api/templates/[templateId]/run — start a real template run.
// Body: { params?: Record<string, string|number|boolean>, appId?: string, trigger?: string }
// Returns { runId, queued }. Live progress: SSE /api/runs/[runId]/stream.

import { NextRequest, NextResponse } from "next/server";
import { startRun, cleanupOrphanedRuns } from "@/lib/templates/engine";
import { getTemplate } from "@/lib/templates/store";
import { resolveParams } from "@/lib/templates/types";

export async function POST(req: NextRequest, { params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  try {
    await cleanupOrphanedRuns();
    const template = await getTemplate(templateId);
    if (!template) return NextResponse.json({ error: "template_not_found" }, { status: 404 });
    if (!template.enabled) return NextResponse.json({ error: "template_disabled", detail: "Enable the template before running it." }, { status: 409 });

    const body = (await req.json().catch(() => ({}))) as { params?: Record<string, unknown>; appId?: string; trigger?: string };
    const provided = body.params ?? {};
    // Seed provided params with the template defaults so resolveParams only
    // has to validate overrides.
    const merged: Record<string, unknown> = { ...template.defaultParams, ...provided };
    const { params: resolved, errors } = resolveParams(template.paramsSchema, merged);
    if (errors.length > 0) return NextResponse.json({ error: "validation_failed", errors }, { status: 422 });

    const started = await startRun({
      templateId: template.id,
      templateSlug: template.slug,
      templateName: template.name,
      steps: template.steps,
      params: resolved,
      capabilities: template.capabilities,
      appId: typeof body.appId === "string" && body.appId ? body.appId : null,
      trigger: typeof body.trigger === "string" ? body.trigger.slice(0, 32) : "manual",
    });
    return NextResponse.json({ ok: true, runId: started.runId, queued: started.queued });
  } catch (err) {
    return NextResponse.json({ error: "run_start_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

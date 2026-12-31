// GET /api/templates — the 10 built-in templates + any user-created ones,
// with run aggregates. Auto-seeds built-ins on first call (sandbox-rebuild safe).

import { NextResponse } from "next/server";
import { listTemplates } from "@/lib/templates/store";
import { cleanupOrphanedRuns } from "@/lib/templates/engine";
import { STEP_KIND_META, CAPABILITY_META } from "@/lib/templates/types";

export async function GET() {
  try {
    await cleanupOrphanedRuns();
    const templates = await listTemplates();
    return NextResponse.json({
      templates,
      meta: {
        stepKinds: Object.fromEntries(Object.entries(STEP_KIND_META).map(([k, v]) => [k, { plane: v.plane, label: v.label, defaultTimeoutMs: v.defaultTimeoutMs, summary: v.summary }])),
        capabilities: CAPABILITY_META,
      },
    });
  } catch (err) {
    return NextResponse.json({ error: "templates_list_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

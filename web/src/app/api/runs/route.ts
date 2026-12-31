// GET /api/runs — recent runs across templates (filters: templateId, status, limit).

import { NextRequest, NextResponse } from "next/server";
import { cleanupOrphanedRuns } from "@/lib/templates/engine";
import { listRuns } from "@/lib/templates/store";

export async function GET(req: NextRequest) {
  try {
    await cleanupOrphanedRuns();
    const url = new URL(req.url);
    const templateId = url.searchParams.get("templateId") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 25);
    const runs = await listRuns({ templateId, status, limit: Number.isFinite(limit) ? limit : 25 });
    return NextResponse.json({ runs });
  } catch (err) {
    return NextResponse.json({ error: "runs_list_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

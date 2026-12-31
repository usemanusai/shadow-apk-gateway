// GET / DELETE /api/runs/[runId]
// GET returns the full run (steps, logs, output). DELETE = graceful cancel:
// the abort signal propagates through every wait/stream and a terminal state
// is guaranteed — the stop button can never wedge a run.

import { NextResponse } from "next/server";
import { cancelRun } from "@/lib/templates/engine";
import { getRun } from "@/lib/templates/store";

export async function GET(_req: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  try {
    const run = await getRun(runId);
    if (!run) return NextResponse.json({ error: "run_not_found" }, { status: 404 });
    return NextResponse.json({ run });
  } catch (err) {
    return NextResponse.json({ error: "run_get_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  try {
    const outcome = await cancelRun(runId);
    if (outcome === "not_active") {
      const run = await getRun(runId);
      if (!run) return NextResponse.json({ error: "run_not_found" }, { status: 404 });
      return NextResponse.json({ ok: true, outcome, run });
    }
    // Small settle delay so the executor's terminal write lands, then read.
    await new Promise((r) => setTimeout(r, outcome === "cancelled" ? 150 : 900));
    const run = await getRun(runId);
    return NextResponse.json({ ok: true, outcome, run });
  } catch (err) {
    return NextResponse.json({ error: "run_cancel_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

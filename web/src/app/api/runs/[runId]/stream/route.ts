// GET /api/runs/[runId]/stream — SSE live tail of a run.
// Protocol: first a `state` event (full run snapshot for catch-up), then live
// engine events (step_*, ai_delta, run_progress, alarm, run_heartbeat), then
// exactly one `run_completed` terminal event before closing. Heartbeat
// comments every 15s keep proxies (Caddy) from buffering the connection.

import { NextResponse } from "next/server";
import { subscribeRun, type RunEvent } from "@/lib/templates/engine";
import { getRun } from "@/lib/templates/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_req: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const run = await getRun(runId);
  if (!run) return NextResponse.json({ error: "run_not_found" }, { status: 404 });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };

      // Headers that keep Caddy/proxies from buffering the stream.
      // (Set by the platform below via event-stream content type.)

      // 1) Catch-up snapshot.
      send("state", { run });

      // 2) Terminal runs end immediately after the snapshot.
      if (run.status !== "running" && run.status !== "queued") {
        send("run_completed", { runId, status: run.status, durationMs: 0, error: run.error ?? undefined });
        controller.close();
        return;
      }

      // 3) Live subscription.
      const unsubscribe = subscribeRun(runId, (e: RunEvent) => {
        send(e.type, e);
        if (e.type === "run_completed") {
          cleanup();
          controller.close();
        }
      });

      // 4) Comment-keepalive + stale-close (run vanished → 404-ish close).
      const keepalive = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: keepalive\n\n`));
        } catch {
          cleanup();
        }
      }, 15_000);

      const stale = setInterval(async () => {
        if (closed) return;
        try {
          const fresh = await getRun(runId);
          if (!fresh || (fresh.status !== "running" && fresh.status !== "queued")) {
            if (fresh) send("run_completed", { runId, status: fresh.status, durationMs: 0, error: fresh.error ?? undefined });
            cleanup();
            controller.close();
          }
        } catch {
          /* transient DB hiccup — next tick retries */
        }
      }, 30_000);

      function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        clearInterval(stale);
        unsubscribe();
      }

      // Abort on client disconnect.
      _req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no", // Caddy: do not buffer
    },
  });
}

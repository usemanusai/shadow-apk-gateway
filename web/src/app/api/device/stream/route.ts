// GET /api/device/stream — SSE live tail of the REAL phone.
// Protocol: one `snapshot` (catch-up state), then live `event` messages for
// every action performed on the device (user or agent), plus periodic `device`
// state syncs and comment keepalives so Caddy never buffers the connection.

import { getPhoneRuntime } from "@/lib/device/runtime";
import type { DeviceEventPayload } from "@/lib/device/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  const rt = getPhoneRuntime();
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

      // 1) Hydrate (best-effort) then catch-up snapshot.
      try {
        await rt.hydrate();
      } catch {
        /* snapshot still renders the honest offline state */
      }
      send("snapshot", { kind: "snapshot", snapshot: rt.snapshot() });

      // 2) Live events from the runtime (user + agent + system).
      const unsubscribe = rt.subscribe((ev: DeviceEventPayload) => {
        send("event", { kind: "event", event: ev });
      });

      // 3) Periodic device-state sync (battery, foreground app, uptime…).
      const deviceSync = setInterval(() => {
        try {
          send("device", { kind: "device", device: rt.snapshot().device });
        } catch {
          /* closed — cleanup handles it */
        }
      }, 5_000);
      deviceSync.unref?.();

      // 4) Comment keepalive.
      const keepalive = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: keepalive ${Date.now()}\n\n`));
        } catch {
          cleanup();
        }
      }, 15_000);
      keepalive.unref?.();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        clearInterval(deviceSync);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      req.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

// ─── BYOK AI gateway: SSE framing helper ───────────────────────────────────
// Minimal, dependency-free Server-Sent-Events writer used by the streaming
// routes. Supports named events (`event: …`) and bare data frames, plus a
// heartbeat comment to keep intermediaries from buffering/cutting the stream.

export class SseWriter {
  private encoder = new TextEncoder();
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private closed = false;

  /** True once the client connection has been aborted. */
  aborted = false;

  /** Upstream stream should be cancelled when the client disconnects. */
  onAbort: (() => void) | null = null;

  constructor(signal?: AbortSignal) {
    if (signal) {
      if (signal.aborted) this.aborted = true;
      else signal.addEventListener("abort", () => { this.aborted = true; this.onAbort?.(); }, { once: true });
    }
  }

  /** Attach the stream controller (created lazily with the response). */
  bind(controller: ReadableStreamDefaultController<Uint8Array>) {
    this.controller = controller;
  }

  /** Write one SSE frame. `event` optional; data must be JSON-serializable or a raw string. */
  write(event: string | null, data: unknown): void {
    if (this.closed || this.aborted) return;
    let frame = "";
    if (event) frame += `event: ${event}\n`;
    frame += `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
    try {
      this.controller.enqueue(this.encoder.encode(frame));
    } catch {
      // Client went away mid-write — stop emitting.
      this.closed = true;
    }
  }

  /** SSE comment line (keep-alive). */
  comment(text = "keep-alive"): void {
    if (this.closed || this.aborted) return;
    try {
      this.controller.enqueue(this.encoder.encode(`: ${text}\n\n`));
    } catch {
      this.closed = true;
    }
  }

  /** Terminal state — mark closed (flush semantics handled by the runtime). */
  close(): void {
    this.closed = true;
    try {
      this.controller.close();
    } catch {
      // Already closed by the runtime on client disconnect.
    }
  }
}

/** Response headers shared by all streaming surfaces. */
export function sseHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // Caddy/nginx: disable proxy buffering
    ...(extra ?? {}),
  };
}

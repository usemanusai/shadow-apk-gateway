// ─── AI Device Pilot chat: memory + streaming execution protocol ────────────
// Implements the pilot chat protocol against SQLite conversation memory:
//
//   POST  /api/agent/chat   { message, sessionId?, maxSteps? } → event stream
//     USER_MESSAGE received →
//       1. user text persisted (ChatMessage)
//       2. CHAT_HISTORY echo pushed so every tab renders it immediately
//       3. STATUS "AI is reading device layout…" → per-step STATUS/ACTION
//       4. assistant report persisted (with the full action trace in meta)
//       5. CHAT_HISTORY assistant push → STATUS "Ready"
//   GET   /api/agent/chat?sessionId=main&limit=200 → persisted transcript
//   DELETE /api/agent/chat?sessionId=main → clear the session
//
// Transport note: the sandbox exposes ONE port via the gateway; browser
// WebSockets must ride socket.io on the device-service. This route streams
// the same protocol as a same-origin server-sent event stream (fetch POST +
// ReadableStream), which survives the Caddy proxy without upgrade juggling
// and gives the sidebar identical CHAT_HISTORY/STATUS/ERROR semantics.

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { deviceBridge } from "@/lib/device/bridge";
import { executeZAiCommand, isPilotBusy, PilotBusyError, type PilotEvent, type PilotStep } from "@/lib/agent/zAiAgent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_SESSION = "main";
const HISTORY_LIMIT = 300;

interface ChatMessageDTO {
  id: number;
  role: "user" | "assistant";
  text: string;
  meta: Record<string, unknown>;
  timestamp: string;
}

function parseMeta(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ── GET: transcript from conversational memory ──────────────────────────────
export async function GET(req: NextRequest) {
  try {
    const sessionId = req.nextUrl.searchParams.get("sessionId") || DEFAULT_SESSION;
    const limitQ = Number.parseInt(req.nextUrl.searchParams.get("limit") ?? "", 10);
    const take = Number.isFinite(limitQ) ? Math.min(HISTORY_LIMIT, Math.max(1, limitQ)) : 100;
    const rows = await db.chatMessage.findMany({
      where: { sessionId },
      orderBy: { timestamp: "desc" },
      take,
    });
    const messages: ChatMessageDTO[] = rows
      .reverse()
      .map((r) => ({ id: r.id, role: r.role === "user" ? "user" : "assistant", text: r.text, meta: parseMeta(r.meta), timestamp: r.timestamp.toISOString() }));
    return Response.json({ ok: true, sessionId, messages, busy: isPilotBusy() });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : "history load failed" }, { status: 500 });
  }
}

// ── DELETE: clear a session ──────────────────────────────────────────────────
export async function DELETE(req: NextRequest) {
  try {
    const sessionId = req.nextUrl.searchParams.get("sessionId") || DEFAULT_SESSION;
    if (isPilotBusy()) {
      return Response.json({ ok: false, error: "pilot is running — stop it before clearing the transcript" }, { status: 409 });
    }
    const removed = await db.chatMessage.deleteMany({ where: { sessionId } });
    return Response.json({ ok: true, sessionId, removed: removed.count });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : "clear failed" }, { status: 500 });
  }
}

// ── POST: run one pilot turn, streaming the protocol events ─────────────────
export async function POST(req: NextRequest) {
  let body: { message?: unknown; sessionId?: unknown; maxSteps?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "invalid JSON body" }, { status: 400 });
  }

  const message = typeof body.message === "string" ? body.message.trim().slice(0, 2_000) : "";
  const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim().slice(0, 64) : DEFAULT_SESSION;
  const maxStepsRaw = Number(body.maxSteps);
  const maxSteps = Number.isFinite(maxStepsRaw) ? Math.min(12, Math.max(1, Math.round(maxStepsRaw))) : undefined;

  if (!message) {
    return Response.json({ ok: false, error: "message is required" }, { status: 400 });
  }
  if (isPilotBusy()) {
    return Response.json({ ok: false, error: new PilotBusyError().message }, { status: 409 });
  }

  // Pre-flight: the pilot needs the REAL device online — fail clean instead
  // of mid-stream when the phone is off.
  try {
    const health = await deviceBridge.health();
    if (!health.booted) {
      return Response.json({ ok: false, error: `device is ${health.state} — boot the phone before using the AI pilot` }, { status: 409 });
    }
  } catch {
    return Response.json({ ok: false, error: "device-service unreachable — is the Real Device service running?" }, { status: 502 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const push = (payload: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const onAbort = () => {
        closed = true;
      };
      req.signal.addEventListener("abort", onAbort, { once: true });

      const steps: PilotStep[] = [];
      try {
        // 1 — persist the user instruction (conversational memory).
        const userRow = await db.chatMessage.create({
          data: { role: "user", text: message, sessionId, meta: "{}" },
        });
        // 2 — echo it to the frontend immediately.
        push({
          type: "CHAT_HISTORY",
          message: { id: userRow.id, role: "user", text: message, meta: {}, timestamp: userRow.timestamp.toISOString() } satisfies ChatMessageDTO,
        });

        // 3 — run the pilot; forward STATUS/ACTION/ERROR semantics.
        const emit = (e: PilotEvent) => {
          if (e.type === "status") push({ type: "STATUS", status: e.status });
          else if (e.type === "step") {
            steps.push(e.step);
            push({ type: "ACTION", step: e.step });
          } else if (e.type === "error") push({ type: "ERROR", message: e.message });
        };

        const result = await executeZAiCommand(message, { maxSteps, signal: req.signal, emit, sessionLabel: "AI pilot" });

        // 4 — persist the assistant report with the structured trace.
        const meta = { steps: result.steps, summary: result.summary, model: "vision", stepCount: result.steps.length, ok: result.ok };
        const assistantRow = await db.chatMessage.create({
          data: { role: "assistant", text: result.message, sessionId, meta: JSON.stringify(meta) },
        });
        // 5 — final history push + terminal STATUS.
        push({
          type: "CHAT_HISTORY",
          message: { id: assistantRow.id, role: "assistant", text: result.message, meta, timestamp: assistantRow.timestamp.toISOString() } satisfies ChatMessageDTO,
        });
        push({ type: "DONE", ok: result.ok, summary: result.summary, stepCount: result.steps.length });
        push({ type: "STATUS", status: "Ready" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "pilot execution failed";
        push({ type: "ERROR", message: msg });
        try {
          const assistantRow = await db.chatMessage.create({
            data: { role: "assistant", text: `✗ ${msg}`, sessionId, meta: JSON.stringify({ ok: false, steps, stepCount: steps.length }) },
          });
          push({
            type: "CHAT_HISTORY",
            message: { id: assistantRow.id, role: "assistant", text: `✗ ${msg}`, meta: { ok: false }, timestamp: assistantRow.timestamp.toISOString() } satisfies ChatMessageDTO,
          });
        } catch {
          /* memory write failed — the stream error above still surfaced */
        }
        push({ type: "STATUS", status: "Ready" });
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          /* already closed by client disconnect */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

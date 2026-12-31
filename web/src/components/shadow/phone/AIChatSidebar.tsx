// ─── AI Co-pilot sidebar: natural-language control of the REAL phone ────────
// Sits NEXT to the live device stream (70/30 split). Every message is a real
// pilot turn: the backend captures the actual framebuffer, a vision model
// decides the next action in strict JSON, coordinates are calibrated to the
// physical screen and the action is injected over adb — while this terminal
// streams the protocol live:
//   CHAT_HISTORY  persisted user/assistant bubbles (echo + final)
//   STATUS        "AI is reading device layout…" → per-step progress → Ready
//   ACTION        each executed REAL adb action (coords, duration, evidence)
//   ERROR         actionable failure text
//   DONE          terminal state of the turn
// Transcript memory is the ChatMessage table (Prisma/SQLite) — history
// survives reloads and is reconciled from the server after every turn.

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, CircleStop, Crosshair, Loader2, Send, Sparkles, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

// ── Types ────────────────────────────────────────────────────────────────────

interface PilotStepDTO {
  index: number;
  action: "tap" | "type" | "swipe" | "key" | "wait" | "done";
  reason: string;
  coords?: { x: number; y: number } | { x1: number; y1: number; x2: number; y2: number };
  key?: string;
  text?: string;
  ms?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
  screenshot?: string;
}

interface ChatMessageDTO {
  id: number | string;
  role: "user" | "assistant";
  text: string;
  meta: { steps?: PilotStepDTO[]; summary?: string; ok?: boolean; stepCount?: number };
  timestamp: string;
}

/** One canvas-click calibration probe (wired from the phone screen debug hook). */
export interface CanvasDebugEntry {
  id: string;
  canvasX: number;
  canvasY: number;
  deviceX: number;
  deviceY: number;
  deviceW: number;
  deviceH: number;
  at: number;
}

type StreamEvent =
  | { type: "CHAT_HISTORY"; message: ChatMessageDTO }
  | { type: "STATUS"; status: string }
  | { type: "ACTION"; step: PilotStepDTO }
  | { type: "ERROR"; message: string }
  | { type: "DONE"; ok: boolean; summary: string; stepCount: number };

const SUGGESTIONS = ["open the settings app", "open termux", "press home"];

const ACTION_COLOR: Record<string, string> = {
  tap: "text-emerald-300 border-emerald-500/30",
  type: "text-sky-300 border-sky-500/30",
  swipe: "text-amber-300 border-amber-500/30",
  key: "text-violet-300 border-violet-500/30",
  wait: "text-cyan-300 border-cyan-500/30",
  done: "text-zinc-300 border-zinc-600",
};

function fmtCoords(step: PilotStepDTO): string {
  if (step.action === "wait") return `${step.ms ?? "—"}ms render-settle`;
  if (!step.coords) return step.key ?? (step.text ? `"${step.text.slice(0, 24)}"` : "");
  if ("x1" in step.coords) return `(${step.coords.x1},${step.coords.y1})→(${step.coords.x2},${step.coords.y2})`;
  return `(${step.coords.x}, ${step.coords.y})`;
}

function fmtTime(ts: string): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

// ── SSE frame parser (tolerates chunk splits mid-frame) ──────────────────────
function consumeSSE(chunk: string, buffer: { rest: string }, onEvent: (e: StreamEvent) => void): void {
  buffer.rest += chunk;
  let idx: number;
  while ((idx = buffer.rest.indexOf("\n\n")) >= 0) {
    const frame = buffer.rest.slice(0, idx).trim();
    buffer.rest = buffer.rest.slice(idx + 2);
    if (!frame.startsWith("data:")) continue;
    try {
      onEvent(JSON.parse(frame.slice(5).trim()) as StreamEvent);
    } catch {
      /* ignore malformed keepalive frames */
    }
  }
}

// ── Component ────────────────────────────────────────────────────────────────

export function AIChatSidebar({
  online,
  deviceLabel,
  debugLog,
  onClearDebug,
}: {
  online: boolean;
  deviceLabel?: string;
  debugLog: CanvasDebugEntry[];
  onClearDebug?: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("Ready");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveSteps, setLiveSteps] = useState<PilotStepDTO[]>([]);
  const feedRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  /** Load the persisted transcript (also reconciles after turns/aborts). */
  const reconcile = useCallback(async () => {
    try {
      const res = await fetch("/api/agent/chat?limit=200", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { messages?: ChatMessageDTO[]; busy?: boolean };
      if (Array.isArray(body.messages)) setMessages(body.messages);
    } catch {
      /* keep current view; network will retry on next turn */
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await reconcile();
      if (!cancelled) setHistoryLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [reconcile]);

  // Smooth auto-scroll to the newest bubble (spec: chatEndRef effect).
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, liveSteps.length, status, debugLog.length]);

  /** One pilot turn — stream the protocol live. */
  const run = useCallback(
    async (instruction: string) => {
      const text = instruction.trim();
      if (!text || running) return;
      setRunning(true);
      setError(null);
      setLiveSteps([]);
      setStatus("sending to pilot…");
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const buffer = { rest: "" };
      try {
        const res = await fetch("/api/agent/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: text }),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `pilot rejected the request (HTTP ${res.status})`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          consumeSSE(decoder.decode(value, { stream: true }), buffer, (e) => {
            if (e.type === "CHAT_HISTORY") {
              setMessages((prev) => (prev.some((m) => m.id === e.message.id) ? prev : [...prev, e.message]));
            } else if (e.type === "STATUS") {
              setStatus(e.status);
            } else if (e.type === "ACTION") {
              setLiveSteps((prev) => [...prev, e.step]);
            } else if (e.type === "ERROR") {
              setError(e.message);
            } else if (e.type === "DONE") {
              setStatus(e.ok ? "Ready" : "finished with issues");
            }
          });
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") {
          setStatus("stopped by operator");
        } else {
          setError(err instanceof Error ? err.message : "pilot turn failed");
          setStatus("Ready");
        }
      } finally {
        abortRef.current = null;
        setRunning(false);
        setLiveSteps([]);
        await reconcile(); // DB is the source of truth (incl. partial turns)
        setStatus("Ready");
      }
    },
    [running, reconcile],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const clear = useCallback(async () => {
    if (running) return;
    try {
      await fetch("/api/agent/chat?sessionId=main", { method: "DELETE" });
      setMessages([]);
      setError(null);
    } catch {
      /* surfaced on next reconcile */
    }
  }, [running]);

  const submit = () => void run(input);
  const suggestionsVisible = historyLoaded && messages.length === 0 && !running;

  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60" aria-label="AI device pilot chat">
      {/* Terminal header */}
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2">
        <Sparkles className="h-3.5 w-3.5 text-violet-400" />
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-300">AI Co-pilot</span>
        <Badge variant="outline" className={cn("text-[9px]", online ? "border-violet-500/40 text-violet-300" : "border-zinc-700 text-zinc-500")}>
          {online ? `vision pilot · ${deviceLabel ?? "real device"}` : "device offline"}
        </Badge>
        <span className="ml-auto flex min-w-0 items-center gap-1.5 text-[10px]" aria-live="polite">
          {running ? (
            <>
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-violet-400" />
              <span className="truncate text-violet-200">{status}</span>
            </>
          ) : (
            <span className={cn("truncate", status === "Ready" ? "text-zinc-500" : "text-amber-300")}>{status}</span>
          )}
        </span>
      </div>

      {/* Message feed */}
      <div ref={feedRef} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-3 [scrollbar-color:theme(colors.zinc.700)_transparent] [scrollbar-width:thin]">
        {messages.length === 0 && historyLoaded && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <Camera className="h-5 w-5 text-zinc-700" />
            <p className="max-w-[240px] text-[11px] leading-relaxed text-zinc-500">
              Tell the pilot what the phone should do. It screenshots the real screen, decides with a vision model and injects real taps — watch it happen on the left.
            </p>
          </div>
        )}

        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="flex justify-end">
              <div className="max-w-[85%] space-y-0.5">
                <div className="rounded-2xl rounded-br-md bg-emerald-950/70 px-3 py-2 text-[11px] leading-relaxed text-emerald-100 ring-1 ring-emerald-500/20">{m.text}</div>
                <p className="pr-1 text-right text-[8px] text-zinc-600">{fmtTime(m.timestamp)}</p>
              </div>
            </div>
          ) : (
            <div key={m.id} className="space-y-1.5">
              <div
                className={cn(
                  "max-w-[92%] whitespace-pre-wrap rounded-2xl rounded-bl-md px-3 py-2 font-mono text-[10.5px] leading-relaxed ring-1",
                  m.meta?.ok === false ? "bg-red-950/40 text-red-200 ring-red-500/20" : "bg-zinc-950/80 text-zinc-200 ring-white/5",
                )}
              >
                {m.text}
              </div>
              {/* Executed action trace (from persisted meta) */}
              {Array.isArray(m.meta?.steps) && m.meta.steps.length > 0 && (
                <div className="space-y-1.5 pl-1">
                  {m.meta.steps.map((s, i) => (
                    <div key={`${m.id}-s${i}`} className={cn("rounded-lg border bg-zinc-950/60 px-2 py-1.5", ACTION_COLOR[s.action] ?? "border-zinc-700 text-zinc-300")}>
                      <div className="flex items-center gap-1.5 text-[10px]">
                        <span className="font-mono font-semibold">#{s.index ?? i + 1}</span>
                        <span className="font-semibold uppercase tracking-wide">{s.action}</span>
                        <span className="truncate font-mono text-[9px] text-zinc-500">{fmtCoords(s)}</span>
                        <span className={cn("ml-auto shrink-0 font-mono text-[9px]", s.ok ? "text-emerald-400" : "text-red-400")}>
                          {s.ok ? "✓" : "✗"} {(s.durationMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                      {s.reason && <p className="truncate text-[9px] text-zinc-500">{s.reason}</p>}
                      {s.screenshot && (
                        <div className="mt-1 flex items-center gap-1.5">
                          <img src={s.screenshot} alt={`Screen when the pilot ran step ${s.index ?? i + 1} (${s.action})`} className="h-16 w-auto rounded border border-zinc-800 object-cover" loading="lazy" />
                          <span className="flex items-center gap-1 text-[8px] text-zinc-600">
                            <Crosshair className="h-2.5 w-2.5" /> screen at decision time
                          </span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <p className="pl-1 text-[8px] text-zinc-600">{fmtTime(m.timestamp)}</p>
            </div>
          ),
        )}

        {/* Live running steps (streamed before the final report lands) */}
        {running && (
          <div className="space-y-1.5">
            {liveSteps.map((s, i) => (
              <div key={`live-${i}`} className={cn("rounded-lg border bg-zinc-950/80 px-2 py-1.5 text-[10px]", ACTION_COLOR[s.action] ?? "border-zinc-700 text-zinc-300")}>
                <span className="mr-1.5 font-mono font-semibold">#{s.index ?? i + 1}</span>
                <span className="font-semibold uppercase">{s.action}</span>
                <span className="ml-1.5 truncate font-mono text-[9px] text-zinc-500">{fmtCoords(s)}</span>
                <Loader2 className="ml-1.5 inline h-2.5 w-2.5 animate-spin text-zinc-500" />
                {s.reason && <p className="truncate text-[9px] text-zinc-500">{s.reason}</p>}
              </div>
            ))}
            {!error && <p className="pl-1 font-mono text-[9px] text-violet-300/80">▸ {status}</p>}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-500/30 bg-red-950/40 px-2.5 py-1.5 text-[10px] leading-relaxed text-red-200">{error}</div>
        )}

        {/* Canvas-click calibration debug chips (UI debugging hook) */}
        {debugLog.length > 0 && (
          <div className="space-y-1 rounded-lg border border-dashed border-zinc-700/70 bg-zinc-950/40 p-1.5">
            <div className="flex items-center gap-1 text-[8px] uppercase tracking-wider text-zinc-600">
              <Crosshair className="h-2.5 w-2.5" /> canvas→device calibration log
              {onClearDebug && (
                <button className="ml-auto text-zinc-600 hover:text-zinc-300" onClick={onClearDebug}>
                  clear
                </button>
              )}
            </div>
            {debugLog.slice(-4).map((d) => (
              <p key={d.id} className="font-mono text-[8.5px] text-zinc-500">
                click [{d.canvasX.toFixed(0)}, {d.canvasY.toFixed(0)}] → device [{d.deviceX}, {d.deviceY}] on {d.deviceW}×{d.deviceH}
              </p>
            ))}
          </div>
        )}

        {suggestionsVisible && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {SUGGESTIONS.map((s) => (
              <button key={s} className="rounded-full border border-zinc-700 px-2.5 py-1 text-[10px] text-zinc-400 transition hover:border-violet-500/40 hover:text-violet-200" onClick={() => setInput(s)}>
                {s}
              </button>
            ))}
          </div>
        )}
        <div ref={chatEndRef} />
      </div>

      {/* Input row */}
      <div className="border-t border-zinc-800 p-2.5">
        <div className="flex gap-1.5">
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={online ? "e.g. open settings and turn Wi-Fi off…" : "boot the phone to arm the pilot…"}
            className="h-9 border-zinc-700 bg-zinc-950 text-[11px]"
            disabled={!online && !running}
            aria-label="Instruction for the AI device pilot"
          />
          {running ? (
            <Button size="sm" variant="outline" className="h-9 shrink-0 border-red-500/40 px-3 text-[11px] text-red-300 hover:bg-red-950/40" onClick={stop}>
              <CircleStop className="mr-1 h-3.5 w-3.5" /> stop
            </Button>
          ) : (
            <Button size="sm" className="h-9 shrink-0 bg-violet-600 px-3 text-[11px] hover:bg-violet-500" disabled={!online || !input.trim()} onClick={submit}>
              <Send className="mr-1 h-3.5 w-3.5" /> Run
            </Button>
          )}
          <Button size="sm" variant="outline" className="h-9 shrink-0 border-zinc-700 px-2.5 text-zinc-400 hover:text-zinc-200" disabled={running || messages.length === 0} onClick={() => void clear()} aria-label="Clear transcript">
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
        <p className="mt-1.5 text-[8.5px] leading-relaxed text-zinc-600">
          the pilot acts on the REAL device — adb injection, calibrated to the live screen resolution; transcript persists in SQLite
        </p>
      </div>
    </div>
  );
}

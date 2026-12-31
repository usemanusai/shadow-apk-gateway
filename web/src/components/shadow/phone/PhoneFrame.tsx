// ─── Phone frame: renderer of the REAL Android screen ───────────────────────
// The bezel wraps the actual device framebuffer: JPEG frames captured from
// the running emulator (via the device-service) are drawn as the screen, and
// the touch layer converts pointer gestures into REAL input injection (tap /
// swipe on the device). Hardware keys fire real KEYCODEs. Boot states mirror
// the real device lifecycle (absent → kernel → adbd → booting → online).
// Overlays (ripples, agent banner, toasts, screenshot flash) visualize the
// honest event stream — nothing here is a fake screen.

"use client";

import { useRef, useState } from "react";
import { Battery, Bell, ChevronLeft, Circle, Loader2, MonitorPlay, Power, Smartphone, Square, Wifi } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Ripple, Toast } from "./useDeviceStream";
import type { DeviceState } from "@/lib/device/types";

type Act = (body: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>;

const STAGE_COPY: Record<string, { title: string; hint: string }> = {
  absent: { title: "Device not running", hint: "Press power — cold boot takes several minutes (software emulation)" },
  kernel: { title: "Kernel booting…", hint: "qemu started, waiting for the guest to register on adb" },
  adbd: { title: "adbd up", hint: "Android daemon reachable — system services starting" },
  booting: { title: "Android booting…", hint: "Zygote + launcher coming up (real boot — no KVM in this sandbox, TCG only)" },
  crashed: { title: "Device crashed", hint: "The supervisor restarts it automatically" },
};

function SignalBars() {
  return (
    <span className="flex items-end gap-[1.5px]" aria-hidden>
      <span className="h-1 w-[2.5px] rounded-sm bg-zinc-400" />
      <span className="h-1.5 w-[2.5px] rounded-sm bg-zinc-400" />
      <span className="h-2 w-[2.5px] rounded-sm bg-zinc-400" />
      <span className="h-2.5 w-[2.5px] rounded-sm bg-zinc-600" />
    </span>
  );
}

export function PhoneFrame({
  device,
  frame,
  liveActive,
  liveFps,
  liveMode,
  canvasRef,
  ripples,
  toasts,
  flash,
  lastAgent,
  act,
  onPointerDebug,
}: {
  device: DeviceState | null;
  frame: { src: string; seq: number; ts: number; w: number; fmt: string } | null;
  liveActive: boolean;
  liveFps: number;
  liveMode: string;
  canvasRef: (el: HTMLCanvasElement | null) => void;
  ripples: Ripple[];
  toasts: Toast[];
  flash: boolean;
  lastAgent: { label: string; at: number } | null;
  act: Act;
  /** UI debugging hook (spec): reports every real pointer press on the
   *  emulator canvas as exact offsets so the canvas→device calibration
   *  matrix can be validated in the console. */
  onPointerDebug?: (info: { canvasX: number; canvasY: number; rectW: number; rectH: number }) => void;
}) {
  const touchState = useRef<{ x: number; y: number; t: number; active: boolean } | null>(null);
  const [localEcho, setLocalEcho] = useState<{ id: string; x: number; y: number } | null>(null);
  const online = device?.state === "online";
  const agentLive = lastAgent && Date.now() - lastAgent.at < 4_000;
  const stage = STAGE_COPY[device?.state ?? "absent"] ?? STAGE_COPY.absent;

  /** Map a pointer event onto the actual object-contain video content rect. */
  const mapPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const deviceAspect = (device?.screenW || 720) / (device?.screenH || 1280);
    const rectAspect = rect.width / rect.height;
    let contentW = rect.width;
    let contentH = rect.height;
    let offsetX = 0;
    let offsetY = 0;
    if (rectAspect > deviceAspect) {
      contentW = rect.height * deviceAspect;
      offsetX = (rect.width - contentW) / 2;
    } else {
      contentH = rect.width / deviceAspect;
      offsetY = (rect.height - contentH) / 2;
    }
    const x = Math.min(100, Math.max(0, ((e.clientX - rect.left - offsetX) / contentW) * 100));
    const y = Math.min(100, Math.max(0, ((e.clientY - rect.top - offsetY) / contentH) * 100));
    return { x, y, rect, offsetX, offsetY, contentW, contentH };
  };

  /** Pointer gesture → real tap or real swipe on the device. */
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const { x, y, rect, offsetX, offsetY, contentW, contentH } = mapPointer(e);
    if (onPointerDebug) {
      // Exact offsets in the object-contain content space (spec debug contract).
      onPointerDebug({
        canvasX: e.clientX - rect.left - offsetX,
        canvasY: e.clientY - rect.top - offsetY,
        rectW: contentW,
        rectH: contentH,
      });
    }
    if (!online) return;
    touchState.current = { x, y, t: Date.now(), active: true };
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = touchState.current;
    touchState.current = null;
    if (!st?.active || !online) return;
    const { x: x2, y: y2 } = mapPointer(e);
    const dist = Math.hypot(x2 - st.x, y2 - st.y);
    const dt = Date.now() - st.t;
    if (dist < 2.2 && dt < 650) {
      setLocalEcho({ id: `le-${Date.now()}`, x: x2, y: y2 });
      setTimeout(() => setLocalEcho(null), 500);
      void act({ type: "tap", x: st.x, y: st.y });
    } else {
      void act({ type: "swipe", x1: st.x, y1: st.y, x2, y2, durMs: Math.max(120, Math.min(900, dt)) });
    }
  };

  return (
    <div className="relative mx-auto w-[300px] shrink-0">
      {/* Device bezel */}
      <div className="rounded-[2.6rem] border border-zinc-700/80 bg-zinc-950 p-[10px] shadow-[0_25px_70px_-20px_rgba(0,0,0,0.9)] ring-1 ring-white/5">
        <div className="relative h-[600px] overflow-hidden rounded-[2.1rem] bg-black">
          {/* Notch */}
          <div className="absolute left-1/2 top-1.5 z-40 h-5 w-24 -translate-x-1/2 rounded-full bg-black ring-1 ring-white/5" />

          {/* Boot / offline states (real lifecycle) */}
          {!online && (
            <div className="flex h-full flex-col items-center justify-center gap-3 bg-black px-6 text-center">
              {device?.state === "absent" ? (
                <>
                  <Smartphone className="h-6 w-6 text-zinc-700" />
                  <span className="text-[11px] font-semibold tracking-[0.3em] text-zinc-500">{stage.title.toUpperCase()}</span>
                  <span className="text-[9px] leading-relaxed text-zinc-600">{stage.hint}</span>
                  <button
                    onClick={() => void act({ type: "boot" })}
                    className="mt-2 flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-950/60 px-3.5 py-1.5 text-[10px] font-semibold text-emerald-300 transition hover:bg-emerald-900/60 active:scale-95"
                  >
                    <Power className="h-3 w-3" /> Power on device
                  </button>
                </>
              ) : (
                <>
                  <Loader2 className="h-5 w-5 animate-spin text-emerald-500" />
                  <span className="text-[11px] font-semibold tracking-[0.3em] text-emerald-500">{stage.title.toUpperCase()}</span>
                  <span className="text-[9px] leading-relaxed text-zinc-600">{stage.hint}</span>
                  <div className="mt-1 flex gap-1.5">
                    {[0, 1, 2].map((i) => (
                      <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-emerald-500/70" style={{ animationDelay: `${i * 140}ms` }} />
                    ))}
                  </div>
                  {device?.serial && <span className="mt-1 font-mono text-[8px] text-zinc-700">{device.serial} · android {device.androidVersion || "?"}</span>}
                </>
              )}
            </div>
          )}

          {online && (
            <div className="flex h-full flex-col">
              {/* Status strip (real facts) */}
              <div className="relative z-30 flex h-6 items-center gap-1 px-3 text-[9px] text-zinc-400">
                <span className="font-medium">{device ? new Date(device.bootedAt ?? Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--:--"}</span>
                <span className="truncate rounded-full bg-zinc-800/80 px-1.5 py-[1px] font-mono text-[8px] text-zinc-400">{device?.foregroundApp ?? "home"}</span>
                {agentLive && (
                  <span className="ml-0.5 flex items-center gap-0.5 rounded-full bg-violet-500/20 px-1.5 py-[1px] text-[8px] font-semibold text-violet-300">
                    <span className="h-1 w-1 animate-pulse rounded-full bg-violet-400" /> AGENT
                  </span>
                )}
                <span className="ml-auto flex items-center gap-1">
                  <span className="tabular-nums">{device?.battery ?? 100}%</span>
                  <Battery className="h-3 w-3" />
                  <Wifi className="h-3 w-3" />
                  <SignalBars />
                </span>
              </div>

              {/* REAL screen: live frames + touch layer */}
              <div
                className="relative z-10 min-h-0 flex-1 touch-none select-none bg-black"
                onPointerDown={onPointerDown}
                onPointerUp={onPointerUp}
                role="application"
                aria-label="Real Android screen — tap or swipe to control the device"
              >
                {/* Real screen layers: the WebCodecs <canvas> is ALWAYS mounted so
                    the auto-live decoder can attach before the first frame lands;
                    the MJPEG baseline stays visible until the canvas takes over. */}
                <canvas
                  ref={canvasRef}
                  className={cn("absolute inset-0 h-full w-full object-contain", liveActive ? "z-20 opacity-100" : "pointer-events-none z-0 opacity-0")}
                />
                {liveActive ? null : frame ? (
                  <img src={frame.src} alt="Live Android screen" className="relative z-10 h-full w-full object-contain" draggable={false} />
                ) : (
                  <div className="relative z-10 flex h-full flex-col items-center justify-center gap-2 text-zinc-600">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span className="text-[9px]">waiting for the first real frame…</span>
                  </div>
                )}

                {/* LIVE badge (real stream facts) */}
                {liveActive && (
                  <span className="absolute left-2 top-2 z-30 flex items-center gap-1 rounded-full border border-red-500/50 bg-red-950/80 px-1.5 py-[1px] text-[8px] font-bold text-red-300 backdrop-blur-sm">
                    <MonitorPlay className="h-2.5 w-2.5" /> LIVE H.264{liveFps ? ` · ${liveFps}fps` : ""}
                  </span>
                )}

                {/* Frame staleness hint */}
                {!liveActive && frame && Date.now() - frame.ts > 6_000 && (
                  <span className="absolute right-2 top-2 z-30 rounded-full border border-amber-500/40 bg-amber-950/80 px-1.5 py-[1px] text-[8px] text-amber-300 backdrop-blur-sm">slow capture…{liveMode ? ` · ${liveMode}` : ""}</span>
                )}
              </div>

              {/* Real nav bar (KEYCODE back/home/recents) */}
              <div className="relative z-30 flex h-9 items-center justify-around border-t border-white/5 bg-black/40 backdrop-blur-sm">
                <button onClick={() => void act({ type: "key", key: "back" })} className="rotate-45 text-zinc-500 transition hover:text-zinc-200 active:scale-90" aria-label="Back">
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button onClick={() => void act({ type: "key", key: "home" })} className="text-zinc-500 transition hover:text-zinc-200 active:scale-90" aria-label="Home">
                  <Circle className="h-4 w-4" />
                </button>
                <button onClick={() => void act({ type: "key", key: "recents" })} className="text-zinc-500 transition hover:text-zinc-200 active:scale-90" aria-label="Recents">
                  <Square className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Notification toasts (heads-up) */}
          <div className="pointer-events-none absolute left-2 right-2 top-8 z-40 space-y-1.5">
            {toasts.map((t) => (
              <div
                key={t.id}
                className={cn(
                  "flex items-start gap-2 rounded-xl border px-2.5 py-1.5 shadow-lg backdrop-blur-md",
                  t.severity === "high" ? "border-amber-500/40 bg-amber-950/80" : t.severity === "success" ? "border-emerald-500/40 bg-emerald-950/80" : "border-white/10 bg-zinc-900/85",
                )}
              >
                <Bell className={cn("mt-0.5 h-3 w-3 shrink-0", t.severity === "high" ? "text-amber-400" : t.severity === "success" ? "text-emerald-400" : "text-zinc-400")} />
                <span className="min-w-0">
                  <span className="block truncate text-[10px] font-semibold text-zinc-100">{t.title}</span>
                  {t.body && <span className="block truncate text-[9px] text-zinc-400">{t.body}</span>}
                </span>
              </div>
            ))}
          </div>

          {/* Agent banner */}
          {online && agentLive && (
            <div className="pointer-events-none absolute left-3 right-3 top-8 z-30 mx-auto w-fit max-w-full rounded-full border border-violet-500/30 bg-violet-950/70 px-3 py-0.5 backdrop-blur-md" style={{ top: toasts.length ? undefined : 32 }}>
              <span className="block truncate text-center text-[9px] text-violet-200">{lastAgent?.label}</span>
            </div>
          )}

          {/* Tap ripples (real event coordinates, % of screen) */}
          <div className="pointer-events-none absolute inset-0 z-50 overflow-hidden">
            {ripples.map((r) => (
              <span key={r.id} className="absolute" style={{ left: `${r.x}%`, top: `${r.y}%` }}>
                <span
                  className={cn(
                    "absolute -translate-x-1/2 -translate-y-1/2 animate-[phonetap_1.05s_ease-out_forwards] rounded-full border-2",
                    r.agent ? (r.probe ? "border-sky-400/80 bg-sky-400/10" : "border-violet-400/90 bg-violet-400/15") : "border-emerald-400/80 bg-emerald-400/10",
                  )}
                  style={{ height: 40, width: 40 }}
                />
                {r.label && (
                  <span
                    className={cn(
                      "absolute -translate-x-1/2 translate-y-3 whitespace-nowrap rounded-full border px-1.5 py-[1px] text-[8px] backdrop-blur-sm",
                      r.agent ? "border-violet-500/40 bg-violet-950/80 text-violet-200" : "border-emerald-500/40 bg-emerald-950/80 text-emerald-200",
                    )}
                  >
                    {r.label.length > 42 ? `${r.label.slice(0, 42)}…` : r.label}
                  </span>
                )}
              </span>
            ))}
            {localEcho && (
              <span className="absolute" style={{ left: `${localEcho.x}%`, top: `${localEcho.y}%` }}>
                <span className="absolute h-8 w-8 -translate-x-1/2 -translate-y-1/2 animate-[phonetap_0.5s_ease-out_forwards] rounded-full border-2 border-white/70 bg-white/10" />
              </span>
            )}
          </div>

          {/* Screenshot flash */}
          {flash && <div className="pointer-events-none absolute inset-0 z-50 animate-[snapshot_0.42s_ease-out_forwards] bg-white" />}
        </div>
      </div>
      {/* Side buttons (visual affordances — real keys live in the side panel) */}
      <div className="absolute -left-[3px] top-24 h-10 w-[3px] rounded-l bg-zinc-700" title="Volume up" />
      <div className="absolute -left-[3px] top-36 h-10 w-[3px] rounded-l bg-zinc-700" title="Volume down" />
      <div className="absolute -right-[3px] top-28 h-14 w-[3px] rounded-r bg-zinc-700" title="Power" />
    </div>
  );
}

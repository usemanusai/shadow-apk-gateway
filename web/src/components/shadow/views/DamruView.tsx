"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { timeAgo } from "@/components/shadow/bits";
import type { ActionDTO, AppDTO, DamruLogLine, DamruSessionDTO, DamruSnapshotDTO, DamruWorkerDTO, DeviceProfileDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import {
  Activity, ChevronRight, Cpu, Crosshair, Fingerprint, Globe, Loader2, Play, PlayCircle, Power,
  Radar, ShieldCheck, Smartphone, Square, Terminal, Timer, Zap,
} from "lucide-react";

// ─── status styling ─────────────────────────────────────────────────────────
const WORKER_STATUS: Record<string, { label: string; cls: string; dot: string }> = {
  stopped: { label: "STOPPED", cls: "border-zinc-700 text-zinc-400 bg-zinc-800/40", dot: "bg-zinc-500" },
  booting: { label: "BOOTING", cls: "border-amber-500/40 text-amber-300 bg-amber-500/10", dot: "bg-amber-400 animate-pulse" },
  idle: { label: "IDLE", cls: "border-emerald-500/40 text-emerald-300 bg-emerald-500/10", dot: "bg-emerald-400" },
  busy: { label: "BUSY", cls: "border-cyan-500/40 text-cyan-300 bg-cyan-500/10", dot: "bg-cyan-400 animate-pulse" },
  error: { label: "ERROR", cls: "border-red-500/40 text-red-300 bg-red-500/10", dot: "bg-red-400" },
};

const SESSION_STATUS: Record<string, string> = {
  running: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300",
  success: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  failed: "border-red-500/40 bg-red-500/10 text-red-300",
  blocked: "border-amber-500/40 bg-amber-500/10 text-amber-300",
};

const LAYER_COLORS: Record<string, string> = {
  docker: "text-sky-400", kernel: "text-sky-400", android: "text-sky-300", adb: "text-teal-300",
  L1_props: "text-violet-300", L2_gpu: "text-fuchsia-300", L3_mem: "text-purple-300",
  L6_chrome: "text-amber-300", L7_net: "text-orange-300", L8_display: "text-pink-300",
  cdp: "text-cyan-300", preflight: "text-emerald-300", ready: "text-emerald-400",
  session: "text-emerald-300", network: "text-teal-300", navigation: "text-blue-300",
  http: "text-emerald-300", harextract: "text-lime-300", screenshot: "text-zinc-400",
  benchmark: "text-cyan-300", done: "text-emerald-400", live: "text-cyan-300",
  lifecycle: "text-zinc-400", crash: "text-red-400",
};

function maskProxy(p: string | null): string {
  if (!p) return "direct";
  return p.replace(/\/\/[^@]*@/, "//***@");
}

/** Normalize every incoming payload (socket snapshot vs REST sync) into the
 *  canonical shape — the socket snapshot carries a flat session list while the
 *  REST sync separates running from persisted history. */
function normalizeSnapshot(raw: Partial<DamruSnapshotDTO> & { sessions?: DamruSessionDTO[] }): DamruSnapshotDTO {
  const all = raw.sessions ?? [];
  const running = raw.running ?? all.filter((s) => s.status === "running");
  const finished = raw.running ? all.filter((s) => s.status !== "running") : all;
  return {
    mode: raw.mode ?? "offline",
    connected: raw.connected ?? true,
    workers: raw.workers ?? [],
    running,
    sessions: finished.filter((s) => !running.some((r) => r.id === s.id)),
  };
}

// ─── main view ──────────────────────────────────────────────────────────────
export function DamruView({ onOpenAction, pendingActionId, onPendingConsumed }: { onOpenAction: (id: string) => void; pendingActionId?: string | null; onPendingConsumed?: () => void }) {
  const [snap, setSnap] = useState<DamruSnapshotDTO | null>(null);
  const [socketLive, setSocketLive] = useState(false);
  const [viewers, setViewers] = useState(0);
  const [profiles, setProfiles] = useState<DeviceProfileDTO[]>([]);
  const [workerLogs, setWorkerLogs] = useState<Record<string, DamruLogLine[]>>({});
  const [launchOpen, setLaunchOpen] = useState(false);
  const [launchKind, setLaunchKind] = useState<"replay" | "benchmark" | "browse">("replay");
  const [launchActionId, setLaunchActionId] = useState<string | null>(pendingActionId ?? null);
  const consoleRef = useRef<HTMLDivElement>(null);

  // socket.io live stream (Caddy: io("/?XTransformPort=17310"), path "/")
  // history + persistence sync: when a session finishes we re-read the REST
  // endpoint so the finished session lands in SQLite (trace + evidence +
  // confidence loop), plus a slow keepalive while the lab is open.
  const refreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    const socket = io(process.env.NEXT_PUBLIC_DAMRU_SOCKET_URL ?? "/?XTransformPort=17310", { path: "/", transports: ["websocket", "polling"], reconnectionDelay: 2000 });
    socket.on("connect", () => setSocketLive(true));
    socket.on("disconnect", () => setSocketLive(false));
    socket.on("damru:snapshot", (s: Partial<DamruSnapshotDTO> & { sessions?: DamruSessionDTO[] }) => setSnap(normalizeSnapshot(s)));
    socket.on("damru:worker:log", (d: { serial: string; line: DamruLogLine }) => {
      setWorkerLogs((prev) => {
        const arr = [...(prev[d.serial] ?? []), d.line];
        return { ...prev, [d.serial]: arr.slice(-40) };
      });
    });
    socket.on("presence:count", (n: number) => setViewers(n));
    const onFinished = () => setTimeout(() => refreshRef.current(), 1200);
    socket.on("damru:session:finished", onFinished);
    const iv = setInterval(() => refreshRef.current(), 15_000);
    return () => {
      socket.close();
      clearInterval(iv);
    };
  }, []);

  const refresh = useCallback(() => {
    fetch("/api/damru/sessions")
      .then((r) => r.json())
      .then((d: Partial<DamruSnapshotDTO> & { sessions?: DamruSessionDTO[] }) => setSnap((prev) => (prev ? { ...prev, sessions: normalizeSnapshot(d).sessions, mode: d.mode ?? prev.mode, connected: d.connected ?? prev.connected } : normalizeSnapshot(d))))
      .catch(() => {});
  }, []);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  useEffect(() => {
    refresh();
    fetch("/api/damru/profiles")
      .then((r) => r.json())
      .then(setProfiles)
      .catch(() => {});
  }, [refresh]);

  // auto-open the launch dialog when arriving from an action drawer
  // (mount-only: pendingActionId is consumed by the shell right after)
  useEffect(() => {
    const t = setTimeout(() => {
      if (pendingActionId) {
        setLaunchKind("replay");
        setLaunchOpen(true);
        onPendingConsumed?.();
      }
    }, 0);
    return () => clearTimeout(t);
  }, []);

  const runningMap = useMemo(() => {
    const m = new Map<string, DamruSessionDTO>();
    for (const s of snap?.running ?? []) m.set(s.id, s);
    return m;
  }, [snap]);

  const visibleSessions = useMemo(() => {
    if (!snap) return [];
    const running = snap.running ?? [];
    const hist = (snap.sessions ?? []).filter((s) => !runningMap.has(s.id));
    return [...running, ...hist].slice(0, 40);
  }, [snap, runningMap]);

  const stats = useMemo(() => {
    const workers = snap?.workers ?? [];
    const hist = snap?.sessions ?? [];
    const replays = hist.filter((s) => s.kind === "replay");
    const avgDur = replays.length ? Math.round(replays.reduce((n, s) => n + (s.durationMs ?? 0), 0) / replays.length) : null;
    return {
      idle: workers.filter((w) => w.status === "idle").length,
      busy: workers.filter((w) => w.status === "busy").length,
      booting: workers.filter((w) => w.status === "booting").length,
      benchmarks: hist.filter((s) => s.kind === "benchmark").length,
      replays: replays.length,
      avgDur,
    };
  }, [snap]);

  const activeLogs = useMemo(() => {
    const running = snap?.running ?? [];
    const focus = running[running.length - 1];
    return focus ? focus.logs ?? [] : [];
  }, [snap]);

  useEffect(() => {
    if (consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [activeLogs.length]);

  async function workerAction(serial: string, action: "start" | "stop") {
    try {
      const res = await fetch("/api/damru/workers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ serial, action }),
      });
      const d = (await res.json()) as { ok?: boolean; error?: string; status?: number };
      if (!res.ok) {
        toast({ title: `Worker ${action} failed`, description: d.error ?? `HTTP ${res.status}`, variant: "destructive" });
      } else if (action === "start") {
        toast({ title: "Booting worker", description: `${serial} · 8-layer stealth sequence starting` });
      } else {
        toast({ title: "Worker stopped", description: serial });
      }
    } catch {
      toast({ title: "damru-service unreachable", variant: "destructive" });
    }
  }

  const mode = snap?.mode ?? "offline";

  return (
    <div className="space-y-6">
      {/* header */}
      <section className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.3em] text-violet-400">
            <Fingerprint className="h-3.5 w-3.5" /> stealth lab · damru device farm
          </div>
          <h1 className="mt-2 text-2xl font-bold tracking-tight md:text-3xl">
            Android <span className="text-violet-400">Stealth Replay</span>
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Native-stealth browser automation on containerized Android (Redroid + Playwright + CDP). Stealth replays generate real traces
            that feed the 8-signal confidence model — <span className="text-violet-300">dynamic +0.40 · agreement +0.15 · HTTP 2xx +0.10</span>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px]",
              mode === "live" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" : mode === "simulated" ? "border-amber-500/40 bg-amber-500/10 text-amber-300" : "border-zinc-700 text-zinc-400"
            )}
            title={mode === "live" ? "python -m damru preflight satisfied — driving a real Redroid fleet" : "no Redroid host detected — install Damru and start the Redroid fleet"}
          >
            <span className={cn("h-1.5 w-1.5 rounded-full", mode === "live" ? "bg-emerald-400" : "bg-amber-400")} />
            {mode === "live" ? "LIVE FLEET" : "OFFLINE"}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800 px-2.5 py-1 font-mono text-[10px] text-zinc-500">
            <span className={cn("h-1.5 w-1.5 rounded-full", socketLive ? "bg-emerald-400 pulse-dot" : "bg-zinc-600")} />
            {socketLive ? `stream · ${viewers} watching` : "stream offline"}
          </span>
          <Button onClick={() => { setLaunchKind("replay"); setLaunchOpen(true); }} className="h-9 bg-violet-500/15 font-mono text-xs text-violet-300 hover:bg-violet-500/25">
            <Crosshair className="mr-1.5 h-3.5 w-3.5" /> Launch stealth session
          </Button>
        </div>
      </section>

      {/* farm KPIs */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <FarmKpi icon={Smartphone} label="Workers idle / total" value={`${stats.idle}/${snap?.workers.length ?? 0}`} accent="text-emerald-400" />
        <FarmKpi icon={Activity} label="Busy / booting" value={`${stats.busy}/${stats.booting}`} accent="text-cyan-400" />
        <FarmKpi icon={Crosshair} label="Stealth replays" value={stats.replays} accent="text-violet-400" />
        <FarmKpi icon={Radar} label="Benchmark proofs" value={stats.benchmarks} accent="text-cyan-400" />
        <FarmKpi icon={Timer} label="Avg replay duration" value={stats.avgDur ? `${(stats.avgDur / 1000).toFixed(1)}s` : "—"} accent="text-zinc-300" />
      </section>

      {/* worker grid */}
      <section>
        <h3 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Worker fleet · one Android container per worker</h3>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {(snap?.workers ?? []).map((w) => (
            <WorkerCard key={w.serial} w={w} logs={workerLogs[w.serial] ?? []} running={runningMap.has(`${w.serial}:any`) ? undefined : undefined} onAction={workerAction} onLaunch={(kind) => { setLaunchKind(kind); setLaunchOpen(true); }} profiles={profiles} liveSessions={[...(snap?.running ?? [])].filter((s) => s.workerSerial === w.serial)} />
          ))}
          {!snap && <div className="flex h-32 items-center justify-center gap-2 text-sm text-muted-foreground md:col-span-2 xl:col-span-3"><Loader2 className="h-4 w-4 animate-spin text-violet-400" /> connecting to damru-service…</div>}
          {snap && snap.workers.length === 0 && (
            <div className="flex h-32 items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground md:col-span-2 xl:col-span-3">
              no workers registered — run <code className="mx-1 font-mono text-violet-300">bunx tsx prisma/seed-damru.ts</code>
            </div>
          )}
        </div>
      </section>

      {/* live console + sessions */}
      <section className="grid gap-4 xl:grid-cols-5">
        <div className="xl:col-span-3">
          <h3 className="mb-2 flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            <Terminal className="h-3 w-3" /> live stealth console {snap?.running.length ? `· ${snap.running.length} running` : ""}
          </h3>
          <div ref={consoleRef} className="shadow-scroll h-72 overflow-y-auto rounded-lg border border-zinc-800 bg-black/60 p-3 font-mono text-[11px] leading-relaxed">
            {activeLogs.length === 0 && (
              <div className="flex h-full items-center justify-center text-zinc-600">
                no active session — launch a stealth replay or benchmark to stream the 8-layer sequence
              </div>
            )}
            {activeLogs.map((l, i) => (
              <div key={i} className="flex gap-2">
                <span className="shrink-0 text-zinc-600">{new Date(l.ts).toLocaleTimeString([], { hour12: false })}</span>
                <span className={cn("w-24 shrink-0 font-bold", LAYER_COLORS[l.layer] ?? "text-zinc-400")}>[{l.layer}]</span>
                <span className={cn("min-w-0", l.level === "error" ? "text-red-300" : "text-zinc-300")}>{l.msg}</span>
              </div>
            ))}
            {snap?.running.length ? <div className="mt-1 flex items-center gap-2 text-cyan-400"><Loader2 className="h-3 w-3 animate-spin" /> running…</div> : null}
          </div>
        </div>

        <div className="xl:col-span-2">
          <h3 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Session history</h3>
          <ScrollArea className="shadow-scroll h-72 rounded-lg border">
            <div className="divide-y divide-zinc-800/60">
              {visibleSessions.length === 0 && <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">no sessions yet</div>}
              {visibleSessions.map((s) => (
                <SessionRow key={s.id} s={s} onOpenAction={onOpenAction} />
              ))}
            </div>
          </ScrollArea>
        </div>
      </section>

      {/* launch dialog */}
      <LaunchDialog
        open={launchOpen}
        onOpenChange={setLaunchOpen}
        kind={launchKind}
        setKind={setLaunchKind}
        workers={snap?.workers ?? []}
        profiles={profiles}
        initialActionId={pendingActionId ?? launchActionId}
        onLaunched={refresh}
      />
    </div>
  );
}

function FarmKpi({ icon: Icon, label, value, accent }: { icon: React.ComponentType<{ className?: string }>; label: string; value: React.ReactNode; accent: string }) {
  return (
    <div className="rounded-lg border bg-card/60 p-3">
      <div className="flex items-center justify-between">
        <div className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">{label}</div>
        <Icon className={cn("h-3.5 w-3.5", accent)} />
      </div>
      <div className="mt-1.5 text-xl font-bold tabular-nums">{value}</div>
    </div>
  );
}

// ─── worker card ────────────────────────────────────────────────────────────
function WorkerCard({ w, logs, onAction, onLaunch, profiles, liveSessions }: {
  w: DamruWorkerDTO;
  logs: DamruLogLine[];
  running?: undefined;
  onAction: (serial: string, action: "start" | "stop") => void;
  onLaunch: (kind: "replay" | "benchmark" | "browse") => void;
  profiles: DeviceProfileDTO[];
  liveSessions: DamruSessionDTO[];
}) {
  const st = WORKER_STATUS[w.status] ?? WORKER_STATUS.stopped;
  const profile = profiles.find((p) => p.key === w.profileKey);
  const isUp = w.status === "idle" || w.status === "busy";
  const lastLog = logs[logs.length - 1];
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="min-w-0 overflow-hidden rounded-lg border bg-card/60 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={cn("h-2 w-2 rounded-full", st.dot)} />
            <span className="truncate font-mono text-sm font-bold text-zinc-100">{w.name}</span>
            <span className={cn("rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold", st.cls)}>{st.label}</span>
          </div>
          <div className="mt-1 truncate font-mono text-[10px] text-zinc-500">{w.serial} · {w.containerName}</div>
        </div>
        <div className="flex shrink-0 gap-1">
          {isUp ? (
            <Button size="sm" variant="ghost" className="h-7 px-2 font-mono text-[10px] text-zinc-400 hover:text-red-300" onClick={() => onAction(w.serial, "stop")}>
              <Square className="mr-1 h-3 w-3" /> stop
            </Button>
          ) : (
            <Button size="sm" variant="ghost" className="h-7 px-2 font-mono text-[10px] text-zinc-400 hover:text-emerald-300" onClick={() => onAction(w.serial, "start")} disabled={w.status === "booting"}>
              {w.status === "booting" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Play className="mr-1 h-3 w-3" />}
              boot
            </Button>
          )}
        </div>
      </div>

      <div className="mt-3 space-y-1.5 rounded-md border border-zinc-800/70 bg-black/25 p-2.5 font-mono text-[10px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <Smartphone className="h-3 w-3 shrink-0 text-violet-400" />
          <span className="min-w-0 truncate text-zinc-300">
            {profile ? `${profile.brand} ${profile.model}` : w.profileKey}
            {profile && <span className="text-zinc-500"> · Android {profile.androidVersion} · {profile.gpu}</span>}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5">
          <Globe className="h-3 w-3 shrink-0 text-teal-400" />
          <span className="min-w-0 truncate text-zinc-400">{maskProxy(w.proxy)}</span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5">
          <Cpu className="h-3 w-3 shrink-0 text-cyan-400" />
          <span className="min-w-0 truncate text-zinc-500">Chrome {w.chromeVersion ?? "—"} · {w.sessionsTotal} sessions{w.bootedAt ? ` · up ${timeAgo(w.bootedAt)}` : ""}</span>
        </div>
      </div>

      {(liveSessions?.length ?? 0) > 0 && (
        <div className="mt-2 flex items-center gap-1.5 rounded border border-cyan-500/30 bg-cyan-500/8 px-2 py-1 font-mono text-[10px] text-cyan-300">
          <Loader2 className="h-3 w-3 animate-spin" />
          {liveSessions[0].kind} · {liveSessions[0].actionName ?? liveSessions[0].url ?? liveSessions[0].deviceKey}
        </div>
      )}

      {lastLog && (
        <div className="mt-2 truncate font-mono text-[9px] text-zinc-600" title={lastLog.msg}>
          <span className={cn("font-bold", LAYER_COLORS[lastLog.layer] ?? "text-zinc-500")}>[{lastLog.layer}]</span> {lastLog.msg}
        </div>
      )}
      {w.lastError && <div className="mt-2 truncate font-mono text-[9px] text-red-400" title={w.lastError}>error: {w.lastError}</div>}

      <div className="mt-3 flex gap-1.5">
        <Button size="sm" disabled={w.status !== "idle"} onClick={() => onLaunch("replay")} className="h-7 flex-1 bg-violet-500/12 font-mono text-[10px] text-violet-300 hover:bg-violet-500/22 disabled:opacity-40">
          <Crosshair className="mr-1 h-3 w-3" /> replay
        </Button>
        <Button size="sm" disabled={w.status !== "idle"} onClick={() => onLaunch("benchmark")} className="h-7 flex-1 bg-cyan-500/12 font-mono text-[10px] text-cyan-300 hover:bg-cyan-500/22 disabled:opacity-40">
          <Radar className="mr-1 h-3 w-3" /> benchmark
        </Button>
        <Button size="sm" disabled={w.status !== "idle"} onClick={() => onLaunch("browse")} className="h-7 bg-zinc-500/12 font-mono text-[10px] text-zinc-300 hover:bg-zinc-500/22 disabled:opacity-40" title="Open a URL through the stealth stack">
          <Globe className="h-3 w-3" />
        </Button>
      </div>
    </motion.div>
  );
}

// ─── session row ────────────────────────────────────────────────────────────
function SessionRow({ s, onOpenAction }: { s: DamruSessionDTO; onOpenAction: (id: string) => void }) {
  const KIND_ICON = { replay: Crosshair, benchmark: Radar, browse: Globe }[s.kind] ?? Globe;
  const Kind = KIND_ICON;
  return (
    <div className="flex items-center gap-2 px-3 py-2">
      <Kind className="h-3.5 w-3.5 shrink-0 text-violet-400" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className={cn("rounded border px-1 py-px font-mono text-[9px] font-bold uppercase", SESSION_STATUS[s.status] ?? "")}>{s.status}</span>
          {s.httpStatus !== null && <span className={cn("font-mono text-[10px]", s.httpStatus < 400 ? "text-emerald-400" : "text-red-400")}>{s.httpStatus}</span>}
          <span className="truncate text-[11px] text-zinc-300">{s.actionName ?? s.url ?? s.deviceKey}</span>
          {s.actionId && s.status === "success" && (
            <button onClick={() => onOpenAction(s.actionId!)} className="shrink-0 rounded p-0.5 text-zinc-600 hover:text-emerald-400" title="Open action drawer">
              <ChevronRight className="h-3 w-3" />
            </button>
          )}
        </div>
        <div className="truncate font-mono text-[9px] text-zinc-600">
          {s.deviceKey} · {new Date(s.createdAt).toLocaleTimeString([], { hour12: false })}
          {s.durationMs ? ` · ${(s.durationMs / 1000).toFixed(1)}s` : ""}
          {s.scores ? ` · creepjs ${s.scores.creepjs ?? "—"}` : ""}
        </div>
      </div>
      {s.status === "running" && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-cyan-400" />}
    </div>
  );
}

// ─── launch dialog ──────────────────────────────────────────────────────────
function LaunchDialog({ open, onOpenChange, kind, setKind, workers, profiles, initialActionId, onLaunched }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  kind: "replay" | "benchmark" | "browse";
  setKind: (k: "replay" | "benchmark" | "browse") => void;
  workers: DamruWorkerDTO[];
  profiles: DeviceProfileDTO[];
  initialActionId: string | null;
  onLaunched: () => void;
}) {
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [appId, setAppId] = useState<string>("");
  const [actions, setActions] = useState<ActionDTO[]>([]);
  const [actionId, setActionId] = useState<string>(initialActionId ?? "");
  const [workerSerial, setWorkerSerial] = useState<string>("auto");
  const [deviceKey, setDeviceKey] = useState<string>("worker-default");
  const [url, setUrl] = useState("https://example.com");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    fetch("/api/apps").then((r) => r.json()).then(setApps).catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open || kind !== "replay") return;
    if (initialActionId) {
      queueMicrotask(() => setActionId(initialActionId));
      return;
    }
    if (appId) {
      fetch(`/api/apps/${appId}/actions`)
        .then((r) => r.json())
        .then((d) => setActions(d.actions ?? []))
        .catch(() => setActions([]));
    } else {
      queueMicrotask(() => {
        setActions([]);
        setActionId("");
      });
    }
  }, [open, kind, appId, initialActionId]);

  const idleWorkers = workers.filter((w) => w.status === "idle");

  async function launch() {
    setBusy(true);
    try {
      const res = await fetch("/api/damru/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind,
          workerSerial: workerSerial === "auto" ? undefined : workerSerial,
          deviceKey: deviceKey === "worker-default" ? undefined : deviceKey,
          actionId: kind === "replay" ? actionId || undefined : undefined,
          url: kind === "browse" ? url : undefined,
        }),
      });
      const d = (await res.json()) as { ok?: boolean; error?: string; status?: number };
      if (!res.ok) {
        toast({ title: "Launch failed", description: d.error ?? `HTTP ${res.status}`, variant: "destructive" });
        return;
      }
      toast({ title: "Stealth session launched", description: kind === "replay" ? "watch the console — a successful replay upgrades the action's confidence" : `${kind} running on the fleet` });
      onOpenChange(false);
      onLaunched();
    } catch {
      toast({ title: "damru-service unreachable", variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  const canLaunch = kind === "replay" ? !!actionId : kind === "browse" ? !!url.trim() : true;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md border-zinc-800 bg-card p-0">
        <DialogHeader className="border-b border-zinc-800 px-5 py-4">
          <DialogTitle className="flex items-center gap-2 text-sm font-bold">
            <Zap className="h-4 w-4 text-violet-400" /> Launch stealth session
          </DialogTitle>
          <DialogDescription className="text-[11px] leading-relaxed text-muted-foreground">
            Runs on a containerized Android identity via Damru (Redroid + CDP). Replays create real traces and lift the action&apos;s confidence.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3.5 p-5">
          <div role="group" aria-label="Session kind" className="flex overflow-hidden rounded-lg border border-zinc-800 font-mono text-[11px]">
            {([["replay", Crosshair], ["benchmark", Radar], ["browse", Globe]] as const).map(([k, Icon]) => (
              <button
                key={k}
                onClick={() => setKind(k)}
                aria-pressed={kind === k}
                className={cn("flex flex-1 items-center justify-center gap-1.5 px-3 py-2 transition-colors", kind === k ? "bg-violet-500/15 text-violet-300" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300")}
              >
                <Icon className="h-3 w-3" /> {k}
              </button>
            ))}
          </div>

          {kind === "replay" && (
            <>
              <Field label="App">
                <Select value={appId || initialActionId ? appId : undefined} onValueChange={(v) => { setAppId(v); setActionId(""); }} disabled={!!initialActionId}>
                  <SelectTrigger className="h-8 border-zinc-800 bg-black/40 font-mono text-xs"><SelectValue placeholder="pick an app…" /></SelectTrigger>
                  <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
                    {(apps as AppDTO[]).map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Action">
                {initialActionId ? (
                  <div className="rounded border border-violet-500/30 bg-violet-500/8 px-2.5 py-2 font-mono text-xs text-violet-300">preselected from drawer ✓</div>
                ) : (
                  <Select value={actionId || undefined} onValueChange={setActionId} disabled={!appId}>
                    <SelectTrigger className="h-8 border-zinc-800 bg-black/40 font-mono text-xs"><SelectValue placeholder={appId ? "pick an action…" : "pick an app first"} /></SelectTrigger>
                    <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
                      {actions.map((a) => <SelectItem key={a.id} value={a.id}>{a.method} {a.path} · {a.confidence.toFixed(2)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </>
          )}

          {kind === "browse" && (
            <Field label="URL">
              <Input value={url} onChange={(e) => setUrl(e.target.value)} className="h-8 border-zinc-800 bg-black/40 font-mono text-xs" placeholder="https://…" />
            </Field>
          )}

          <Field label="Worker">
            <Select value={workerSerial} onValueChange={setWorkerSerial}>
              <SelectTrigger className="h-8 border-zinc-800 bg-black/40 font-mono text-xs"><SelectValue /></SelectTrigger>
              <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
                <SelectItem value="auto">auto — first idle worker</SelectItem>
                {workers.map((w) => (
                  <SelectItem key={w.serial} value={w.serial} disabled={w.status !== "idle"}>
                    {w.name} · {w.status}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {idleWorkers.length === 0 && <p className="mt-1 font-mono text-[9px] text-amber-400">no idle workers — boot one from the fleet grid first</p>}
          </Field>

          <Field label="Device profile">
            <Select value={deviceKey} onValueChange={setDeviceKey}>
              <SelectTrigger className="h-8 border-zinc-800 bg-black/40 font-mono text-xs"><SelectValue /></SelectTrigger>
              <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
                <SelectItem value="worker-default">worker default identity</SelectItem>
                {profiles.map((p) => (
                  <SelectItem key={p.key} value={p.key}>
                    {p.brand} {p.model} · {p.gpu}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" className="h-8 font-mono text-[11px] text-zinc-500" onClick={() => onOpenChange(false)}>cancel</Button>
            <Button size="sm" disabled={!canLaunch || busy} onClick={launch} className="h-8 bg-violet-500/15 font-mono text-[11px] text-violet-300 hover:bg-violet-500/25">
              {busy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <PlayCircle className="mr-1 h-3 w-3" />} launch
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 font-mono text-[9px] uppercase tracking-widest text-zinc-500">{label}</div>
      {children}
    </div>
  );
}

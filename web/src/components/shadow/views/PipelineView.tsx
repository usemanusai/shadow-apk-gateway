"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { CodeBlock, fmtBytes, timeAgo } from "@/components/shadow/bits";
import type { JobDTO } from "@/lib/types";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { CheckCircle2, Eye, FileUp, Loader2, Radio, Rocket, Terminal, Zap } from "lucide-react";

const LAYERS = [
  { id: "L1", label: "Ingest", detail: "apktool → dex/smali" },
  { id: "L2", label: "Static Parsers", detail: "retrofit · okhttp · webview · js · deeplinks" },
  { id: "L3", label: "Dynamic", detail: "AVD + Frida hooks + TLS bypass" },
  { id: "L3.5", label: "Trace Store", detail: "SQLite + HAR 1.2 export" },
  { id: "L4", label: "Merger + Scorer", detail: "URL normalize · cluster · score" },
  { id: "L5", label: "Gateway", detail: "OpenAPI 3.1 + REST executor" },
];

type LiveEvent = { at: string };

type LogLine = { ts: string; layer: string; level: string; msg: string };

function applyProgress(list: JobDTO[], delta: { id: string; progress: number; stage: string; status: string }): JobDTO[] {
  // The wire frame carries a plain string — narrow it to the JobDTO union
  // and ignore unknown statuses instead of widening the DTO.
  const status = (["queued", "running", "done", "failed"] as readonly string[]).includes(delta.status)
    ? (delta.status as JobDTO["status"])
    : null;
  return list.map((j) =>
    j.id === delta.id ? { ...j, progress: delta.progress, stage: delta.stage, ...(status ? { status } : {}) } : j,
  );
}

function applyLog(list: JobDTO[], frame: { id: string; line: LogLine }): JobDTO[] {
  return list.map((j) => (j.id === frame.id ? { ...j, layerLogs: [...(j.layerLogs ?? []), frame.line] } : j));
}

export function PipelineView({ onNavigate }: { onNavigate: (v: string, appId?: string) => void }) {
  const [jobs, setJobs] = useState<JobDTO[]>([]);
  const [transport, setTransport] = useState<"connecting" | "live" | "polling">("connecting");
  const [viewers, setViewers] = useState(0);
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [appName, setAppName] = useState("");
  const [mode, setMode] = useState<"static" | "dynamic" | "full">("static");
  const [sizeBytes, setSizeBytes] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const socketRef = useRef<Socket | null>(null);
  const transportRef = useRef<"connecting" | "live" | "polling">("connecting");

  const reloadJobs = useCallback(() => {
    return fetch("/api/jobs")
      .then((r) => r.json())
      .then((js: JobDTO[]) => {
        setJobs(js);
        return js;
      });
  }, []);

  // ── WebSocket live stream (primary) with polling fallback ──────────────────
  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (pollTimer || transportRef.current === "live") return;
      transportRef.current = "polling";
      if (!cancelled) setTransport("polling");
      pollTimer = setInterval(() => {
        fetch("/api/jobs")
          .then((r) => r.json())
          .then((js: JobDTO[]) => {
            if (cancelled) return;
            setJobs(js);
            setLastEventAt(new Date().toISOString());
            setExpanded((cur) => cur ?? js.find((j) => j.status === "running")?.id ?? null);
          })
          .catch(() => {});
      }, 1500);
    };

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    // NOTE: do NOT pass path here — the default /socket.io request path keeps
    // the XTransformPort query clean for the Caddy gateway (see examples/websocket).
    const socket = io(process.env.NEXT_PUBLIC_PIPELINE_SOCKET_URL ?? "/?XTransformPort=3003", { reconnectionDelayMax: 4000, timeout: 8000, forceNew: true });
    socketRef.current = socket;

    socket.on("connect", () => {
      if (cancelled) return;
      transportRef.current = "live";
      setTransport("live");
      stopPolling();
      socket.emit("subscribe:jobs");
    });

    socket.on("disconnect", () => {
      if (cancelled) return;
      transportRef.current = "polling";
      setTransport("polling");
      startPolling();
    });

    socket.on("connect_error", () => {
      if (cancelled) return;
      startPolling();
    });

    socket.on("pipeline:snapshot", (d: { jobs: JobDTO[]; at: string }) => {
      if (cancelled) return;
      setJobs(d.jobs);
      setLastEventAt(d.at);
      setExpanded((cur) => cur ?? d.jobs.find((j) => j.status === "running")?.id ?? null);
    });

    socket.on("pipeline:progress", (d: { id: string; progress: number; stage: string; status: string }) => {
      if (cancelled) return;
      setJobs((list) => applyProgress(list, d));
      setLastEventAt(new Date().toISOString());
    });

    socket.on("pipeline:log", (d: { id: string; line: LogLine }) => {
      if (cancelled) return;
      setJobs((list) => applyLog(list, d));
      setLastEventAt(new Date().toISOString());
    });

    socket.on("pipeline:finished", (d: { id: string; appId: string | null; actionsFound: number | null; appName: string | null }) => {
      if (cancelled) return;
      toast({
        title: "Pipeline completed",
        description: d.appName ? `${d.appName} indexed with ${d.actionsFound} actions — catalog is live.` : `Job ${d.id} finished.`,
      });
      fetch("/api/jobs")
        .then((r) => r.json())
        .then((js: JobDTO[]) => !cancelled && setJobs(js))
        .catch(() => {});
    });

    socket.on("pipeline:heartbeat", (d: LiveEvent) => {
      if (cancelled) return;
      setLastEventAt(d.at);
    });

    socket.on("presence:count", (d: { viewers: number }) => {
      if (cancelled) return;
      setViewers(d.viewers);
    });

    // safety net: if the socket never connects within 3s, fall back to polling
    const guard = setTimeout(() => {
      if (!cancelled && transportRef.current !== "live") startPolling();
    }, 3000);

    return () => {
      cancelled = true;
      clearTimeout(guard);
      stopPolling();
      socket.removeAllListeners();
      socket.close();
      socketRef.current = null;
    };
  }, []);

  async function submit() {
    const name = fileName.trim() || (sizeBytes ? fileRef.current?.files?.[0]?.name : "");
    if (!name || !name.toLowerCase().endsWith(".apk")) {
      toast({ title: "Pick an .apk file first", description: "Drop an .apk file into the dropzone or type a filename.", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    const res = await fetch("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: name, mode, sizeBytes: sizeBytes || 5_242_880, appName: appName || name.replace(/\.apk$/i, "") }),
    });
    setSubmitting(false);
    if (res.ok) {
      const job = await res.json();
      setExpanded(job.id);
      toast({ title: "Pipeline started", description: `${name} queued in ${mode} mode.` });
      setFileName("");
      setAppName("");
      if (transportRef.current === "live") socketRef.current?.emit("subscribe:jobs");
      else reloadJobs();
    }
  }

  const running = jobs.filter((j) => j.status === "running").length;
  const secondsSinceEvent = lastEventAt ? Math.round((Date.now() - new Date(lastEventAt).getTime()) / 1000) : null;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Analysis Pipeline</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Submit an APK through the full layered pipeline. Static mode works 100% offline; dynamic mode adds emulator + Frida instrumentation.
            {running > 0 && <span className="ml-2 font-mono text-[11px] text-amber-400">● {running} job{running > 1 ? "s" : ""} running</span>}
          </p>
        </div>
        {/* Live transport indicator */}
        <div
          className={cn(
            "flex items-center gap-3 rounded-lg border px-3 py-2 font-mono text-[10px] uppercase tracking-widest",
            transport === "live" ? "border-emerald-500/30 bg-emerald-500/8 text-emerald-400" : transport === "polling" ? "border-amber-500/30 bg-amber-500/8 text-amber-400" : "border-zinc-800 bg-black/30 text-zinc-500",
          )}
          role="status"
          aria-label={`Stream status: ${transport}`}
        >
          {transport === "live" ? <Radio className="h-3.5 w-3.5 animate-pulse" /> : <Zap className="h-3.5 w-3.5" />}
          <span>{transport === "live" ? "stream · websocket" : transport === "polling" ? "stream · polling 1.5s" : "connecting…"}</span>
          {viewers > 0 && (
            <span className="inline-flex items-center gap-1 border-l border-current/20 pl-2.5 text-zinc-400">
              <Eye className="h-3 w-3" /> {viewers}
            </span>
          )}
          {secondsSinceEvent !== null && transport === "live" && (
            <span className="border-l border-current/20 pl-2.5 text-zinc-500">tick {secondsSinceEvent}s</span>
          )}
        </div>
      </header>

      {/* Submit form */}
      <div className="rounded-xl border bg-card/60 p-5">
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) {
                  setFileName(f.name);
                  setSizeBytes(f.size);
                }
              }}
              className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-zinc-700/80 bg-black/20 p-6 text-center transition-colors hover:border-emerald-500/50 hover:bg-emerald-500/3"
            >
              <input ref={fileRef} type="file" accept=".apk" className="hidden" onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) {
                  setFileName(f.name);
                  setSizeBytes(f.size);
                  if (!appName) setAppName(f.name.replace(/\.apk$/i, ""));
                }
              }} />
              <FileUp className="h-6 w-6 text-emerald-400" />
              <div className="text-sm font-medium">Drop APK here or click to browse</div>
              <div className="font-mono text-[10px] text-zinc-500">APK → dex → smali · apktool 2.9.3 · OpenJDK 17</div>
              {fileName && <div className="mt-1 rounded border border-emerald-500/30 bg-emerald-500/8 px-2 py-1 font-mono text-[11px] text-emerald-300">{fileName} {sizeBytes > 0 && `· ${fmtBytes(sizeBytes)}`}</div>}
            </div>
          </div>

          <div className="flex flex-col justify-between gap-3">
            <div className="space-y-3">
              <div>
                <label className="mb-1.5 block font-mono text-[10px] uppercase tracking-widest text-muted-foreground">App label</label>
                <Input value={appName} onChange={(e) => setAppName(e.target.value)} placeholder="my-target-app" className="h-9 border-zinc-800 bg-black/40 font-mono text-xs" />
              </div>
              <div>
                <label className="mb-1.5 block font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Analysis mode</label>
                <div className="grid grid-cols-3 gap-2">
                  {(["static", "dynamic", "full"] as const).map((m) => (
                    <button
                      key={m}
                      onClick={() => setMode(m)}
                      className={cn(
                        "rounded-md border px-2 py-2.5 text-center transition-all",
                        mode === m ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-300 panel-glow" : "border-zinc-800 bg-black/25 text-zinc-400 hover:border-zinc-600"
                      )}
                    >
                      <div className="font-mono text-xs font-bold uppercase">{m}</div>
                      <div className="mt-0.5 text-[9px] text-muted-foreground">
                        {m === "static" ? "offline, no docker" : m === "dynamic" ? "emulator + frida" : "static + dynamic"}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <Button onClick={submit} disabled={submitting} className="h-10 w-full bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
              {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Rocket className="mr-2 h-4 w-4" />}
              Run pipeline
            </Button>
          </div>
        </div>
      </div>

      {/* Layer legend */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        {LAYERS.map((l, i) => (
          <div key={l.id} className="relative rounded-lg border border-zinc-800/80 bg-card/40 p-3">
            <span className="font-mono text-[10px] font-bold text-emerald-400">{l.id}</span>
            <div className="mt-0.5 text-xs font-semibold">{l.label}</div>
            <div className="mt-0.5 text-[10px] leading-snug text-muted-foreground">{l.detail}</div>
            {i < LAYERS.length - 1 && <span className="absolute -right-1.5 top-1/2 hidden h-3 w-3 -translate-y-1/2 items-center justify-center font-mono text-[8px] text-zinc-600 xl:flex">▶</span>}
          </div>
        ))}
      </div>

      {/* Job list */}
      <div className="space-y-3">
        {jobs.length === 0 && transport === "connecting" && (
          <div className="flex h-24 items-center justify-center gap-2 rounded-lg border border-dashed text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> connecting to pipeline stream…
          </div>
        )}
        {jobs.map((job) => (
          <JobCard key={job.id} job={job} expanded={expanded === job.id} onToggle={() => setExpanded(expanded === job.id ? null : job.id)} onNavigate={onNavigate} live={transport === "live"} />
        ))}
      </div>
    </div>
  );
}

function JobCard({ job, expanded, onToggle, onNavigate, live }: { job: JobDTO; expanded: boolean; onToggle: () => void; onNavigate: (v: string, appId?: string) => void; live: boolean }) {
  const done = job.status === "done";
  const activeLayer = job.stage.startsWith("L") ? job.stage.split("_")[0] : null;

  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card/50 transition-colors", done ? "border-zinc-800" : live ? "border-emerald-500/30" : "border-amber-500/30")}>
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className={cn("inline-flex h-6 items-center rounded border px-1.5 font-mono text-[10px] font-bold uppercase", job.mode === "static" ? "border-zinc-600 text-zinc-300" : "border-violet-500/40 text-violet-400")}>{job.mode}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            <span className="truncate">{job.fileName}</span>
            <span className="font-mono text-[10px] text-zinc-500">{fmtBytes(job.sizeBytes)}</span>
          </div>
          <div className="font-mono text-[10px] text-muted-foreground">
            {job.appName || "—"} · submitted {timeAgo(job.createdAt)}
            {done && job.appId && (
              <>
                {" · "}
                <button onClick={() => onNavigate("apps", job.appId!)} className="text-emerald-400 hover:underline">
                  open catalog →
                </button>
              </>
            )}
          </div>
        </div>
        {done ? (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-emerald-400">
            <CheckCircle2 className="h-3.5 w-3.5" /> {job.actionsFound} actions
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-amber-400">
            {live ? <Radio className="h-3.5 w-3.5 animate-pulse" /> : <Loader2 className="h-3.5 w-3.5 animate-spin" />} {job.stage} · {job.progress}%
          </span>
        )}
        <Button variant="ghost" size="sm" onClick={onToggle} className="h-7 font-mono text-[10px] text-muted-foreground">
          <Terminal className="mr-1 h-3 w-3" /> {expanded ? "hide" : "logs"}
        </Button>
      </div>

      {!done && (
        <div className="px-4 pb-3">
          <Progress value={job.progress} className="h-1.5 bg-zinc-800" />
          <div className="mt-2 flex flex-wrap gap-1.5">
            {LAYERS.map((l) => (
              <span
                key={l.id}
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider transition-colors duration-300",
                  activeLayer === l.id ? "bg-emerald-500/15 text-emerald-300" : "bg-zinc-800/60 text-zinc-500"
                )}
              >
                {l.id}
              </span>
            ))}
          </div>
        </div>
      )}

      {expanded && (
        <div className="border-t border-zinc-800 bg-black/40 px-4 py-3">
          <CodeBlock
            code={(job.layerLogs ?? []).map((l) => `[${l.ts.slice(11, 19)}] ${l.level === "warn" ? "⚠" : "·"} ${l.msg}`).join("\n") || "no logs yet…"}
            maxHeight="16rem"
            className="border-zinc-800/60"
          />
        </div>
      )}
    </div>
  );
}

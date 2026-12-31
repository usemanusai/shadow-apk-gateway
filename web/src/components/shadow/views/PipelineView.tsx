"use client";

// ─── Analysis Pipeline view ─────────────────────────────────────────────────
// Submits a real APK to the Python gateway's /api/jobs multipart endpoint with
// the apk2skill pipeline profiles (api / uichat / both), streams live progress
// over socket.io with SSE + polling fallbacks, and exposes every compiled
// artifact: SKILL.md, skill.json, verification, MCP setup, job log, result
// payload and the ZIP artifact bundle.

import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { CodeBlock, JsonBlock, fmtBytes, timeAgo } from "@/components/shadow/bits";
import { SkillMcpDialog } from "@/components/shadow/SkillMcpDialog";
import type { JobDTO, SkillDTO, SkillVerificationDTO } from "@/lib/types";
import {
  fetchJobLog,
  fetchJobResult,
  jobArtifactFileUrl,
  jobArtifactUrl,
  jobLogUrl,
  submitPipelineJob,
  subscribeJobEvents,
  type JobResultDTO,
  type PipelineProfile,
} from "@/lib/pipeline/client";
import { fetchSkills, skillJsonUrl, skillMarkdownUrl, verifySkill } from "@/lib/skills/client";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  CheckCircle2,
  Download,
  Eye,
  FileJson,
  FileText,
  FileUp,
  Loader2,
  Radio,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  Terminal,
  TriangleAlert,
  Zap,
} from "lucide-react";

const LAYERS = [
  { id: "L1", label: "Ingest", detail: "apktool → dex/smali", stages: ["ingesting"] },
  { id: "L2", label: "Static Parsers", detail: "retrofit · okhttp · webview · js · deeplinks", stages: ["static_analysis"] },
  { id: "L3", label: "Dynamic", detail: "Aether live capture + Frida hooks + TLS bypass", stages: ["aether_capture", "dynamic_analysis"] },
  { id: "L4", label: "Merge + Review", detail: "URL normalize · cluster · score", stages: ["merging", "reviewing"] },
  { id: "L5", label: "Gateway", detail: "OpenAPI 3.1 + REST executor", stages: ["generating", "replaying"] },
  { id: "L6", label: "UI Skill", detail: "UI hierarchy → SKILL.md + MCP", stages: ["ui_static_analysis", "ui_dynamic_probing", "skill_compiling"] },
];

const PROFILES: { id: PipelineProfile; label: string; detail: string }[] = [
  { id: "api", label: "API Catalog", detail: "Static + dynamic API extraction → OpenAPI 3.1" },
  { id: "uichat", label: "AI-Chat SKILL.md", detail: "UI hierarchy → runtime skill + MCP server" },
  { id: "both", label: "Both", detail: "API catalog + runtime skill + Aether live capture" },
];

type LiveEvent = { at: string };
type LogLine = { ts: string; layer: string; level: string; msg: string };
type VerifyState = { loading: boolean; report?: SkillVerificationDTO; error?: string };

function layerForStage(stage: string): string | null {
  const found = LAYERS.find((layer) => layer.stages.includes(stage));
  return found ? found.id : null;
}

function applyProgress(list: JobDTO[], delta: { id: string; progress: number; stage: string; status: string }): JobDTO[] {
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

function applyEvent(
  list: JobDTO[],
  jobId: string,
  payload: {
    event?: string;
    stage?: string;
    progress?: number;
    skill_id?: string | null;
    needs_human?: boolean;
    warnings?: string[];
    error?: string | null;
  },
): JobDTO[] {
  return list.map((j) => {
    if (j.id !== jobId) return j;
    const stage = payload.stage ?? j.stage;
    const progress = typeof payload.progress === "number" ? Math.round(payload.progress * 100) : j.progress;
    let status = j.status;
    if (payload.event === "complete" || stage === "complete") status = "done";
    else if (payload.event === "failed" || stage === "failed") status = "failed";
    else if (stage !== "queued") status = "running";
    return {
      ...j,
      stage,
      progress,
      status,
      skillId: payload.skill_id ?? j.skillId,
      needsHuman: payload.needs_human ?? j.needsHuman,
      warnings: payload.warnings ?? j.warnings,
      error: payload.error ?? j.error,
    };
  });
}

function skillFromJob(job: JobDTO, skills: SkillDTO[]): SkillDTO | null {
  if (!job.skillId) return null;
  const existing = skills.find((s) => s.skillId === job.skillId);
  if (existing) return existing;
  return {
    skillId: job.skillId,
    displayName: job.appName || job.skillId,
    packageName: job.appName || "",
    launcherActivity: job.launcherActivity ?? null,
    appVersion: null,
    uiFramework: job.uiFramework ?? "unknown",
    verifiedDynamically: Boolean(job.verifiedDynamically),
    capabilities: [],
    path: job.skillPath ?? "",
  };
}

export function PipelineView({ onNavigate }: { onNavigate: (v: string, appId?: string) => void }) {
  const [jobs, setJobs] = useState<JobDTO[]>([]);
  const [transport, setTransport] = useState<"connecting" | "live" | "polling">("connecting");
  const [viewers, setViewers] = useState(0);
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [profile, setProfile] = useState<PipelineProfile>("both");
  const [skipDynamic, setSkipDynamic] = useState(false);
  const [skipReview, setSkipReview] = useState(false);
  const [deviceSerial, setDeviceSerial] = useState("");
  const [visionModel, setVisionModel] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [jobLogs, setJobLogs] = useState<Record<string, string>>({});
  const [jobResults, setJobResults] = useState<Record<string, JobResultDTO>>({});
  const [resultLoading, setResultLoading] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<Record<string, VerifyState>>({});
  const [mcpSkill, setMcpSkill] = useState<SkillDTO | null>(null);
  const [skills, setSkills] = useState<SkillDTO[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const socketRef = useRef<Socket | null>(null);
  const transportRef = useRef<"connecting" | "live" | "polling">("connecting");
  const sseRef = useRef<{ jobId: string; abort: () => void } | null>(null);

  const reloadJobs = useCallback(() => {
    return fetch("/api/jobs")
      .then((r) => r.json())
      .then((js: JobDTO[]) => {
        setJobs(js);
        return js;
      });
  }, []);

  const loadSkills = useCallback(async () => {
    try {
      setSkills(await fetchSkills());
    } catch {
      /* keep the previous list when the gateway is briefly unavailable */
    } finally {
      setSkillsLoading(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void loadSkills();
    });
  }, [loadSkills]);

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
    const socket = io(process.env.NEXT_PUBLIC_PIPELINE_SOCKET_URL ?? "/?XTransformPort=17303", { reconnectionDelayMax: 4000, timeout: 8000, forceNew: true });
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

    socket.on(
      "pipeline:finished",
      (d: {
        id: string;
        appId: string | null;
        actionsFound: number | null;
        appName: string | null;
        skillId?: string | null;
        profile?: string | null;
        verified?: boolean;
        needsHuman?: boolean;
        warnings?: string[];
      }) => {
        if (cancelled) return;
        const description = d.skillId
          ? `${d.appName ?? "New app"} compiled runtime skill ${d.skillId}${d.verified ? " (verified)" : ""}.`
          : d.appName
            ? `${d.appName} indexed with ${d.actionsFound ?? 0} actions — catalog is live.`
            : `Job ${d.id} finished.`;
        toast({ title: "Pipeline completed", description });
        fetch("/api/jobs")
          .then((r) => r.json())
          .then((js: JobDTO[]) => !cancelled && setJobs(js))
          .catch(() => {});
        void loadSkills();
        if (expanded === d.id) {
          fetchJobLog(d.id)
            .then((text) => !cancelled && setJobLogs((prev) => ({ ...prev, [d.id]: text })))
            .catch(() => {});
        }
      },
    );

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
  }, [expanded, loadSkills]);

  // ── Per-job SSE stream for the expanded active job ─────────────────────────
  const expandedJob = jobs.find((j) => j.id === expanded);
  const expandedActive = expandedJob ? expandedJob.status === "queued" || expandedJob.status === "running" : false;

  useEffect(() => {
    if (!expanded || !expandedActive) return;
    if (sseRef.current?.jobId === expanded) return;
    sseRef.current?.abort();
    const jobId = expanded;
    const abort = subscribeJobEvents(jobId, (evt) => {
      const data = (evt.data ?? {}) as Record<string, unknown>;
      if (evt.event === "done") {
        void reloadJobs();
        void loadSkills();
        return;
      }
      const eventName = typeof data.event === "string" ? data.event : evt.event;
      setJobs((list) =>
        applyEvent(list, jobId, {
          event: eventName,
          stage: typeof data.stage === "string" ? data.stage : undefined,
          progress: typeof data.progress === "number" ? data.progress : undefined,
          skill_id: typeof data.skill_id === "string" ? data.skill_id : undefined,
          needs_human: typeof data.needs_human === "boolean" ? data.needs_human : undefined,
          warnings: Array.isArray(data.warnings) ? (data.warnings as string[]) : undefined,
          error: typeof data.error === "string" ? data.error : undefined,
        }),
      );
      setLastEventAt(new Date().toISOString());
      if (eventName === "complete" || eventName === "failed") {
        void reloadJobs();
        void loadSkills();
        fetchJobLog(jobId)
          .then((text) => setJobLogs((prev) => ({ ...prev, [jobId]: text })))
          .catch(() => {});
      }
    });
    sseRef.current = { jobId, abort };
    return () => {
      if (sseRef.current?.jobId === jobId) {
        sseRef.current.abort();
        sseRef.current = null;
      }
    };
  }, [expanded, expandedActive, reloadJobs, loadSkills]);

  // ── Fetch the captured log when a job is expanded ──────────────────────────
  useEffect(() => {
    if (!expanded || jobLogs[expanded] !== undefined) return;
    let cancelled = false;
    queueMicrotask(() => {
      fetchJobLog(expanded)
        .then((text) => {
          if (!cancelled) setJobLogs((prev) => ({ ...prev, [expanded]: text }));
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
    };
  }, [expanded, jobLogs]);

  async function submit() {
    if (!file) {
      toast({ title: "Pick an .apk file first", description: "Drop an .apk file into the dropzone or click to browse.", variant: "destructive" });
      return;
    }
    if (!file.name.toLowerCase().endsWith(".apk")) {
      toast({ title: "Unsupported file", description: "Only .apk files can be submitted to the pipeline.", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const job = await submitPipelineJob(file, {
        profile,
        skipDynamic,
        skipReview,
        deviceSerial: deviceSerial || undefined,
        visionModel: visionModel || undefined,
        webhookUrl: webhookUrl || undefined,
      });
      setExpanded(job.id);
      toast({
        title: "Pipeline started",
        description: `${file.name} queued · profile ${profile}${skipDynamic ? " · static only" : ""}.`,
      });
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      if (transportRef.current === "live") socketRef.current?.emit("subscribe:jobs");
      else void reloadJobs();
    } catch (err) {
      toast({
        title: "Pipeline submit failed",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function loadResult(jobId: string) {
    setResultLoading(jobId);
    try {
      const result = await fetchJobResult(jobId);
      setJobResults((prev) => ({ ...prev, [jobId]: result }));
    } catch (err) {
      toast({
        title: "Result fetch failed",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setResultLoading(null);
    }
  }

  async function verifySkillById(skillId: string) {
    setVerifyState((prev) => ({ ...prev, [skillId]: { loading: true } }));
    try {
      const report = await verifySkill(skillId, { staticOnly: true });
      setVerifyState((prev) => ({ ...prev, [skillId]: { loading: false, report } }));
      toast({
        title: report.ok ? "Skill verified" : "Verification found issues",
        description: report.ok
          ? `${skillId} resolved all required roles.`
          : `${report.issues.length} issue(s) reported for ${skillId}.`,
        variant: report.ok ? undefined : "destructive",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Verification failed";
      setVerifyState((prev) => ({ ...prev, [skillId]: { loading: false, error: message } }));
      toast({ title: "Verification failed", description: message, variant: "destructive" });
    }
  }

  function openMcpForJob(job: JobDTO) {
    const skill = skillFromJob(job, skills);
    if (skill) setMcpSkill(skill);
  }

  const running = jobs.filter((j) => j.status === "running").length;
  const secondsSinceEvent = lastEventAt ? Math.round((Date.now() - new Date(lastEventAt).getTime()) / 1000) : null;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Analysis Pipeline</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Upload an APK and run the full layered pipeline: API catalog extraction, AI-chat runtime skill compilation, or both.
            {running > 0 && <span className="ml-2 font-mono text-[11px] text-amber-400">● {running} job{running > 1 ? "s" : ""} running</span>}
          </p>
        </div>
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
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) setFile(dropped);
              }}
              className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-zinc-700/80 bg-black/20 p-6 text-center transition-colors hover:border-emerald-500/50 hover:bg-emerald-500/3"
            >
              <input
                ref={fileRef}
                type="file"
                accept=".apk,application/vnd.android.package-archive"
                className="hidden"
                onChange={(e) => {
                  const picked = e.target.files?.[0];
                  if (picked) setFile(picked);
                }}
              />
              <FileUp className="h-6 w-6 text-emerald-400" />
              <div className="text-sm font-medium">Drop APK here or click to browse</div>
              <div className="font-mono text-[10px] text-zinc-500">APK → dex → smali · apktool 2.9.3 · OpenJDK 17</div>
              {file && (
                <div className="mt-1 rounded border border-emerald-500/30 bg-emerald-500/8 px-2 py-1 font-mono text-[11px] text-emerald-300">
                  {file.name} · {fmtBytes(file.size)}
                </div>
              )}
            </div>
            <div className="rounded-lg border border-zinc-800/80 bg-black/20 p-3">
              <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Pipeline profiles</div>
              <div className="mt-2 grid gap-2 sm:grid-cols-3">
                {PROFILES.map((p) => (
                  <button
                    key={p.id}
                    onClick={() => setProfile(p.id)}
                    className={cn(
                      "rounded-md border px-2 py-2 text-left transition-all",
                      profile === p.id
                        ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-300 panel-glow"
                        : "border-zinc-800 bg-black/25 text-zinc-400 hover:border-zinc-600",
                    )}
                  >
                    <div className="font-mono text-[11px] font-bold uppercase">{p.label}</div>
                    <div className="mt-0.5 text-[9px] leading-snug text-muted-foreground">{p.detail}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-3">
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="flex cursor-pointer items-start gap-2 rounded-md border border-zinc-800 bg-black/25 p-2.5">
                  <input
                    type="checkbox"
                    checked={skipDynamic}
                    onChange={(e) => setSkipDynamic(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-emerald-500"
                  />
                  <span>
                    <span className="block text-xs font-medium">Static only</span>
                    <span className="block text-[10px] leading-snug text-muted-foreground">Skip emulator + Frida (skip_dynamic)</span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 rounded-md border border-zinc-800 bg-black/25 p-2.5">
                  <input
                    type="checkbox"
                    checked={skipReview}
                    onChange={(e) => setSkipReview(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-emerald-500"
                  />
                  <span>
                    <span className="block text-xs font-medium">Skip review</span>
                    <span className="block text-[10px] leading-snug text-muted-foreground">Auto-approve discovered actions</span>
                  </span>
                </label>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Device serial (optional)</label>
                  <Input
                    value={deviceSerial}
                    onChange={(e) => setDeviceSerial(e.target.value)}
                    placeholder="auto (live Aether phone)"
                    className="h-9 border-zinc-800 bg-black/40 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Vision model (optional)</label>
                  <Input
                    value={visionModel}
                    onChange={(e) => setVisionModel(e.target.value)}
                    placeholder="auto"
                    className="h-9 border-zinc-800 bg-black/40 font-mono text-xs"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1.5 block font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Webhook URL (optional)</label>
                <Input
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder="https://example.com/pipeline-hook"
                  className="h-9 border-zinc-800 bg-black/40 font-mono text-xs"
                />
              </div>
            </div>
            <Button onClick={() => void submit()} disabled={submitting || !file} className="h-10 w-full bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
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
          <JobCard
            key={job.id}
            job={job}
            expanded={expanded === job.id}
            onToggle={() => setExpanded(expanded === job.id ? null : job.id)}
            onNavigate={onNavigate}
            live={transport === "live"}
            logText={jobLogs[job.id]}
            result={jobResults[job.id]}
            resultLoading={resultLoading === job.id}
            verify={job.skillId ? verifyState[job.skillId] : undefined}
            onVerify={verifySkillById}
            onLoadResult={loadResult}
            onOpenMcp={openMcpForJob}
          />
        ))}
      </div>

      {/* Compiled runtime skills panel */}
      <div className="rounded-xl border border-zinc-800/80 bg-card/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Sparkles className="h-4 w-4 text-emerald-400" /> Compiled runtime skills
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">SKILL.md packages produced by profile AI-Chat SKILL.md or Both.</p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadSkills()}
              disabled={skillsLoading}
              className="h-8 border-zinc-800 bg-black/30 text-xs"
            >
              {skillsLoading ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
              Refresh
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onNavigate("skills")}
              className="h-8 border-emerald-500/30 bg-emerald-500/10 text-xs text-emerald-300 hover:bg-emerald-500/20"
            >
              Open Runtime Skills →
            </Button>
          </div>
        </div>
        {skillsLoading && skills.length === 0 ? (
          <div className="mt-3 flex h-16 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> loading skills…
          </div>
        ) : skills.length === 0 ? (
          <div className="mt-3 rounded-lg border border-dashed border-zinc-800 p-4 text-center text-xs text-muted-foreground">
            No compiled skills yet. Run a job with profile <span className="font-mono text-emerald-300">AI-Chat SKILL.md</span> or{" "}
            <span className="font-mono text-emerald-300">Both</span>.
          </div>
        ) : (
          <div className="mt-3 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {skills.map((skill) => (
              <div key={skill.skillId} className="rounded-lg border border-zinc-800 bg-black/25 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold">{skill.displayName}</span>
                  {skill.verifiedDynamically ? (
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                  ) : (
                    <span className="shrink-0 font-mono text-[9px] text-amber-400">static</span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                  {skill.skillId} · {skill.packageName}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <a
                    href={skillMarkdownUrl(skill.skillId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300 hover:bg-emerald-500/20"
                  >
                    <Download className="h-3 w-3" /> SKILL.md
                  </a>
                  <button
                    onClick={() => setMcpSkill(skill)}
                    className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-black/30 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-500"
                  >
                    <Terminal className="h-3 w-3" /> MCP
                  </button>
                  <button
                    onClick={() => void verifySkillById(skill.skillId)}
                    disabled={verifyState[skill.skillId]?.loading}
                    className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-black/30 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-500"
                  >
                    {verifyState[skill.skillId]?.loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldCheck className="h-3 w-3" />} Verify
                  </button>
                </div>
                {verifyState[skill.skillId]?.report && (
                  <div
                    className={cn(
                      "mt-2 rounded px-2 py-1 text-[10px]",
                      verifyState[skill.skillId].report!.ok ? "bg-emerald-500/10 text-emerald-300" : "bg-rose-500/10 text-rose-300",
                    )}
                  >
                    {verifyState[skill.skillId].report!.ok
                      ? "verified"
                      : `${verifyState[skill.skillId].report!.issues.length} issue(s)`}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <SkillMcpDialog
        skill={mcpSkill}
        onOpenChange={(open) => {
          if (!open) setMcpSkill(null);
        }}
        deviceSerial={deviceSerial || undefined}
      />
    </div>
  );
}

function JobCard({
  job,
  expanded,
  onToggle,
  onNavigate,
  live,
  logText,
  result,
  resultLoading,
  verify,
  onVerify,
  onLoadResult,
  onOpenMcp,
}: {
  job: JobDTO;
  expanded: boolean;
  onToggle: () => void;
  onNavigate: (v: string, appId?: string) => void;
  live: boolean;
  logText?: string;
  result?: JobResultDTO;
  resultLoading: boolean;
  verify?: VerifyState;
  onVerify: (skillId: string) => void;
  onLoadResult: (jobId: string) => void;
  onOpenMcp: (job: JobDTO) => void;
}) {
  const done = job.status === "done";
  const failed = job.status === "failed";
  const activeLayer = layerForStage(job.stage);
  const logSource = logText ?? (job.layerLogs ?? []).map((l) => `[${l.ts.slice(11, 19)}] ${l.level === "warn" ? "⚠" : "·"} ${l.msg}`).join("\n");

  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card/50 transition-colors", done ? "border-zinc-800" : failed ? "border-rose-500/40" : live ? "border-emerald-500/30" : "border-amber-500/30")}>
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className={cn("inline-flex h-6 items-center rounded border px-1.5 font-mono text-[10px] font-bold uppercase", job.mode === "static" ? "border-zinc-600 text-zinc-300" : "border-violet-500/40 text-violet-400")}>{job.mode}</span>
        {job.profile && (
          <span className="inline-flex h-6 items-center rounded border border-emerald-500/30 bg-emerald-500/8 px-1.5 font-mono text-[10px] uppercase text-emerald-300">{job.profile}</span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            <span className="truncate">{job.fileName || job.id}</span>
            {job.sizeBytes > 0 && <span className="font-mono text-[10px] text-zinc-500">{fmtBytes(job.sizeBytes)}</span>}
          </div>
          <div className="font-mono text-[10px] text-muted-foreground">
            {job.appName || "—"} · submitted {timeAgo(job.createdAt)}
            {job.skillId && <span className="ml-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-1 py-0.5 text-emerald-300">{job.skillId}</span>}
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
            <CheckCircle2 className="h-3.5 w-3.5" />
            {job.skillId ? "skill compiled" : `${job.actionsFound} actions`}
          </span>
        ) : failed ? (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-rose-400">
            <TriangleAlert className="h-3.5 w-3.5" /> failed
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

      {!done && !failed && (
        <div className="px-4 pb-3">
          <Progress value={job.progress} className="h-1.5 bg-zinc-800" />
          <div className="mt-2 flex flex-wrap gap-1.5">
            {LAYERS.map((l) => (
              <span
                key={l.id}
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider transition-colors duration-300",
                  activeLayer === l.id ? "bg-emerald-500/15 text-emerald-300" : "bg-zinc-800/60 text-zinc-500",
                )}
              >
                {l.id}
              </span>
            ))}
          </div>
        </div>
      )}

      {failed && job.error && (
        <div className="mx-4 mb-3 rounded border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-300">
          {job.error}
        </div>
      )}

      {done && (
        <div className="space-y-3 border-t border-zinc-800/70 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {job.skillId && (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 font-mono text-[10px] text-emerald-300">
                <FileText className="h-3 w-3" /> runtime skill · {job.skillId}
              </span>
            )}
            {job.verified && (
              <span className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 font-mono text-[10px] text-cyan-300">
                <ShieldCheck className="h-3 w-3" /> verified
              </span>
            )}
            {job.verifiedDynamically && (
              <span className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 font-mono text-[10px] text-cyan-300">
                <ShieldCheck className="h-3 w-3" /> dynamic verified
              </span>
            )}
            {job.aetherCaptureOk && (
              <span className="inline-flex items-center gap-1 rounded border border-violet-500/30 bg-violet-500/10 px-2 py-1 font-mono text-[10px] text-violet-300">
                <Radio className="h-3 w-3" /> live capture
              </span>
            )}
            {job.needsHuman && (
              <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 font-mono text-[10px] text-amber-300">
                <TriangleAlert className="h-3 w-3" /> needs human
              </span>
            )}
            {job.outputKind === "catalog" && (
              <span className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-black/30 px-2 py-1 font-mono text-[10px] text-zinc-300">
                <FileJson className="h-3 w-3" /> API catalog · {job.actionsFound} actions
              </span>
            )}
            {job.elapsedSeconds !== undefined && job.elapsedSeconds > 0 && (
              <span className="font-mono text-[10px] text-zinc-500">{job.elapsedSeconds.toFixed(1)}s</span>
            )}
          </div>

          {job.aetherCapture && (
            <div className="rounded border border-zinc-800 bg-black/30 px-3 py-2 text-[10px] text-zinc-400">
              <span className="font-mono uppercase tracking-widest text-zinc-500">Aether live capture</span>{" "}
              {job.aetherCapture.ok ? "ok" : "partial"} · {job.aetherCapture.device_serial || "no device"} ·{" "}
              {job.aetherCapture.frida_message_count ?? 0} Frida msgs · {job.aetherCapture.logcat_chars ?? 0} logcat chars ·{" "}
              {job.aetherCapture.ui_xml_chars ?? 0} UI chars
              {job.aetherCapture.warnings && job.aetherCapture.warnings.length > 0
                ? ` · ${job.aetherCapture.warnings.length} warning(s)`
                : ""}
            </div>
          )}

          {job.aetherCapture?.artifact_relpaths && Object.keys(job.aetherCapture.artifact_relpaths).length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">live capture artifacts</span>
              {Object.entries(job.aetherCapture.artifact_relpaths).map(([name, rel]) => (
                <a
                  key={name}
                  href={jobArtifactFileUrl(job.id, rel)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-black/30 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300 hover:border-emerald-500/40 hover:text-emerald-300"
                >
                  {name}
                </a>
              ))}
            </div>
          )}

          {job.warnings && job.warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 rounded border border-amber-500/30 bg-amber-500/5 py-2 pl-6 pr-3 text-[11px] text-amber-200">
              {job.warnings.map((warning, idx) => (
                <li key={idx}>{warning}</li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {job.skillId && (
              <>
                <a
                  href={skillMarkdownUrl(job.skillId)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
                >
                  <Download className="h-3.5 w-3.5" /> SKILL.md
                </a>
                <a
                  href={skillJsonUrl(job.skillId)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-black/30 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-500"
                >
                  <FileJson className="h-3.5 w-3.5" /> skill.json
                </a>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onVerify(job.skillId!)}
                  disabled={verify?.loading}
                  className="h-8 border-zinc-700 bg-black/30 text-xs"
                >
                  {verify?.loading ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />}
                  Verify
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenMcp(job)}
                  className="h-8 border-zinc-700 bg-black/30 text-xs"
                >
                  <Terminal className="mr-1.5 h-3.5 w-3.5" /> MCP setup
                </Button>
              </>
            )}
            <a
              href={jobArtifactUrl(job.id)}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-black/30 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-500"
            >
              <Download className="h-3.5 w-3.5" /> artifact ZIP
            </a>
            <a
              href={jobLogUrl(job.id)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-black/30 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-500"
            >
              <FileText className="h-3.5 w-3.5" /> job.log
            </a>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onLoadResult(job.id)}
              disabled={resultLoading}
              className="h-8 border-zinc-700 bg-black/30 text-xs"
            >
              {resultLoading ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <FileJson className="mr-1.5 h-3.5 w-3.5" />}
              {result ? "Refresh result" : "Result JSON"}
            </Button>
            {job.skillId && (
              <button onClick={() => onNavigate("skills")} className="text-xs font-medium text-emerald-400 hover:underline">
                open runtime skills →
              </button>
            )}
          </div>

          {verify?.error && (
            <div className="rounded border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-300">{verify.error}</div>
          )}
          {verify?.report && (
            <div
              className={cn(
                "rounded border px-3 py-2 text-xs",
                verify.report.ok
                  ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-200"
                  : "border-rose-500/30 bg-rose-500/5 text-rose-200",
              )}
            >
              <div className="flex items-center gap-1.5 font-medium">
                {verify.report.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <TriangleAlert className="h-3.5 w-3.5" />}
                {verify.report.ok ? "All required roles resolved" : "Verification issues"}
              </div>
              {Object.keys(verify.report.rolesResolved).length > 0 && (
                <div className="mt-1 font-mono text-[10px] text-zinc-400">
                  resolved: {Object.entries(verify.report.rolesResolved).map(([role, sel]) => `${role}=${sel}`).join(" · ")}
                </div>
              )}
              {verify.report.rolesMissing.length > 0 && (
                <div className="mt-1 font-mono text-[10px] text-rose-300">missing: {verify.report.rolesMissing.join(", ")}</div>
              )}
              {verify.report.issues.length > 0 && (
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px]">
                  {verify.report.issues.map((issue, idx) => (
                    <li key={idx}>{issue}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {result && <JsonBlock data={result} label="job result" maxHeight="20rem" />}
        </div>
      )}

      {expanded && (
        <div className="border-t border-zinc-800 bg-black/40 px-4 py-3">
          <CodeBlock code={logSource || "no logs yet…"} maxHeight="16rem" className="border-zinc-800/60" label="job.log" />
        </div>
      )}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { timeAgo } from "@/components/shadow/bits";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import type { TemplateCapabilities, TemplateParam, WorkflowStep } from "@/lib/templates/types";
import {
  AlarmClock, BellRing, Bot, Braces, CheckCircle2, ChevronDown, ChevronUp, ClipboardList,
  Clock, Coffee, Crosshair, Eye, Gauge, HeartPulse, KeyRound, Loader2, LogOut, Mail, MessageSquareText, MousePointerClick,
  Navigation, Newspaper, PackageSearch, Paperclip, PencilRuler, Plane, Play, RadioTower, Send, Share2, ShieldQuestion, Smartphone, Sparkles,
  Square, SquareStack, Terminal, Timer, TrendingUp, Waypoints, XCircle, Zap,
} from "lucide-react";

// ─── DTOs (mirror src/lib/templates/store.ts) ───────────────────────────────

interface TemplateDTO {
  id: string;
  slug: string;
  name: string;
  category: string;
  icon: string;
  accent: string;
  description: string;
  version: number;
  paramsSchema: TemplateParam[];
  defaultParams: Record<string, string | number | boolean>;
  steps: WorkflowStep[];
  capabilities: TemplateCapabilities;
  isBuiltIn: boolean;
  enabled: boolean;
  usageCount: number;
  runsTotal: number;
  runsSucceeded: number;
  runsFailed: number;
  lastRunAt: string | null;
  updatedAt: string;
}

interface StepLogLine {
  ts: number;
  level: string;
  msg: string;
}

interface RunStepDTO {
  id: string;
  index: number;
  key: string;
  name: string;
  kind: string;
  status: string;
  attempt: number;
  logs: StepLogLine[];
  error: string | null;
  durationMs: number | null;
}

interface RunDTO {
  id: string;
  templateId: string;
  templateSlug: string;
  templateName: string;
  templateAccent: string;
  trigger: string;
  status: string;
  params: Record<string, unknown>;
  progress: number;
  stepIndex: number;
  totalSteps: number;
  currentStepName: string;
  output: Record<string, unknown> | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastHeartbeatAt: string | null;
  createdAt: string;
  steps: RunStepDTO[];
}

interface ChatMsg {
  role: "user" | "assistant";
  content: string;
  applied?: boolean;
  errors?: string[];
}

// ─── Styling maps ────────────────────────────────────────────────────────────

const ACCENTS: Record<string, { text: string; border: string; bg: string; glow: string; dot: string }> = {
  emerald: { text: "text-emerald-300", border: "border-emerald-500/30", bg: "bg-emerald-500/10", glow: "hover:border-emerald-500/60", dot: "bg-emerald-400" },
  amber: { text: "text-amber-300", border: "border-amber-500/30", bg: "bg-amber-500/10", glow: "hover:border-amber-500/60", dot: "bg-amber-400" },
  lime: { text: "text-lime-300", border: "border-lime-500/30", bg: "bg-lime-500/10", glow: "hover:border-lime-500/60", dot: "bg-lime-400" },
  cyan: { text: "text-cyan-300", border: "border-cyan-500/30", bg: "bg-cyan-500/10", glow: "hover:border-cyan-500/60", dot: "bg-cyan-400" },
  fuchsia: { text: "text-fuchsia-300", border: "border-fuchsia-500/30", bg: "bg-fuchsia-500/10", glow: "hover:border-fuchsia-500/60", dot: "bg-fuchsia-400" },
  orange: { text: "text-orange-300", border: "border-orange-500/30", bg: "bg-orange-500/10", glow: "hover:border-orange-500/60", dot: "bg-orange-400" },
  rose: { text: "text-rose-300", border: "border-rose-500/30", bg: "bg-rose-500/10", glow: "hover:border-rose-500/60", dot: "bg-rose-400" },
  teal: { text: "text-teal-300", border: "border-teal-500/30", bg: "bg-teal-500/10", glow: "hover:border-teal-500/60", dot: "bg-teal-400" },
  sky: { text: "text-sky-300", border: "border-sky-500/30", bg: "bg-sky-500/10", glow: "hover:border-sky-500/60", dot: "bg-sky-400" },
  violet: { text: "text-violet-300", border: "border-violet-500/30", bg: "bg-violet-500/10", glow: "hover:border-violet-500/60", dot: "bg-violet-400" },
};

function accent(a: string) {
  return ACCENTS[a] ?? ACCENTS.emerald;
}

const STEP_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  open_app: Play, navigate: Navigation, login: KeyRound, type_text: PencilRuler, attach_file: Paperclip,
  send: Send, screenshot: Eye, wait_ai_response: Bot, ai_generate: Sparkles, extract_response: Braces,
  monitor: Radar, shell: Terminal, wait: Clock, condition: ShieldQuestion, alarm: BellRing, emit_api: RadioTower,
};

function Radar({ className }: { className?: string }) {
  return <Crosshair className={className} />;
}

const PLANE_STYLE: Record<string, string> = {
  device: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  ai: "border-violet-500/30 bg-violet-500/10 text-violet-300",
  control: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  output: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
};

const LOG_COLOR: Record<string, string> = {
  info: "text-zinc-400",
  warn: "text-amber-300",
  error: "text-red-400",
  ai: "text-violet-300",
  human: "text-fuchsia-300",
  device: "text-sky-300",
};

const RUN_STATUS: Record<string, { label: string; cls: string; dot: string }> = {
  queued: { label: "QUEUED", cls: "border-zinc-600 text-zinc-300 bg-zinc-800/50", dot: "bg-zinc-400" },
  running: { label: "RUNNING", cls: "border-cyan-500/40 text-cyan-300 bg-cyan-500/10", dot: "bg-cyan-400 animate-pulse" },
  succeeded: { label: "SUCCEEDED", cls: "border-emerald-500/40 text-emerald-300 bg-emerald-500/10", dot: "bg-emerald-400" },
  failed: { label: "FAILED", cls: "border-red-500/40 text-red-300 bg-red-500/10", dot: "bg-red-400" },
  cancelled: { label: "CANCELLED", cls: "border-amber-500/40 text-amber-300 bg-amber-500/10", dot: "bg-amber-400" },
};

const STEP_STATUS_DOT: Record<string, string> = {
  pending: "bg-zinc-600",
  running: "bg-cyan-400 animate-pulse",
  succeeded: "bg-emerald-400",
  failed: "bg-red-400",
  skipped: "bg-zinc-500",
  cancelled: "bg-amber-400",
};

function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

// ─── Capability display (short labels + on/off) ─────────────────────────────

const CAPS: { key: keyof TemplateCapabilities; short: string }[] = [
  { key: "adaptiveWait", short: "adaptive-waits" },
  { key: "robust", short: "robust" },
  { key: "fallbacks", short: "fallbacks" },
  { key: "efficiency", short: "efficient" },
  { key: "humanLike", short: "human-like" },
  { key: "humanLogic", short: "self-correct" },
  { key: "autonomousLoop", short: "auto-loop" },
];

// ─── Param field renderer ────────────────────────────────────────────────────

function ParamField({ param, value, onChange }: { param: TemplateParam; value: string | number | boolean; onChange: (v: string | number | boolean) => void }) {
  const id = `param-${param.key}`;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="flex items-center gap-2 text-xs font-medium text-zinc-300">
        {param.label}
        {param.required && <span className="text-rose-400">*</span>}
      </Label>
      {param.type === "text" && (
        <Textarea id={id} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} placeholder={param.placeholder} className="min-h-20 border-zinc-800 bg-black/40 font-mono text-xs" />
      )}
      {param.type === "string" && (
        <Input id={id} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} placeholder={param.placeholder} className="border-zinc-800 bg-black/40 font-mono text-xs" />
      )}
      {param.type === "secret" && (
        <Input id={id} type="password" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} placeholder={param.placeholder} className="border-zinc-800 bg-black/40 font-mono text-xs" />
      )}
      {param.type === "number" && (
        <Input id={id} type="number" value={value === "" ? "" : Number(value)} onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))} className="border-zinc-800 bg-black/40 font-mono text-xs" />
      )}
      {param.type === "boolean" && (
        <div className="flex items-center gap-2 pt-1">
          <Switch id={id} checked={value === true} onCheckedChange={(c) => onChange(c)} />
          <span className="font-mono text-[10px] text-zinc-500">{value === true ? "enabled" : "disabled"}</span>
        </div>
      )}
      {param.type === "select" && (
        <Select value={String(value ?? "")} onValueChange={(v) => onChange(v)}>
          <SelectTrigger id={id} className="border-zinc-800 bg-black/40 font-mono text-xs">
            <SelectValue placeholder="choose…" />
          </SelectTrigger>
          <SelectContent className="border-zinc-800 bg-zinc-950">
            {(param.options ?? []).map((o) => (
              <SelectItem key={o} value={o} className="font-mono text-xs">{o}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {param.help && <p className="text-[10px] leading-relaxed text-zinc-500">{param.help}</p>}
    </div>
  );
}

// ─── Steps tab (timeline + JSON editor) ──────────────────────────────────────

function StepsTab({ template, onPatch, readOnly }: { template: TemplateDTO; onPatch: (patch: Record<string, unknown>) => Promise<string[]>; readOnly: boolean }) {
  const [steps, setSteps] = useState<WorkflowStep[]>(template.steps);
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonText, setJsonText] = useState(() => JSON.stringify(template.steps, null, 2));
  const [saving, setSaving] = useState(false);
  const [openStep, setOpenStep] = useState<string | null>(null);

  const move = (idx: number, dir: -1 | 1) => {
    const next = [...steps];
    const j = idx + dir;
    if (j < 0 || j >= next.length) return;
    [next[idx], next[j]] = [next[j], next[idx]];
    setSteps(next);
  };

  const toggleEnabled = (idx: number) => {
    const next = [...steps];
    next[idx] = { ...next[idx], enabled: next[idx].enabled === false };
    setSteps(next);
  };

  const save = async () => {
    setSaving(true);
    try {
      const parsed = jsonMode ? JSON.parse(jsonText) : steps;
      const errors = await onPatch({ steps: parsed });
      if (errors.length === 0) toast({ title: "Steps saved", description: `${(parsed as WorkflowStep[]).length} steps persisted (v${template.version + 1})` });
      else toast({ title: "Validation failed", description: errors.slice(0, 3).join(" · "), variant: "destructive" });
    } catch (e) {
      toast({ title: "Invalid JSON", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const dirty = JSON.stringify(steps) !== JSON.stringify(template.steps) || (jsonMode && jsonText !== JSON.stringify(template.steps, null, 2));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
          <Waypoints className="h-3.5 w-3.5" /> execution chain · {steps.length} steps
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="h-7 border-zinc-800 font-mono text-[10px]" onClick={() => setJsonMode((v) => !v)} aria-label="Toggle JSON editor mode">
            <Braces className="mr-1 h-3 w-3" /> {jsonMode ? "visual" : "json mode"}
          </Button>
          {!readOnly && (
            <Button size="sm" className="h-7 bg-emerald-600 font-mono text-[10px] hover:bg-emerald-500" disabled={!dirty || saving} onClick={save}>
              {saving ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <CheckCircle2 className="mr-1 h-3 w-3" />} save
            </Button>
          )}
        </div>
      </div>

      {jsonMode ? (
        <Textarea
          value={jsonText}
          onChange={(e) => setJsonText(e.target.value)}
          className="min-h-[320px] border-zinc-800 bg-black/50 font-mono text-[11px] leading-relaxed"
          spellCheck={false}
          aria-label="Steps JSON editor"
        />
      ) : (
        <div className="space-y-1.5">
          {steps.map((step, idx) => {
            const Icon = STEP_ICON[step.kind] ?? SquareStack;
            const isOpen = openStep === step.key;
            return (
              <div key={step.key} className={cn("rounded-lg border bg-black/25", step.enabled === false ? "border-zinc-800/60 opacity-55" : "border-zinc-800")}>
                <button className="flex w-full items-center gap-2.5 px-3 py-2 text-left" onClick={() => setOpenStep(isOpen ? null : step.key)} aria-expanded={isOpen}>
                  <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STEP_STATUS_DOT[step.enabled === false ? "skipped" : "pending"])} />
                  <Icon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                  <span className="min-w-0 flex-1 truncate text-xs text-zinc-200">{step.name}</span>
                  <span className={cn("hidden shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9px] sm:inline", PLANE_STYLE[step.kind.split("_")[0] === "wait" || step.kind.startsWith("ai") || step.kind === "extract_response" ? "ai" : step.kind === "monitor" || step.kind === "shell" || step.kind === "wait" || step.kind === "condition" ? "control" : step.kind === "alarm" || step.kind === "emit_api" ? "output" : "device"])}>
                    {step.kind}
                  </span>
                  <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-zinc-600 transition-transform", isOpen && "rotate-180")} />
                </button>
                {isOpen && (
                  <div className="border-t border-zinc-800/70 px-3 py-2.5">
                    {step.description && <p className="mb-2 text-[11px] leading-relaxed text-zinc-400">{step.description}</p>}
                    <div className="grid grid-cols-2 gap-2 font-mono text-[10px] sm:grid-cols-4">
                      <div className="rounded border border-zinc-800 bg-black/30 p-1.5">
                        <span className="text-zinc-600">timeout</span>
                        <div className="text-zinc-300">{step.timeoutMs ? `${Math.round(step.timeoutMs / 1000)}s` : "kind default"}</div>
                      </div>
                      <div className="rounded border border-zinc-800 bg-black/30 p-1.5">
                        <span className="text-zinc-600">retry</span>
                        <div className="text-zinc-300">{step.retry ? `${step.retry.maxAttempts}× ${step.retry.backoffMs}ms×${step.retry.backoffMultiplier}` : "capability default"}</div>
                      </div>
                      <div className="rounded border border-zinc-800 bg-black/30 p-1.5">
                        <span className="text-zinc-600">fallback</span>
                        <div className="text-zinc-300">{step.fallback ? step.fallback.kind : "—"}</div>
                      </div>
                      <div className="rounded border border-zinc-800 bg-black/30 p-1.5">
                        <span className="text-zinc-600">humanize</span>
                        <div className="text-zinc-300">{step.humanize?.enabled === false ? "off" : "on"}</div>
                      </div>
                    </div>
                    <details className="mt-2">
                      <summary className="cursor-pointer font-mono text-[10px] text-zinc-600 hover:text-zinc-400">config json</summary>
                      <pre className="mt-1 max-h-32 overflow-auto rounded border border-zinc-800 bg-black/40 p-2 font-mono text-[10px] text-zinc-400">{JSON.stringify(step.config, null, 2)}</pre>
                    </details>
                    {!readOnly && (
                      <div className="mt-2 flex items-center gap-2">
                        <Button variant="outline" size="sm" className="h-6 border-zinc-800 px-2 font-mono text-[10px]" onClick={() => move(idx, -1)} disabled={idx === 0} aria-label="Move step up"><ChevronUp className="h-3 w-3" /></Button>
                        <Button variant="outline" size="sm" className="h-6 border-zinc-800 px-2 font-mono text-[10px]" onClick={() => move(idx, 1)} disabled={idx === steps.length - 1} aria-label="Move step down"><ChevronDown className="h-3 w-3" /></Button>
                        <div className="flex items-center gap-1.5">
                          <Switch checked={step.enabled !== false} onCheckedChange={() => toggleEnabled(idx)} aria-label="Enable or disable step" />
                          <span className="font-mono text-[10px] text-zinc-500">{step.enabled !== false ? "enabled" : "disabled"}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Params tab ──────────────────────────────────────────────────────────────

function ParamsTab({ template, values, onChange }: { template: TemplateDTO; values: Record<string, string | number | boolean>; onChange: (k: string, v: string | number | boolean) => void }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {template.paramsSchema.map((p) => (
        <ParamField key={p.key} param={p} value={values[p.key] ?? p.default ?? ""} onChange={(v) => onChange(p.key, v)} />
      ))}
      {template.paramsSchema.length === 0 && <p className="text-xs text-zinc-500">This template has no configurable parameters.</p>}
    </div>
  );
}

// ─── Capabilities tab ────────────────────────────────────────────────────────

function CapabilitiesTab({ capabilities, onToggle }: { capabilities: TemplateCapabilities; onToggle: (k: keyof TemplateCapabilities) => void }) {
  const CAP_DESCRIPTIONS: Record<keyof TemplateCapabilities, string> = {
    adaptiveWait: "Expect-loading times and sleeps adapt to the observed pace of the workflow instead of fixed guesses.",
    robust: "Every step is isolated; transient failures are retried with exponential backoff and never crash the run.",
    fallbacks: "When the primary path fails, a configured alternate path is attempted automatically.",
    efficiency: "Sessions are reused (login once), redundant steps skipped and quiet monitors back off exponentially.",
    humanLike: "Gaussian jitter, hesitations, realistic typing errors (with corrections) and randomized timeouts.",
    humanLogic: "On failure the model reasons over the mistake and proposes a corrected path — like a human would.",
    autonomousLoop: "The workflow keeps operating and self-heals around failures until its goal is met, unless disabled.",
  };
  return (
    <div className="space-y-2">
      {(Object.keys(capabilities) as (keyof TemplateCapabilities)[]).map((k) => (
        <div key={k} className="flex items-start justify-between gap-3 rounded-lg border border-zinc-800 bg-black/25 px-3 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
              <Gauge className="h-3.5 w-3.5 text-emerald-400" /> {k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase())}
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">{CAP_DESCRIPTIONS[k]}</p>
          </div>
          <Switch checked={capabilities[k]} onCheckedChange={() => onToggle(k)} aria-label={`Toggle ${k} capability`} />
        </div>
      ))}
    </div>
  );
}

// ─── AI chat customize tab ───────────────────────────────────────────────────

function ChatTab({ template }: { template: TemplateDTO }) {
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMessages([]);
    setInput("");
  }, [template.id]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages.length, busy]);

  const send = async () => {
    const msg = input.trim();
    if (!msg || busy) return;
    setInput("");
    setMessages((m) => [...m, { role: "user", content: msg }]);
    setBusy(true);
    try {
      const res = await fetch(`/api/templates/${template.id}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: msg, history: messages.slice(-8).map((m) => ({ role: m.role, content: m.content })) }),
      });
      const data = (await res.json()) as { reply?: string; applied?: boolean; errors?: string[]; error?: string; detail?: string };
      if (!res.ok) {
        setMessages((m) => [...m, { role: "assistant", content: `⚠ ${data.error ?? "chat failed"}: ${data.detail ?? ""}` }]);
      } else {
        setMessages((m) => [...m, { role: "assistant", content: data.reply ?? "(no reply)", applied: data.applied, errors: data.errors }]);
      }
    } catch (e) {
      setMessages((m) => [...m, { role: "assistant", content: `⚠ network error: ${e instanceof Error ? e.message : String(e)}` }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-[380px] flex-col gap-2">
      <div ref={listRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto rounded-lg border border-zinc-800 bg-black/30 p-3">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <MessageSquareText className="h-6 w-6 text-zinc-700" />
            <p className="max-w-xs text-[11px] leading-relaxed text-zinc-500">
              Describe changes in plain language — the model edits the template&apos;s steps, params and capabilities for you.
              <br />
              <span className="text-zinc-600">e.g. &quot;make the AI timeout 2 hours and disable typos when typing&quot;</span>
            </p>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={cn("max-w-[85%] rounded-lg px-3 py-2 text-xs leading-relaxed", m.role === "user" ? "ml-auto bg-emerald-600/20 text-emerald-100" : "bg-zinc-800/60 text-zinc-200")}>
            <p className="whitespace-pre-wrap">{m.content}</p>
            {m.applied !== undefined && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {m.applied ? (
                  <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[9px] text-emerald-300"><CheckCircle2 className="h-2.5 w-2.5" /> patch applied</span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400"><XCircle className="h-2.5 w-2.5" /> no change</span>
                )}
                {m.errors && m.errors.length > 0 && <span className="font-mono text-[9px] text-amber-400">{m.errors.slice(0, 2).join(" · ")}</span>}
              </div>
            )}
          </div>
        ))}
        {busy && (
          <div className="flex items-center gap-2 rounded-lg bg-zinc-800/60 px-3 py-2 text-xs text-zinc-400">
            <Loader2 className="h-3 w-3 animate-spin" /> the model is editing the template (genuinely thinking — this takes as long as it takes)…
          </div>
        )}
      </div>
      <div className="flex gap-2">
        <Input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="e.g. only watch senders on @corp.com and make the alarm fire after 2 minutes"
          className="border-zinc-800 bg-black/40 font-mono text-xs"
          disabled={busy}
          aria-label="Customization message"
        />
        <Button onClick={() => void send()} disabled={busy || !input.trim()} className="shrink-0 bg-emerald-600 hover:bg-emerald-500" aria-label="Send customization message">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}

// ─── Live run console ────────────────────────────────────────────────────────

function LiveConsole({
  run,
  liveLogs,
  aiText,
  elapsed,
  heartbeatAge,
  stopping,
  onStop,
  onWatchOnPhone,
}: {
  run: RunDTO;
  liveLogs: Record<number, StepLogLine[]>;
  aiText: string;
  elapsed: number;
  heartbeatAge: number | null;
  stopping: boolean;
  onStop: () => void;
  onWatchOnPhone?: () => void;
}) {
  const consoleRef = useRef<HTMLDivElement>(null);
  const st = RUN_STATUS[run.status] ?? RUN_STATUS.queued;
  const isTerminal = run.status === "succeeded" || run.status === "failed" || run.status === "cancelled";
  const [showAlarms, setShowAlarms] = useState<string[]>([]);

  // Auto-scroll the log tail.
  useEffect(() => {
    consoleRef.current?.scrollTo({ top: consoleRef.current.scrollHeight, behavior: "smooth" });
  }, [liveLogs, aiText]);

  return (
    <section className="rounded-xl border border-cyan-500/25 bg-gradient-to-b from-cyan-500/[0.04] to-transparent" aria-label="Live run console">
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/70 px-4 py-3">
        <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold", st.cls)}>
          <span className={cn("h-1.5 w-1.5 rounded-full", st.dot)} />
          {st.label}
        </span>
        <div className="min-w-0">
          <div className="truncate text-sm font-bold text-zinc-100">{run.templateName}</div>
          <div className="font-mono text-[10px] text-zinc-500">
            {run.currentStepName ? `step ${run.stepIndex + 1}/${run.totalSteps} · ${run.currentStepName}` : `${run.totalSteps} steps`} · {formatDuration(elapsed)}
            {heartbeatAge !== null && !isTerminal && <span className={cn("ml-2", heartbeatAge < 25 ? "text-emerald-400" : "text-amber-400")}>♥ {heartbeatAge.toFixed(0)}s ago</span>}
          </div>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {onWatchOnPhone && (
            <Button
              size="sm"
              variant="outline"
              onClick={onWatchOnPhone}
              className="h-7 border-violet-500/40 font-mono text-[10px] text-violet-300 hover:bg-violet-500/10 hover:text-violet-200"
              aria-label="Watch this run on the virtual phone"
              title="Every device action of this run is performed live on the Real Phone"
            >
              <Smartphone className="mr-1 h-3 w-3" /> WATCH ON PHONE
            </Button>
          )}
          {!isTerminal && (
            <Button
              size="sm"
              variant="outline"
              onClick={onStop}
              disabled={stopping}
              className="h-7 border-red-500/40 font-mono text-[10px] text-red-300 hover:bg-red-500/10 hover:text-red-200"
              aria-label="Stop the running workflow"
            >
              {stopping ? (<><Loader2 className="mr-1 h-3 w-3 animate-spin" /> STOPPING…</>) : (<><Square className="mr-1 h-3 w-3" /> STOP</>)}
            </Button>
          )}
        </div>
      </div>

      {/* progress */}
      <div className="px-4 pt-3">
        <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-valuenow={Math.round(run.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <div className={cn("h-full rounded-full transition-all duration-700", run.status === "failed" ? "bg-red-500" : run.status === "succeeded" ? "bg-emerald-500" : "bg-cyan-500")} style={{ width: `${Math.max(3, Math.round((isTerminal ? 1 : run.progress) * 100))}%` }} />
        </div>
      </div>

      {/* step chips */}
      <div className="flex flex-wrap gap-1.5 px-4 pt-3">
        {run.steps.map((s) => (
          <span key={s.id} className={cn("inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px]", s.status === "running" ? "border-cyan-500/50 bg-cyan-500/10 text-cyan-200" : s.status === "succeeded" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" : s.status === "failed" ? "border-red-500/40 bg-red-500/10 text-red-300" : "border-zinc-800 bg-black/30 text-zinc-500")} title={`${s.name}${s.error ? ` — ${s.error}` : ""}${s.durationMs ? ` · ${formatDuration(s.durationMs)}` : ""}`}>
            <span className={cn("h-1 w-1 rounded-full", STEP_STATUS_DOT[s.status] ?? "bg-zinc-600")} />
            {s.index + 1}. {s.name.length > 22 ? `${s.name.slice(0, 22)}…` : s.name}
          </span>
        ))}
      </div>

      {/* log stream */}
      <div ref={consoleRef} className="mt-3 max-h-64 min-h-28 overflow-y-auto border-t border-zinc-800/70 bg-black/40 px-4 py-3 font-mono text-[10px] leading-relaxed" aria-live="polite" aria-label="Run log stream">
        {run.steps.flatMap((s) => (liveLogs[s.index] ?? s.logs ?? []).map((l, li) => (
          <div key={`${s.index}-${li}`} className="flex gap-2">
            <span className="shrink-0 text-zinc-700">{new Date(l.ts).toLocaleTimeString([], { hour12: false })}</span>
            <span className={cn("shrink-0", LOG_COLOR[l.level] ?? "text-zinc-400")}>{l.level.padEnd(6)}</span>
            <span className="text-zinc-300">{l.msg}</span>
          </div>
        )))}
        {aiText && (
          <div className="mt-2 whitespace-pre-wrap rounded border border-violet-500/25 bg-violet-500/5 p-2 text-violet-200" aria-label="Streaming AI output">
            <span className="mb-1 block font-mono text-[9px] uppercase tracking-widest text-violet-400">live ai output</span>
            {aiText}
            <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-violet-400" />
          </div>
        )}
        {run.status === "failed" && run.error && (
          <div className="mt-2 rounded border border-red-500/30 bg-red-500/10 p-2 text-red-300">✗ {run.error}</div>
        )}
        {run.status === "cancelled" && (
          <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-amber-300">■ run cancelled — terminal state reached cleanly</div>
        )}
        {run.status === "succeeded" && run.output !== null && (
          <details className="mt-2 rounded border border-emerald-500/30 bg-emerald-500/5 p-2" open>
            <summary className="cursor-pointer font-mono text-[9px] uppercase tracking-widest text-emerald-400">run output (artifact)</summary>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-[10px] text-emerald-100/80">{JSON.stringify(run.output, null, 2).slice(0, 4000)}</pre>
          </details>
        )}
      </div>
      {showAlarms.length > 0 && (
        <div className="border-t border-amber-500/30 bg-amber-500/10 px-4 py-2">
          {showAlarms.map((label, i) => (
            <div key={i} className="flex items-center gap-2 font-mono text-[10px] text-amber-300">
              <AlarmClock className="h-3 w-3" /> ALARM: {label}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ─── Main view ───────────────────────────────────────────────────────────────

export function TemplatesView({ onNavigate }: { onNavigate?: (view: string) => void }) {
  const [templates, setTemplates] = useState<TemplateDTO[]>([]);
  const [runs, setRuns] = useState<RunDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<TemplateDTO | null>(null);
  const [detailTab, setDetailTab] = useState("steps");
  const [paramValues, setParamValues] = useState<Record<string, string | number | boolean>>({});
  const [draftCaps, setDraftCaps] = useState<TemplateCapabilities | null>(null);
  const [starting, setStarting] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<RunDTO | null>(null);
  const [liveLogs, setLiveLogs] = useState<Record<number, StepLogLine[]>>({});
  const [aiText, setAiText] = useState("");
  const [, setTick] = useState(0);
  const [heartbeatAt, setHeartbeatAt] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [sseLive, setSseLive] = useState(false);
  const sseOkRef = useRef(false);
  const runIdRef = useRef<string | null>(null);

  const loadTemplates = useCallback(() => {
    fetch("/api/templates")
      .then((r) => r.json())
      .then((d: { templates?: TemplateDTO[] }) => {
        setTemplates(d.templates ?? []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const loadRuns = useCallback(() => {
    fetch("/api/runs?limit=12")
      .then((r) => r.json())
      .then((d: { runs?: RunDTO[] }) => {
        setRuns(d.runs ?? []);
        // Adopt an in-flight run after reload.
        const live = (d.runs ?? []).find((r) => r.status === "running" || r.status === "queued");
        if (live && runIdRef.current === null) {
          runIdRef.current = live.id;
          setActiveRunId(live.id);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadTemplates();
    loadRuns();
  }, [loadTemplates, loadRuns]);

  // 1s elapsed ticker while a run is active.
  useEffect(() => {
    if (!activeRunId) return;
    const iv = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(iv);
  }, [activeRunId]);

  const elapsed =
    activeRunId && activeRun?.startedAt
      ? Math.max(0, Date.now() - new Date(activeRun.startedAt).getTime())
      : 0;

  // SSE live tail + polling fallback.
  useEffect(() => {
    if (!activeRunId) return;
    sseOkRef.current = false;
    const es = new EventSource(`/api/runs/${activeRunId}/stream`);
    let poll: ReturnType<typeof setInterval> | null = null;

    const startFallbackPoll = () => {
      if (poll) return;
      poll = setInterval(() => {
        fetch(`/api/runs/${activeRunId}`)
          .then((r) => r.json())
          .then((d: { run?: RunDTO }) => {
            if (d.run) {
              setActiveRun(d.run);
              if (d.run.status !== "running" && d.run.status !== "queued") onTerminal(d.run);
            }
          })
          .catch(() => {});
      }, 3000);
    };

    const onTerminal = (finalRun: RunDTO) => {
      setActiveRun(finalRun);
      setStopping(false);
      loadRuns();
      loadTemplates();
      if (finalRun.status === "succeeded") toast({ title: "Run completed", description: `${finalRun.templateName} finished successfully in ${formatDuration(elapsed)}` });
      else if (finalRun.status === "failed") toast({ title: "Run failed", description: finalRun.error ?? "unknown error", variant: "destructive" });
      else if (finalRun.status === "cancelled") toast({ title: "Run cancelled", description: "Terminal state reached cleanly." });
      // Detach after a short grace period so the UI shows the final state.
      setTimeout(() => {
        runIdRef.current = null;
        setActiveRunId(null);
        setLiveLogs({});
        setAiText("");
      }, 4000);
    };

    es.addEventListener("state", (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { run: RunDTO };
      setActiveRun(data.run);
      const logs: Record<number, StepLogLine[]> = {};
      for (const s of data.run.steps) logs[s.index] = s.logs;
      setLiveLogs(logs);
    });
    es.addEventListener("step_started", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { runId: string; index: number; name: string; kind: string };
      setLiveLogs((prev) => ({ ...prev, [e.index]: [...(prev[e.index] ?? []), { ts: Date.now(), level: "info", msg: `▶ ${e.name} (${e.kind})` }] }));
      setAiText("");
    });
    es.addEventListener("step_log", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { index: number; line: StepLogLine };
      setLiveLogs((prev) => {
        const arr = [...(prev[e.index] ?? []), e.line];
        return { ...prev, [e.index]: arr.slice(-160) };
      });
    });
    es.addEventListener("ai_delta", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { text: string };
      setAiText((t) => (t.length > 20_000 ? t.slice(-10_000) : t) + e.text);
    });
    es.addEventListener("run_progress", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { progress: number; currentStepName: string };
      setActiveRun((r) => (r ? { ...r, progress: e.progress, currentStepName: e.currentStepName } : r));
    });
    es.addEventListener("run_heartbeat", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { at: number };
      setHeartbeatAt(e.at);
    });
    es.addEventListener("alarm", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { label: string; severity: string };
      toast({ title: `⏰ ALARM: ${e.label}`, description: `severity ${e.severity}`, variant: e.severity === "high" ? "destructive" : "default" });
    });
    es.addEventListener("run_completed", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { runId: string; status: string; error?: string };
      es.close();
      if (poll) clearInterval(poll);
      // Refresh the authoritative final state from the API.
      fetch(`/api/runs/${e.runId}`)
        .then((r) => r.json())
        .then((d: { run?: RunDTO }) => {
          if (d.run) onTerminal(d.run);
        })
        .catch(() => {});
    });
    es.onerror = () => {
      setSseLive(false);
      if (!sseOkRef.current) startFallbackPoll();
    };
    es.onopen = () => {
      setSseLive(true);
      sseOkRef.current = true;
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
    };

    return () => {
      es.close();
      if (poll) clearInterval(poll);
      setSseLive(false);
    };
  }, [activeRunId]);

  const openDetail = (t: TemplateDTO) => {
    setDetail(t);
    setDetailTab("steps");
    setParamValues({ ...t.defaultParams });
    setDraftCaps({ ...t.capabilities });
  };

  const patchTemplate = useCallback(
    async (patch: Record<string, unknown>): Promise<string[]> => {
      if (!detail) return ["no template selected"];
      try {
        const res = await fetch(`/api/templates/${detail.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = (await res.json()) as { template?: TemplateDTO; errors?: string[]; error?: string };
        if (!res.ok) return data.errors ?? [data.error ?? "patch failed"];
        if (data.template) {
          setDetail(data.template);
          setDraftCaps({ ...data.template.capabilities });
          setParamValues({ ...data.template.defaultParams });
          loadTemplates();
        }
        return [];
      } catch (e) {
        return [e instanceof Error ? e.message : String(e)];
      }
    },
    [detail, loadTemplates],
  );

  const startRun = async () => {
    if (!detail) return;
    setStarting(true);
    try {
      const res = await fetch(`/api/templates/${detail.id}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ params: paramValues, trigger: "manual" }),
      });
      const data = (await res.json()) as { runId?: string; queued?: boolean; error?: string; errors?: string[] };
      if (!res.ok || !data.runId) {
        toast({ title: "Run rejected", description: (data.errors ?? [data.error]).join(" · "), variant: "destructive" });
        return;
      }
      toast({ title: data.queued ? "Run queued" : "Run started", description: `${detail.name} — live console is now streaming (runs take real time: AI replies, monitors, humanized pacing).` });
      setDetail(null);
      runIdRef.current = data.runId;
      setActiveRunId(data.runId);
      setActiveRun(null);
      setLiveLogs({});
      setAiText("");
      loadRuns();
    } finally {
      setStarting(false);
    }
  };

  const stopRun = async () => {
    if (!activeRunId) return;
    setStopping(true);
    try {
      await fetch(`/api/runs/${activeRunId}`, { method: "DELETE" });
      // Terminal state arrives via SSE run_completed (or the poll fallback).
    } catch {
      setStopping(false);
      toast({ title: "Stop failed", description: "Network error — try again.", variant: "destructive" });
    }
  };

  const totalRuns = useMemo(() => templates.reduce((a, t) => a + t.runsTotal, 0), [templates]);
  const succeededRuns = useMemo(() => templates.reduce((a, t) => a + t.runsSucceeded, 0), [templates]);

  return (
    <div className="space-y-6">
      {/* header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight">
            <Zap className="h-5 w-5 text-emerald-400" /> Workflow Templates
          </h1>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-zinc-500">
            10 production-blueprints for real device automation. Customize via the AI chat or the editor, run them live —
            every run executes genuinely: AI replies are awaited in full (minutes to hours), monitors run their real
            budgets, and typing happens at human pace.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
          <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-300">{templates.length} templates</span>
          <span className="rounded-full border border-zinc-700 bg-black/30 px-2.5 py-1 text-zinc-400">{totalRuns} runs · {succeededRuns} ok</span>
          {sseLive && activeRunId && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-cyan-300">
              <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-cyan-400" /> live
            </span>
          )}
        </div>
      </div>

      {/* live console */}
      {activeRun && <LiveConsole run={activeRun} liveLogs={liveLogs} aiText={aiText} elapsed={elapsed} heartbeatAge={heartbeatAt !== null ? (Date.now() - heartbeatAt) / 1000 : null} stopping={stopping} onStop={() => void stopRun()} onWatchOnPhone={onNavigate ? () => onNavigate("phone") : undefined} />}

      {/* template grid */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {loading &&
          Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-44 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900/40" />)}
        {!loading &&
          templates.map((t) => {
            const a = accent(t.accent);
            const Icon = t.icon === "Bot" ? Bot : t.icon === "Mail" ? Mail : t.icon === "Terminal" ? Terminal : t.icon === "TrendingUp" ? TrendingUp : t.icon === "Share2" ? Share2 : t.icon === "ClipboardList" ? ClipboardList : t.icon === "PackageSearch" ? PackageSearch : t.icon === "HeartPulse" ? HeartPulse : t.icon === "Newspaper" ? Newspaper : Plane;
            return (
              <button
                key={t.id}
                onClick={() => openDetail(t)}
                className={cn(
                  "group relative flex flex-col rounded-xl border bg-card/50 p-4 text-left transition-all hover:bg-card",
                  a.border,
                  a.glow,
                  t.enabled === false && "opacity-55",
                )}
                aria-label={`Open template ${t.name}`}
              >
                <div className="flex items-start gap-3">
                  <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border", a.border, a.bg)}>
                    <Icon className={cn("h-4.5 w-4.5 h-[18px] w-[18px]", a.text)} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h3 className="truncate text-sm font-bold text-zinc-100">{t.name}</h3>
                      {t.version > 1 && <span className="shrink-0 rounded border border-zinc-700 px-1 font-mono text-[8px] text-zinc-500">v{t.version}</span>}
                    </div>
                    <div className="mt-0.5 font-mono text-[9px] uppercase tracking-widest text-zinc-600">{t.category} · {t.steps.length} steps</div>
                  </div>
                </div>
                <p className="mt-2.5 line-clamp-3 text-[11px] leading-relaxed text-zinc-400">{t.description}</p>
                <div className="mt-3 flex flex-wrap gap-1">
                  {CAPS.filter((c) => t.capabilities[c.key]).map((c) => (
                    <span key={c.key} className="rounded border border-zinc-800 bg-black/30 px-1 py-0.5 font-mono text-[8px] text-zinc-500">{c.short}</span>
                  ))}
                </div>
                <div className="mt-3 flex items-center justify-between border-t border-zinc-800/60 pt-2.5 font-mono text-[9px] text-zinc-600">
                  <span>{t.runsTotal} runs{t.runsSucceeded > 0 ? ` · ${t.runsSucceeded}✓` : ""}{t.runsFailed > 0 ? ` · ${t.runsFailed}✗` : ""}</span>
                  <span>{t.lastRunAt ? timeAgo(t.lastRunAt) : "never run"}</span>
                </div>
              </button>
            );
          })}
      </div>

      {/* run history */}
      <section aria-label="Run history">
        <h2 className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
          <Clock className="h-3.5 w-3.5" /> recent runs
        </h2>
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <div className="max-h-80 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-zinc-900/95 font-mono text-[9px] uppercase tracking-widest text-zinc-500 backdrop-blur">
                <tr>
                  <th className="px-3 py-2 font-medium">template</th>
                  <th className="hidden px-3 py-2 font-medium sm:table-cell">trigger</th>
                  <th className="px-3 py-2 font-medium">status</th>
                  <th className="hidden px-3 py-2 font-medium md:table-cell">steps</th>
                  <th className="px-3 py-2 font-medium">duration</th>
                  <th className="hidden px-3 py-2 font-medium sm:table-cell">started</th>
                </tr>
              </thead>
              <tbody>
                {runs.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-[11px] text-zinc-600">No runs yet — open a template and hit Run.</td></tr>
                )}
                {runs.map((r) => {
                  const st = RUN_STATUS[r.status] ?? RUN_STATUS.queued;
                  const dur = r.startedAt ? (r.finishedAt ? new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime() : Date.now() - new Date(r.startedAt).getTime()) : null;
                  return (
                    <tr key={r.id} className="border-t border-zinc-800/60 hover:bg-white/[0.02]">
                      <td className="max-w-[180px] truncate px-3 py-2 text-zinc-200">{r.templateName}</td>
                      <td className="hidden px-3 py-2 font-mono text-[10px] text-zinc-500 sm:table-cell">{r.trigger}</td>
                      <td className="px-3 py-2">
                        <span className={cn("inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px]", st.cls)}>
                          <span className={cn("h-1 w-1 rounded-full", st.dot)} /> {st.label}
                        </span>
                      </td>
                      <td className="hidden px-3 py-2 font-mono text-[10px] text-zinc-500 md:table-cell">{r.stepIndex + (r.status === "running" ? 1 : 0)}/{r.totalSteps}</td>
                      <td className="px-3 py-2 font-mono text-[10px] text-zinc-400">{dur !== null ? formatDuration(dur) : "—"}</td>
                      <td className="hidden px-3 py-2 font-mono text-[10px] text-zinc-600 sm:table-cell">{timeAgo(r.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* detail dialog */}
      <Dialog open={detail !== null} onOpenChange={(o) => !o && setDetail(null)}>
        <DialogContent className="max-h-[88vh] max-w-2xl overflow-hidden border-zinc-800 bg-card p-0">
          {detail && (
            <>
              <DialogHeader className="border-b border-zinc-800 px-5 py-4">
                <DialogTitle className="flex items-center gap-2 text-sm font-bold">
                  <Play className={cn("h-4 w-4", accent(detail.accent).text)} /> {detail.name}
                  <span className="rounded border border-zinc-700 px-1 font-mono text-[9px] font-normal text-zinc-500">{detail.slug}</span>
                </DialogTitle>
                <DialogDescription className="line-clamp-2 text-[11px] leading-relaxed">{detail.description}</DialogDescription>
              </DialogHeader>

              <Tabs value={detailTab} onValueChange={setDetailTab} className="flex max-h-[62vh] flex-col">
                <TabsList className="mx-4 mt-3 grid h-8 grid-cols-4 bg-black/40">
                  <TabsTrigger value="steps" className="font-mono text-[10px]">Steps</TabsTrigger>
                  <TabsTrigger value="params" className="font-mono text-[10px]">Params</TabsTrigger>
                  <TabsTrigger value="caps" className="font-mono text-[10px]">Capabilities</TabsTrigger>
                  <TabsTrigger value="chat" className="font-mono text-[10px]">AI Chat</TabsTrigger>
                </TabsList>
                <ScrollArea className="min-h-0 flex-1 px-4">
                  <TabsContent value="steps" className="mt-3 pb-4">
                    <StepsTab key={`${detail.id}:${detail.version}`} template={detail} onPatch={patchTemplate} readOnly={false} />
                  </TabsContent>
                  <TabsContent value="params" className="mt-3 pb-4">
                    <ParamsTab template={detail} values={paramValues} onChange={(k, v) => setParamValues((p) => ({ ...p, [k]: v }))} />
                  </TabsContent>
                  <TabsContent value="caps" className="mt-3 pb-4">
                    {draftCaps && (
                      <CapabilitiesTab
                        capabilities={draftCaps}
                        onToggle={(k) => {
                          const next = { ...draftCaps, [k]: !draftCaps[k] };
                          setDraftCaps(next);
                          void patchTemplate({ capabilities: next });
                        }}
                      />
                    )}
                  </TabsContent>
                  <TabsContent value="chat" className="mt-3 pb-4">
                    <ChatTab template={detail} />
                  </TabsContent>
                </ScrollArea>
              </Tabs>

              <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-5 py-3">
                <div className="font-mono text-[9px] leading-relaxed text-zinc-600">
                  v{detail.version} · {detail.steps.length} steps · {detail.runsTotal} runs
                </div>
                <Button onClick={() => void startRun()} disabled={starting || detail.enabled === false} className="bg-emerald-600 font-mono text-xs hover:bg-emerald-500" aria-label={`Run ${detail.name} now`}>
                  {starting ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Play className="mr-1.5 h-3.5 w-3.5" />}
                  Run template
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

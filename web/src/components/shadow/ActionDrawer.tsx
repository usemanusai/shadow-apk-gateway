"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { ScrollArea } from "@/components/ui/scroll-area";
import { BandBadge, CodeBlock, ConfidenceMeter, JsonBlock, MethodBadge, RiskTag, SourceChip, StatusBadge, timeAgo } from "@/components/shadow/bits";
import { ConfidenceWaterfall } from "@/components/shadow/ConfidenceWaterfall";
import { ReplayDiffPanel } from "@/components/shadow/ReplayDiff";
import { MockLab } from "@/components/shadow/MockLab";
import type { SignalContribution } from "@/lib/signals";
import type { ActionDTO, EvidenceDTO, ExecuteResult, SessionDTO, TraceDTO } from "@/lib/types";
import { toast } from "@/hooks/use-toast";
import {
  Activity,
  ChevronRight,
  ClipboardCopy,
  FileSearch,
  Fingerprint,
  KeyRound,
  Loader2,
  Play,
  Radio,
  ShieldCheck,
  ShieldX,
  Terminal,
} from "lucide-react";

interface Props {
  actionId: string | null;
  onClose: () => void;
  onActionChanged: () => void;
  onStealthReplay?: (actionId: string) => void;
}

export function ActionDrawer({ actionId, onClose, onActionChanged, onStealthReplay }: Props) {
  const [action, setAction] = useState<ActionDTO | null>(null);
  const [evidences, setEvidences] = useState<EvidenceDTO[]>([]);
  const [traces, setTraces] = useState<TraceDTO[]>([]);
  const [sessions, setSessions] = useState<SessionDTO[]>([]);
  const [signals, setSignals] = useState<SignalContribution[]>([]);
  const [signalsExact, setSignalsExact] = useState(false);
  const [loading, setLoading] = useState(false);

  // playground state
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [bodyText, setBodyText] = useState("{}");
  const [sessionId, setSessionId] = useState("");
  const [scenarioId, setScenarioId] = useState("");
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<ExecuteResult | null>(null);
  const [reviewNotes, setReviewNotes] = useState("");

  const load = useCallback(async () => {
    if (!actionId) return;
    await Promise.resolve();
    setLoading(true);
    try {
      const [detailRes, sessionsRes] = await Promise.all([fetch(`/api/actions/${actionId}`), fetch(`/api/apps`)] );
      const detail = await detailRes.json();
      setAction(detail.action);
      setEvidences(detail.evidences ?? []);
      setTraces(detail.traces ?? []);
      setSignals(Array.isArray(detail.signals) ? detail.signals : []);
      setSignalsExact(!!detail.signalsExact);
      setReviewNotes(detail.action?.notes ?? "");
      const apps = await sessionsRes.json();
      const app = apps.find((a: { id: string }) => a.id === detail.action?.appId);
      if (app) {
        const sessRes = await fetch(`/api/apps/${app.id}/sessions`);
        setSessions(await sessRes.json());
      }
      // prefill params
      const pv: Record<string, string> = {};
      for (const p of [...(detail.action?.pathParams ?? []), ...(detail.action?.queryParams ?? [])]) {
        pv[p.name] = String(p.example ?? "");
      }
      setParamValues(pv);
      setBodyText(JSON.stringify(detail.action?.sampleBody ?? {}, null, 2));
      setScenarioId("");
      setResult(null);
    } catch {
      toast({ title: "Failed to load action", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [actionId]);

  useEffect(() => {
    queueMicrotask(() => {
      void load();
    });
  }, [load]);

  const finalUrl = useMemo(() => {
    if (!action) return "";
    let p = action.path;
    for (const param of action.pathParams) {
      p = p.replace(`{${param.name}}`, paramValues[param.name] || `{${param.name}}`);
    }
    const qs = action.queryParams
      .filter((q) => paramValues[q.name])
      .map((q) => `${q.name}=${encodeURIComponent(paramValues[q.name])}`)
      .join("&");
    return action.host + p + (qs ? `?${qs}` : "");
  }, [action, paramValues]);

  async function execute() {
    if (!action) return;
    setExecuting(true);
    setResult(null);
    try {
      let parsedBody: unknown = {};
      try {
        parsedBody = bodyText.trim() ? JSON.parse(bodyText) : {};
      } catch {
        toast({ title: "Invalid JSON body", variant: "destructive" });
        setExecuting(false);
        return;
      }
      const res = await fetch(`/api/actions/${action.id}/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ params: paramValues, body: parsedBody, session_id: sessionId || undefined, scenario_id: scenarioId || undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        setResult({
          ok: false,
          status: res.status,
          statusText: data.error ?? "error",
          durationMs: 0,
          url: finalUrl,
          headers: {},
          body: data,
          rateLimit: { limit: 0, remaining: 0, resetInMs: 0 },
          meta: { simulated: true, authInjected: null, sessionId: null },
        });
      } else {
        setResult(data);
      }
    } catch {
      toast({ title: "Execution failed", variant: "destructive" });
    } finally {
      setExecuting(false);
    }
  }

  async function review(status: "approved" | "rejected" | "pending") {
    if (!action) return;
    const res = await fetch(`/api/actions/${action.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, notes: reviewNotes, reviewer: "web-analyst" }),
    });
    if (res.ok) {
      setAction({ ...action, status });
      toast({ title: status === "approved" ? "Action approved" : status === "rejected" ? "Action rejected" : "Marked pending", description: action.name });
      onActionChanged();
      load();
    }
  }

  async function startSession() {
    if (!action) return;
    const res = await fetch(`/api/apps/${action.appId}/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: `web-playground`, ttl_s: 3600 }),
    });
    if (res.ok) {
      const s = await res.json();
      setSessions((prev) => [s, ...prev]);
      setSessionId(s.id);
      toast({ title: "Session started", description: `Encrypted session ${s.label} ready — bound to execute call.` });
    }
  }

  const curlSnippet = useMemo(() => {
    if (!action) return "";
    const lines = [`curl -X ${action.method} '${finalUrl}'`];
    if (action.method !== "GET" && bodyText.trim() && bodyText !== "{}") {
      lines.push(`  -H 'Content-Type: application/json'`);
      lines.push(`  -d '${bodyText.replace(/\n\s*/g, "")}'`);
    }
    if (sessionId) lines.push(`  -H 'X-Session-Id: ${sessionId}'`);
    return lines.join(" \\\n");
  }, [action, finalUrl, bodyText, sessionId]);

  const gatewayHint = useMemo(() => {
    if (!result || result.ok) return null;
    const err = (result.body as { error?: string })?.error;
    if (result.status === 403 && err === "scope_denied") {
      const scope = (result.body as { requiredScope?: string })?.requiredScope ?? "execute";
      return `The presented API key lacks the '${scope}' scope. Issue a key with that scope in Access & Keys, or drop the X-Api-Key header (open mode).`;
    }
    if (result.status === 429) return "Token bucket exhausted (20 burst / 2 rps per IP). Wait a few seconds for the bucket to refill.";
    if (result.status === 401 && err === "auth_required") return "This action requires an authenticated session — start one with the New button above.";
    if (result.status === 401) return "GATEWAY_API_KEY is enforced: present the env key or a valid issued key via X-Api-Key.";
    if (result.status === 422) return `Validation failed: ${(result.body as { missing?: string[] })?.missing?.join(", ") ?? "check required params"}. Fill them in or send with force.`;
    if (result.status === 403 && err === "session_expired") return "The selected session has expired — start a fresh one.";
    return null;
  }, [result]);

  return (
    <Sheet open={!!actionId} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full max-w-2xl border-l border-zinc-800 bg-background/95 p-0 backdrop-blur sm:max-w-2xl">
        {loading || !action ? (
          <div className="flex h-full flex-col items-center justify-center gap-3">
            <SheetTitle className="sr-only">Loading action…</SheetTitle>
            <SheetDescription className="sr-only">Fetching action details from the gateway catalog.</SheetDescription>
            <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
          </div>
        ) : (
          <div className="flex h-full flex-col">
            <SheetHeader className="border-b border-zinc-800 px-5 py-4 text-left">
              <div className="flex flex-wrap items-center gap-2">
                <MethodBadge method={action.method} />
                <SheetTitle className="text-base">{action.name}</SheetTitle>
                <StatusBadge status={action.status} />
                {action.dynamicVerified && (
                  <Badge variant="outline" className="border-emerald-500/40 text-emerald-400">
                    <Radio className="mr-1 h-2.5 w-2.5" /> dynamic
                  </Badge>
                )}
              </div>
              <SheetDescription className="font-mono text-xs text-muted-foreground">
                <span className="text-emerald-500">{action.method}</span> {action.urlTemplate}
              </SheetDescription>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <ConfidenceMeter value={action.confidence} band={action.confidenceBand} />
                <BandBadge band={action.confidenceBand} />
                {action.riskTags.map((t) => (
                  <RiskTag key={t} tag={t} />
                ))}
                {action.sources.map((s) => (
                  <SourceChip key={s} source={s} />
                ))}
                {action.authRequired && (
                  <span className="inline-flex items-center gap-1 rounded border border-zinc-600/50 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    <KeyRound className="h-2.5 w-2.5" />
                    {action.authSchemes.join("/") || "auth"}
                  </span>
                )}
              </div>
            </SheetHeader>

            <Tabs defaultValue="overview" className="flex min-h-0 flex-1 flex-col">
              <TabsList className="mx-5 mt-3 grid w-fit grid-cols-5 bg-zinc-900/80">
                <TabsTrigger value="overview" className="text-xs">Overview</TabsTrigger>
                <TabsTrigger value="evidence" className="text-xs">Evidence</TabsTrigger>
                <TabsTrigger value="trace" className="text-xs">Trace</TabsTrigger>
                <TabsTrigger value="execute" className="text-xs">Execute</TabsTrigger>
                <TabsTrigger value="review" className="text-xs">Review</TabsTrigger>
              </TabsList>

              <ScrollArea className="shadow-scroll min-h-0 flex-1 px-5 pb-6">
                {/* ─── OVERVIEW ─────────────────────────────── */}
                <TabsContent value="overview" className="mt-3 space-y-4">
                  <p className="text-sm text-muted-foreground">{action.summary || "No description recorded."}</p>
                  {signals.length > 0 && (
                    <ConfidenceWaterfall signals={signals} final={action.confidence} band={action.confidenceBand} exact={signalsExact} />
                  )}
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div className="rounded-md border bg-card/50 p-3">
                      <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Action ID</div>
                      <div className="mt-1 font-mono text-emerald-300">{action.key}</div>
                    </div>
                    <div className="rounded-md border bg-card/50 p-3">
                      <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Gateway calls</div>
                      <div className="mt-1 font-mono text-emerald-300">{action.callCount}</div>
                    </div>
                  </div>

                  {action.pathParams.length > 0 && (
                    <div>
                      <h4 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Path parameters</h4>
                      <div className="space-y-2">
                        {action.pathParams.map((p) => (
                          <ParamRow key={p.name} p={p} />
                        ))}
                      </div>
                    </div>
                  )}
                  {action.queryParams.length > 0 && (
                    <div>
                      <h4 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Query parameters</h4>
                      <div className="space-y-2">
                        {action.queryParams.map((p) => (
                          <ParamRow key={p.name} p={p} />
                        ))}
                      </div>
                    </div>
                  )}
                  {Object.keys(action.bodySchema).length > 0 && (
                    <div>
                      <h4 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Request body schema</h4>
                      <JsonBlock data={action.bodySchema} maxHeight="14rem" />
                    </div>
                  )}
                  <div>
                    <h4 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Documented example response</h4>
                    <JsonBlock data={action.responseBody} maxHeight="14rem" />
                  </div>
                </TabsContent>

                {/* ─── EVIDENCE ─────────────────────────────── */}
                <TabsContent value="evidence" className="mt-3 space-y-3">
                  {evidences.length === 0 && (
                    <div className="flex flex-col items-center gap-2 rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
                      <FileSearch className="h-6 w-6 opacity-40" />
                      No static evidence stored for this action.
                    </div>
                  )}
                  {evidences.map((e) => (
                    <div key={e.id} className="rounded-md border bg-card/50 p-3">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <SourceChip source={e.source} />
                        <span className="font-mono text-[10px] text-muted-foreground">confidence {e.confidence.toFixed(2)} · {timeAgo(e.createdAt)}</span>
                      </div>
                      <div className="mb-2 break-all font-mono text-[10px] text-zinc-500">{e.location}</div>
                      <CodeBlock code={e.snippet} maxHeight="12rem" />
                    </div>
                  ))}
                </TabsContent>

                {/* ─── TRACE ────────────────────────────────── */}
                <TabsContent value="trace" className="mt-3 space-y-3">
                  {traces.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
                      <Activity className="h-6 w-6 opacity-40" />
                      No dynamic traces — run dynamic analysis to capture live traffic via Frida.
                    </div>
                  ) : (
                    <ReplayDiffPanel actionId={action.id} />
                  )}
                  {traces.map((t) => (
                      <div key={t.id} className="space-y-2 rounded-md border bg-card/50 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 font-mono text-xs">
                            <span className={t.responseStatus < 300 ? "text-emerald-400" : "text-red-400"}>HTTP {t.responseStatus}</span>
                            <span className="text-zinc-500">· {t.responseTimeMs}ms · HAR {t.harEntryId}</span>
                          </span>
                          <span className="font-mono text-[10px] text-muted-foreground">{timeAgo(t.capturedAt)}</span>
                        </div>
                        <div className="break-all font-mono text-[11px] text-emerald-300">{t.requestUrl}</div>
                        <JsonBlock data={t.requestHeaders} label="captured request headers" maxHeight="10rem" />
                        <JsonBlock data={t.responseBodySample} label="captured response body" maxHeight="10rem" />
                      </div>
                  ))}
                </TabsContent>

                {/* ─── EXECUTE ──────────────────────────────── */}
                <TabsContent value="execute" className="mt-3 space-y-4">
                  <div className="rounded-md border border-emerald-500/25 bg-emerald-500/5 p-3 text-xs text-emerald-300/90">
                    <Terminal className="mr-1.5 inline h-3.5 w-3.5" />
                    Requests are executed through the local gateway sandbox (replay engine). Rate limit: 20 burst / 2 rps per IP.
                  </div>

                  {(action.pathParams.length > 0 || action.queryParams.length > 0) && (
                    <div className="space-y-2">
                      <h4 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Parameters</h4>
                      {[...action.pathParams, ...action.queryParams].map((p) => (
                        <div key={p.name} className="flex items-center gap-2">
                          <span className={`w-32 shrink-0 truncate font-mono text-xs ${p.required ? "text-emerald-400" : "text-zinc-400"}`}>
                            {p.name}
                            {p.required && "*"}
                          </span>
                          <Input
                            value={paramValues[p.name] ?? ""}
                            onChange={(e) => setParamValues((v) => ({ ...v, [p.name]: e.target.value }))}
                            placeholder={String(p.example ?? "")}
                            className="h-8 border-zinc-800 bg-black/40 font-mono text-xs"
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  {action.method !== "GET" && Object.keys(action.bodySchema).length > 0 && (
                    <div className="space-y-2">
                      <h4 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Request body (JSON)</h4>
                      <Textarea value={bodyText} onChange={(e) => setBodyText(e.target.value)} rows={6} className="border-zinc-800 bg-black/40 font-mono text-xs" />
                    </div>
                  )}

                  <div className="space-y-2">
                    <h4 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Session (auth injection)</h4>
                    <div className="flex gap-2">
                      <select
                        value={sessionId}
                        onChange={(e) => setSessionId(e.target.value)}
                        className="h-8 w-full rounded-md border border-zinc-800 bg-black/40 px-2 font-mono text-xs text-zinc-300 outline-none focus:border-emerald-500/50"
                      >
                        <option value="">— no session —</option>
                        {sessions.filter((s) => !s.expired).map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.label} · {s.scopes.join(",")}
                          </option>
                        ))}
                      </select>
                      <Button size="sm" variant="outline" onClick={startSession} className="h-8 shrink-0 border-zinc-700 text-xs">
                        <KeyRound className="mr-1 h-3 w-3" /> New
                      </Button>
                    </div>
                    {action.authRequired && !sessionId && (
                      <p className="text-[11px] text-amber-400/90">This action requires an authenticated session — start one to execute.</p>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <Button onClick={execute} disabled={executing || (action.authRequired && !sessionId)} className="flex-1 bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
                      {executing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="mr-2 h-4 w-4" />}
                      Execute via gateway
                    </Button>
                    <Button variant="outline" size="icon" className="border-zinc-700" title="Copy cURL" onClick={() => { navigator.clipboard.writeText(curlSnippet); toast({ title: "cURL copied" }); }}>
                      <ClipboardCopy className="h-4 w-4" />
                    </Button>
                  </div>

                  {onStealthReplay && (
                    <button
                      onClick={() => onStealthReplay(action.id)}
                      className="group flex w-full items-center gap-2.5 rounded-lg border border-violet-500/30 bg-violet-500/8 px-3 py-2.5 text-left transition-all hover:border-violet-500/50 hover:bg-violet-500/12"
                      title="Launch a stealth replay on the Damru device farm — a successful run creates a real trace and lifts this action's confidence"
                    >
                      <Fingerprint className="h-4 w-4 shrink-0 text-violet-400" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-semibold text-violet-300 group-hover:text-violet-200">Stealth replay on device farm</span>
                        <span className="block font-mono text-[10px] leading-snug text-zinc-500">Damru · real Android identity · dynamic trace +0.40 on success</span>
                      </span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-zinc-600 transition-transform group-hover:translate-x-0.5 group-hover:text-violet-400" />
                    </button>
                  )}

                  <MockLab key={action.id} actionId={action.id} selectedId={scenarioId} onSelect={setScenarioId} />

                  <CodeBlock code={curlSnippet} label="curl equivalent" maxHeight="8rem" />

                  {result && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <span className={`rounded border px-2 py-1 font-mono font-bold ${result.ok ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400" : "border-red-500/40 bg-red-500/10 text-red-400"}`}>
                          {result.status} {result.statusText}
                        </span>
                        <span className="font-mono text-zinc-500">{result.durationMs}ms</span>
                        {result.meta.authInjected && <span className="font-mono text-emerald-400">auth injected</span>}
                        {result.meta.scenario && (
                          <span className="rounded border border-violet-500/40 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-widest text-violet-300" title="Response served from a Mock Lab scenario">
                            ⚗ {result.meta.scenario}
                          </span>
                        )}
                        {result.rateLimit.limit > 0 && (
                          <span className="font-mono text-zinc-500">
                            rate {result.rateLimit.remaining}/{result.rateLimit.limit}
                          </span>
                        )}
                      </div>
                      <JsonBlock data={result.headers} label="response headers" maxHeight="8rem" />
                      {gatewayHint && (
                        <div className="rounded-md border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-[11px] leading-relaxed text-amber-300">
                          <span className="mr-1.5 font-mono font-bold uppercase">hint</span>
                          {gatewayHint}
                        </div>
                      )}
                      <JsonBlock data={result.body} label="response body" maxHeight="20rem" />
                    </div>
                  )}
                </TabsContent>

                {/* ─── REVIEW ───────────────────────────────── */}
                <TabsContent value="review" className="mt-3 space-y-4">
                  <div className="rounded-md border bg-card/50 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Current state</span>
                      <StatusBadge status={action.status} />
                    </div>
                    {action.reviewedBy && (
                      <div className="mt-2 flex items-center justify-between">
                        <span className="text-muted-foreground">Reviewed by</span>
                        <span className="font-mono text-emerald-300">{action.reviewedBy}</span>
                      </div>
                    )}
                    {action.reviewedAt && (
                      <div className="mt-2 flex items-center justify-between">
                        <span className="text-muted-foreground">Reviewed</span>
                        <span className="font-mono text-zinc-300">{timeAgo(action.reviewedAt)}</span>
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    <h4 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Analyst notes</h4>
                    <Textarea value={reviewNotes} onChange={(e) => setReviewNotes(e.target.value)} rows={4} placeholder="Record verification notes, findings, caveats…" className="border-zinc-800 bg-black/40 text-xs" />
                  </div>
                  <div className="flex gap-2">
                    <Button onClick={() => review("approved")} className="flex-1 bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
                      <ShieldCheck className="mr-2 h-4 w-4" /> Approve
                    </Button>
                    <Button onClick={() => review("rejected")} variant="outline" className="flex-1 border-red-500/40 text-red-400 hover:bg-red-500/10">
                      <ShieldX className="mr-2 h-4 w-4" /> Reject
                    </Button>
                  </div>
                  <Separator className="bg-zinc-800" />
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Approved actions become callable through the gateway and are included in the exported OpenAPI spec. Rejected actions are excluded from
                    spec generation. All review decisions are recorded in the audit trail.
                  </p>
                </TabsContent>
              </ScrollArea>
            </Tabs>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function ParamRow({ p }: { p: { name: string; type: string; required: boolean; example: unknown; description?: string } }) {
  return (
    <div className="flex items-center gap-2 rounded border border-zinc-800/80 bg-black/30 px-2.5 py-1.5 text-xs">
      <span className={`font-mono font-semibold ${p.required ? "text-emerald-400" : "text-zinc-400"}`}>{p.name}</span>
      <span className="font-mono text-[10px] text-zinc-500">{p.type}</span>
      {p.required ? (
        <Badge variant="outline" className="border-amber-500/40 px-1 py-0 text-[9px] text-amber-400">required</Badge>
      ) : (
        <Badge variant="outline" className="border-zinc-700 px-1 py-0 text-[9px] text-zinc-500">optional</Badge>
      )}
      <span className="ml-auto font-mono text-[10px] text-zinc-500">e.g. {String(p.example)}</span>
    </div>
  );
}

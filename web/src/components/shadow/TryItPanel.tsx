"use client";

// ─── Swagger-UI-style interactive console for a generated spec ──────
// Lists every path in the OpenAPI 3.1 document, expands to a live
// parameter form and executes against the gateway replay engine.
// Enhancements:
//   • one-click cURL copy of the exact request you configured
//   • generated client snippets (cURL / Python / JavaScript) with copy
//   • per-operation execution history — the last 5 responses, switchable
//     via status pills so a fresh run never buries the previous one

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { JsonBlock, MethodBadge, RiskTag, ConfidenceMeter } from "@/components/shadow/bits";
import type { ActionDTO, ExecuteResult, SessionDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ChevronDown, Code2, Copy, History, Play, Loader2, ShieldCheck, Zap } from "lucide-react";
import { toast } from "@/hooks/use-toast";

interface OpEntry {
  path: string;
  method: string;
  action: ActionDTO;
}

export interface HistEntry {
  result: ExecuteResult;
  at: number;
}

export function TryItPanel({ appId, spec, sessions }: { appId: string; spec: unknown; sessions: SessionDTO[] }) {
  const [actions, setActions] = useState<ActionDTO[]>([]);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [onlyApproved, setOnlyApproved] = useState(false);
  const [q, setQ] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ExecuteResult>>({});
  const [history, setHistory] = useState<Record<string, HistEntry[]>>({});
  const [tick, setTick] = useState(0); // re-render countdown timers

  useEffect(() => {
    fetch(`/api/apps/${appId}/actions`)
      .then((r) => r.json())
      .then((d) => setActions(d.actions ?? []))
      .catch(() => setActions([]));
  }, [appId]);

  // live countdown for rate-limit reset
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const operations = useMemo<OpEntry[]>(() => {
    const paths = (spec as { paths?: Record<string, Record<string, unknown>> } | null)?.paths;
    if (!paths) return [];
    const byKey = new Map(actions.map((a) => [a.key, a]));
    const ops: OpEntry[] = [];
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (["get", "post", "put", "patch", "delete"].includes(method)) {
          const operationId = (op as { operationId?: string }).operationId;
          const action = operationId ? byKey.get(operationId) : undefined;
          if (action) ops.push({ path, method: method.toUpperCase(), action });
        }
      }
    }
    const order = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 } as Record<string, number>;
    return ops
      .filter((o) => (onlyApproved ? o.action.status === "approved" : true))
      .filter((o) => !q || o.path.toLowerCase().includes(q.toLowerCase()) || o.action.name.toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => a.path.localeCompare(b.path) || (order[a.method] ?? 9) - (order[b.method] ?? 9));
  }, [spec, actions, onlyApproved, q]);

  const liveSessions = sessions.filter((s) => !s.expired);

  async function execute(op: OpEntry, payload: { params: Record<string, unknown>; body: Record<string, unknown>; sessionId: string | null }) {
    setBusyKey(opKey(op));
    try {
      const res = await fetch(`/api/actions/${op.action.id}/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ params: payload.params, body: payload.body, session_id: payload.sessionId }),
      });
      const json = await res.json();
      if (res.status === 429) {
        toast({ title: "Rate limited", description: `Token bucket drained — retry in ${Math.ceil((json.rateLimit?.resetInMs ?? 2000) / 1000)}s.`, variant: "destructive" });
        return;
      }
      if (typeof json?.status !== "number") {
        // gateway error payload (401/403/422): { error, detail }
        toast({ title: json?.error ?? "Execution failed", description: json?.detail ?? undefined, variant: "destructive" });
        return;
      }
      const result = json as ExecuteResult;
      setResults((prev) => ({ ...prev, [opKey(op)]: result }));
      setHistory((prev) => {
        const list = prev[opKey(op)] ?? [];
        return { ...prev, [opKey(op)]: [{ result, at: Date.now() }, ...list].slice(0, 5) };
      });
      toast({ title: `${result.status} ${result.statusText}`, description: `${result.durationMs}ms · simulated replay${result.meta.authInjected ? " · auth injected" : ""}` });
    } catch {
      toast({ title: "Execution failed", variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  const grouped = useMemo(() => {
    const m = new Map<string, OpEntry[]>();
    for (const op of operations) {
      const tag = op.path.split("/").filter(Boolean).slice(0, 2).join("/") || op.path;
      if (!m.has(tag)) m.set(tag, []);
      m.get(tag)!.push(op);
    }
    return [...m.entries()];
  }, [operations]);

  return (
    <div className="space-y-3" data-tick={tick}>
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-card/50 px-3 py-2.5">
        <div className="relative min-w-44 flex-1">
          <Zap className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-amber-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter paths…" className="h-8 border-zinc-800 bg-black/40 pl-8 font-mono text-xs" />
        </div>
        <label className="flex cursor-pointer items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-400">
          <Switch checked={onlyApproved} onCheckedChange={setOnlyApproved} aria-label="Only approved operations" />
          approved only
        </label>
        <span className="font-mono text-[10px] text-zinc-500">
          {operations.length} operations · {liveSessions.length} live session{liveSessions.length === 1 ? "" : "s"}
        </span>
      </div>

      {operations.length === 0 && (
        <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">No operations in this spec.</div>
      )}

      {/* grouped path list */}
      <div className="space-y-4">
        {grouped.map(([tag, ops]) => (
          <div key={tag}>
            <div className="mb-1.5 flex items-center gap-2 px-1">
              <span className="font-mono text-[10px] uppercase tracking-widest text-emerald-400/80">/{tag}</span>
              <span className="h-px flex-1 bg-zinc-800/80" />
              <span className="font-mono text-[10px] text-zinc-600">{ops.length}</span>
            </div>
            <div className="overflow-hidden rounded-lg border bg-card/60">
              {ops.map((op, i) => (
                <OperationRow
                  key={opKey(op)}
                  op={op}
                  index={i}
                  open={openKey === opKey(op)}
                  onToggle={() => setOpenKey((cur) => (cur === opKey(op) ? null : opKey(op)))}
                  busy={busyKey === opKey(op)}
                  result={results[opKey(op)]}
                  history={history[opKey(op)] ?? []}
                  sessions={liveSessions}
                  onExecute={execute}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function opKey(op: OpEntry) {
  return `${op.method}:${op.path}`;
}

// ─── Request URL builder (mirrors the gateway execute route) ─────────
function buildUrl(a: ActionDTO, pathValues: Record<string, string>, queryValues: Record<string, string>): string {
  let path = a.path;
  for (const p of a.pathParams) path = path.replace(`{${p.name}}`, encodeURIComponent(pathValues[p.name] || `{${p.name}}`));
  const qs = a.queryParams
    .filter((p) => (queryValues[p.name] ?? "") !== "")
    .map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(queryValues[p.name])}`)
    .join("&");
  return a.host + path + (qs ? `?${qs}` : "");
}

// ─── Client snippet generators (cURL / Python / JavaScript) ──────────
function buildSnippets(a: ActionDTO, url: string, method: string, bodyText: string, hasBody: boolean) {
  const bodyJson = (() => {
    try {
      return JSON.stringify(JSON.parse(bodyText));
    } catch {
      return bodyText || "{}";
    }
  })();
  const shellUrl = url.replace(/'/g, `'\\''`);
  const lines: string[] = [`curl -X ${method} '${shellUrl}' \\`, `  -H 'Content-Type: application/json' \\`, `  -H 'X-Api-Key: $SHADOW_API_KEY'`];
  if (hasBody && method !== "GET") lines.push(`  -d '${bodyJson.replace(/'/g, `'\\''`)}'`);
  const curl = lines.join("\n");

  const pyBody = hasBody && method !== "GET" ? `json=${bodyJson.replace(/true/g, "True").replace(/false/g, "False").replace(/null/g, "None")},\n    ` : "";
  const python = `import os, requests

resp = requests.${method.toLowerCase()}(
    "${url}",
    ${pyBody}headers={"X-Api-Key": os.environ["SHADOW_API_KEY"]},
)
print(resp.status_code, resp.json())`;

  const js = `const resp = await fetch("${url}", {
  method: "${method}",
  headers: { "Content-Type": "application/json", "X-Api-Key": process.env.SHADOW_API_KEY },${hasBody && method !== "GET" ? `\n  body: JSON.stringify(${bodyJson}),` : ""}
});
console.log(resp.status, await resp.json());`;

  return { curl, python, js };
}

// ─── Clipboard helper: async API with execCommand fallback (non-secure
// contexts and headless browsers often deny clipboard-write permission) ──
function copyText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => copyViaExecCommand(text));
  }
  return Promise.resolve(copyViaExecCommand(text));
}

function copyViaExecCommand(text: string): void {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    if (!document.execCommand("copy")) throw new Error("execCommand copy rejected");
  } finally {
    document.body.removeChild(ta);
  }
}

// ─── One expandable operation with parameter form ───────────────────
function OperationRow({
  op,
  index,
  open,
  onToggle,
  busy,
  result,
  history,
  sessions,
  onExecute,
}: {
  op: OpEntry;
  index: number;
  open: boolean;
  onToggle: () => void;
  busy: boolean;
  result: ExecuteResult | undefined;
  history: HistEntry[];
  sessions: SessionDTO[];
  onExecute: (op: OpEntry, payload: { params: Record<string, unknown>; body: Record<string, unknown>; sessionId: string | null }) => void;
}) {
  const a = op.action;
  const [pathValues, setPathValues] = useState<Record<string, string>>(() => Object.fromEntries(a.pathParams.map((p) => [p.name, String(p.example ?? "")])));
  const [queryValues, setQueryValues] = useState<Record<string, string>>(() => Object.fromEntries(a.queryParams.map((p) => [p.name, p.required || Math.random() < 0.6 ? String(p.example ?? "") : ""])));
  const [bodyText, setBodyText] = useState(() => (Object.keys(a.sampleBody).length ? JSON.stringify(a.sampleBody, null, 2) : ""));
  const [sessionId, setSessionId] = useState<string>("none");
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [showCode, setShowCode] = useState(false);
  const [codeLang, setCodeLang] = useState<"curl" | "python" | "js">("curl");
  // null = view the latest run; number = pinned history slot
  const [histIdx, setHistIdx] = useState<number | null>(null);

  const allParams = [...a.pathParams, ...a.queryParams];
  const filledBody = bodyText.trim() !== "";
  const finalUrl = buildUrl(a, pathValues, queryValues);
  const snippets = useMemo(() => buildSnippets(a, finalUrl, op.method, bodyText, filledBody), [a, finalUrl, op.method, bodyText, filledBody]);
  const shownResult = histIdx === null ? result : history[histIdx]?.result;

  function copy(text: string, what: string) {
    copyText(text)
      .then(() => toast({ title: `${what} copied`, description: "Pasted to your clipboard." }))
      .catch(() => {
        // clipboard blocked (permissions policy / non-secure context):
        // surface the text in the code panel so it can be copied manually
        setShowCode(true);
        toast({ title: `${what} — manual copy`, description: "Clipboard is blocked in this context; the snippet is shown below — select and copy it there.", variant: "destructive" });
      });
  }

  function submit() {
    // validate JSON body
    let body: Record<string, unknown> = {};
    if (filledBody) {
      try {
        body = JSON.parse(bodyText);
        setBodyError(null);
      } catch (e) {
        setBodyError((e as Error).message);
        toast({ title: "Invalid JSON body", description: (e as Error).message, variant: "destructive" });
        return;
      }
    }
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries({ ...pathValues, ...queryValues })) {
      if (v !== "") params[k] = v;
    }
    onExecute(op, { params, body, sessionId: sessionId === "none" ? null : sessionId });
  }

  return (
    <div className={cn("border-zinc-800/60", index > 0 && "border-t")}>
      {/* collapsed row */}
      <button onClick={onToggle} className={cn("group flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-left transition-colors hover:bg-emerald-500/4", open && "bg-emerald-500/5")}>
        <MethodBadge method={op.method} />
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200 group-hover:text-emerald-300">{op.path}</span>
        {a.authRequired && <span title="auth required"><ShieldCheck className="h-3.5 w-3.5 shrink-0 text-amber-400" /></span>}
        {a.riskTags.slice(0, 2).map((t) => (
          <RiskTag key={t} tag={t} className="hidden sm:inline-flex" />
        ))}
        <ConfidenceMeter value={a.confidence} band={a.confidenceBand} className="hidden scale-90 md:flex" />
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-zinc-500 transition-transform", open && "rotate-180 text-emerald-400")} />
      </button>

      {/* expanded console */}
      {open && (
        <div className="border-t border-zinc-800/60 bg-black/30 px-4 py-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-zinc-100">{a.name}</span>
            <StatusPill status={a.status} />
            {a.dynamicVerified && <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-widest text-emerald-400">frida-verified</span>}
            <span className="ml-auto font-mono text-[10px] text-zinc-500">{a.summary}</span>
          </div>

          <div className="grid gap-4 lg:grid-cols-[1fr_1fr]">
            {/* request builder */}
            <div className="space-y-3">
              {allParams.length > 0 && (
                <div className="space-y-2 rounded-md border border-zinc-800/80 bg-card/40 p-3">
                  <div className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">parameters</div>
                  {a.pathParams.map((p) => (
                    <ParamInput key={`p-${p.name}`} label={p.name} kind="path" required value={pathValues[p.name] ?? ""} onChange={(v) => setPathValues((s) => ({ ...s, [p.name]: v }))} />
                  ))}
                  {a.queryParams.map((p) => (
                    <ParamInput key={`q-${p.name}`} label={p.name} kind="query" required={p.required} value={queryValues[p.name] ?? ""} onChange={(v) => setQueryValues((s) => ({ ...s, [p.name]: v }))} />
                  ))}
                </div>
              )}

              {op.method !== "GET" && (
                <div className="rounded-md border border-zinc-800/80 bg-card/40 p-3">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">request body · application/json</span>
                    {bodyError && <span className="font-mono text-[10px] text-red-400">invalid JSON</span>}
                  </div>
                  <textarea
                    value={bodyText}
                    onChange={(e) => setBodyText(e.target.value)}
                    rows={5}
                    spellCheck={false}
                    className="shadow-scroll w-full resize-y rounded border border-zinc-800 bg-black/60 p-2.5 font-mono text-[11px] leading-relaxed text-emerald-200/90 outline-none transition-colors focus:border-emerald-500/50"
                    placeholder="{}"
                  />
                </div>
              )}

              <div className="flex flex-wrap items-end gap-3">
                {a.authRequired && (
                  <div className="min-w-44 flex-1 space-y-1">
                    <Label className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">session (auth)</Label>
                    <Select value={sessionId} onValueChange={setSessionId}>
                      <SelectTrigger className="h-8 border-zinc-800 bg-black/40 font-mono text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-[11px]">
                        <SelectItem value="none">— none —</SelectItem>
                        {sessions.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {s.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <Button onClick={submit} disabled={busy} size="sm" className="h-8 bg-amber-500 font-bold text-black hover:bg-amber-400">
                  {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Play className="mr-1.5 h-3.5 w-3.5" />} Execute
                </Button>
                <Button
                  onClick={() => copy(snippets.curl, "cURL command")}
                  size="sm"
                  variant="outline"
                  className="h-8 border-zinc-800 bg-black/30 font-mono text-[10px] uppercase tracking-widest text-zinc-400 hover:border-emerald-500/40 hover:text-emerald-400"
                  title="Copy the exact request as a cURL command"
                >
                  <Copy className="mr-1.5 h-3 w-3" /> cURL
                </Button>
                <Button
                  onClick={() => setShowCode((s) => !s)}
                  size="sm"
                  variant="outline"
                  aria-expanded={showCode}
                  className={cn("h-8 border-zinc-800 bg-black/30 font-mono text-[10px] uppercase tracking-widest text-zinc-400 hover:border-emerald-500/40 hover:text-emerald-400", showCode && "border-emerald-500/40 text-emerald-400")}
                >
                  <Code2 className="mr-1.5 h-3 w-3" /> code
                </Button>
              </div>

              {/* generated client snippets */}
              {showCode && (
                <div className="overflow-hidden rounded-md border border-zinc-800/80 bg-black/50">
                  <div className="flex items-center gap-1 border-b border-zinc-800/80 px-2 py-1.5">
                    {(
                      [
                        ["curl", "cURL"],
                        ["python", "Python"],
                        ["js", "JavaScript"],
                      ] as const
                    ).map(([lang, label]) => (
                      <button
                        key={lang}
                        onClick={() => setCodeLang(lang)}
                        className={cn(
                          "rounded px-2 py-1 font-mono text-[10px] uppercase tracking-widest transition-colors",
                          codeLang === lang ? "bg-emerald-500/15 text-emerald-300" : "text-zinc-500 hover:text-zinc-300",
                        )}
                        aria-pressed={codeLang === lang}
                      >
                        {label}
                      </button>
                    ))}
                    <button
                      onClick={() => copy(snippets[codeLang], "Snippet")}
                      className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 font-mono text-[10px] uppercase tracking-widest text-zinc-500 transition-colors hover:text-emerald-400"
                    >
                      <Copy className="h-3 w-3" /> copy
                    </button>
                  </div>
                  <pre className="shadow-scroll max-h-56 overflow-auto p-3 font-mono text-[10.5px] leading-relaxed text-emerald-200/90">
                    <code>{snippets[codeLang]}</code>
                  </pre>
                </div>
              )}
            </div>

            {/* response panel */}
            <div>
              {shownResult ? (
                <div className="flex h-full flex-col gap-2">
                  {/* history switcher */}
                  {history.length > 1 && (
                    <div className="flex items-center gap-2 rounded-md border border-zinc-800/80 bg-card/40 px-2.5 py-1.5">
                      <History className="h-3 w-3 shrink-0 text-zinc-500" />
                      <span className="shrink-0 font-mono text-[9px] uppercase tracking-widest text-zinc-500">history</span>
                      <div className="flex flex-wrap items-center gap-1">
                        {history.map((h, i) => {
                          const active = histIdx === null ? i === 0 : histIdx === i;
                          const cls = h.result.status < 300 ? "emerald" : h.result.status < 500 ? "amber" : "red";
                          return (
                            <button
                              key={h.at}
                              onClick={() => setHistIdx(i === 0 ? null : i)}
                              title={new Date(h.at).toLocaleTimeString()}
                              aria-label={`View run ${history.length - i}: ${h.result.status}`}
                              className={cn(
                                "rounded px-1.5 py-0.5 font-mono text-[10px] font-bold transition-all",
                                active
                                  ? cls === "emerald"
                                    ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/50"
                                    : cls === "amber"
                                      ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/50"
                                      : "bg-red-500/20 text-red-300 ring-1 ring-red-500/50"
                                  : `${cls === "emerald" ? "text-emerald-500/70" : cls === "amber" ? "text-amber-500/70" : "text-red-500/70"} hover:bg-white/5`,
                              )}
                            >
                              {h.result.status}
                            </button>
                          );
                        })}
                      </div>
                      {histIdx !== null && (
                        <button onClick={() => setHistIdx(null)} className="ml-auto shrink-0 font-mono text-[9px] uppercase tracking-widest text-zinc-500 hover:text-emerald-400">
                          latest
                        </button>
                      )}
                    </div>
                  )}
                  <ResponseViewer result={shownResult} />
                </div>
              ) : (
                <div className="flex h-full min-h-40 flex-col items-center justify-center rounded-md border border-dashed border-zinc-800 p-6 text-center">
                  <Play className="mb-2 h-4 w-4 text-zinc-600" />
                  <p className="text-xs text-muted-foreground">Press Execute to send a simulated replay through the gateway.</p>
                  <p className="mt-1 font-mono text-[10px] text-zinc-600">API-key auth · token-bucket limiter · PII masking</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ParamInput({ label, kind, required, value, onChange }: { label: string; kind: "path" | "query"; required: boolean; value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className={cn("w-14 shrink-0 rounded px-1 py-0.5 text-center font-mono text-[9px] uppercase tracking-wider", kind === "path" ? "bg-violet-500/10 text-violet-300" : "bg-cyan-500/10 text-cyan-300")}>{kind}</span>
      <span className="w-28 shrink-0 truncate font-mono text-[11px] text-zinc-300" title={label}>
        {label}
        {required && <span className="text-red-400">*</span>}
      </span>
      <Input value={value} onChange={(e) => onChange(e.target.value)} className="h-7 border-zinc-800 bg-black/40 font-mono text-[11px]" placeholder={required ? "required" : "optional"} />
    </div>
  );
}

function ResponseViewer({ result }: { result: ExecuteResult }) {
  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded px-2 py-0.5 font-mono text-[11px] font-bold", result.status < 300 ? "bg-emerald-500/15 text-emerald-300" : result.status < 500 ? "bg-amber-500/15 text-amber-300" : "bg-red-500/15 text-red-300")}>
          {result.status} {result.statusText}
        </span>
        <span className="font-mono text-[10px] text-zinc-500">{result.durationMs}ms</span>
        {result.meta.authInjected && <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-widest text-emerald-400">auth injected</span>}
        <span className="ml-auto rounded border border-zinc-700 bg-zinc-500/8 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-widest text-zinc-400">simulated</span>
      </div>
      <div className="truncate rounded border border-zinc-800/70 bg-black/40 px-2 py-1 font-mono text-[10px] text-zinc-500" title={result.url}>
        <span className="text-zinc-600">→ </span>
        {result.url}
      </div>
      <div className="flex flex-wrap gap-x-3 font-mono text-[10px] text-zinc-500">
        <span>
          x-ratelimit-remaining: <span className="text-zinc-300">{Math.max(0, result.rateLimit.remaining)}</span>
        </span>
        <span>
          limit: <span className="text-zinc-300">{result.rateLimit.limit}</span>
        </span>
      </div>
      <JsonBlock data={result.body} maxHeight="240px" label="response body" className="flex-1" />
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wider",
        status === "approved" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400" : status === "rejected" ? "border-red-500/40 bg-red-500/10 text-red-400" : "border-amber-500/40 bg-amber-500/10 text-amber-400"
      )}
    >
      {status}
    </span>
  );
}

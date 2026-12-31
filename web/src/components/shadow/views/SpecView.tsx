"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/shadow/bits";
import { TryItPanel } from "@/components/shadow/TryItPanel";
import { toast } from "@/hooks/use-toast";
import { Copy, Download, FileCode2, FileJson, KeyRound, Loader2, Plus, RefreshCw, RotateCw, ShieldCheck, Timer, Trash2, Zap } from "lucide-react";
import type { SessionDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { AppDTO } from "@/lib/types";

type Mode = "source" | "try";

export function SpecView() {
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [appId, setAppId] = useState<string | null>(null);
  const [fmt, setFmt] = useState<"json" | "yaml">("json");
  const [mode, setMode] = useState<Mode>("source");
  const [data, setData] = useState<{ key: string; spec: string; sessions: SessionDTO[] } | null>(null);

  const activeKey = appId ? `${appId}:${fmt}` : "";
  const loading = !data || data.key !== activeKey;
  const spec = data?.key === activeKey ? data.spec : "";
  const sessions = data?.key === activeKey ? data.sessions : [];

  useEffect(() => {
    fetch("/api/apps")
      .then((r) => r.json())
      .then((a: AppDTO[]) => {
        setApps(a);
        if (a.length > 0) setAppId((cur) => cur ?? a[0].id);
      });
  }, []);

  useEffect(() => {
    if (!appId) return;
    let cancelled = false;
    const key = `${appId}:${fmt}`;
    Promise.all([
      fetch(`/api/apps/${appId}/spec?fmt=${fmt}`).then((r) => r.text()),
      fetch(`/api/apps/${appId}/sessions`).then((r) => r.json()),
    ]).then(([specText, sessions]) => {
      if (!cancelled) setData({ key, spec: specText, sessions });
    });
    return () => {
      cancelled = true;
    };
  }, [appId, fmt]);

  // keep a JSON summary for the stat cards regardless of the active format
  const [summary, setSummary] = useState<{ paths?: Record<string, unknown>; servers?: unknown[]; components?: { securitySchemes?: Record<string, unknown> } } | null>(null);
  useEffect(() => {
    if (!appId) return;
    let cancelled = false;
    fetch(`/api/apps/${appId}/spec?fmt=json`)
      .then((r) => r.json())
      .then((j) => {
        if (!cancelled) setSummary(j);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [appId]);

  const parsed = useMemo(() => {
    if (fmt !== "json") return summary;
    try {
      return JSON.parse(spec);
    } catch {
      return null;
    }
  }, [spec, fmt, summary]);

  const selected = apps.find((a) => a.id === appId);

  function refreshSessions() {
    if (!appId) return;
    fetch(`/api/apps/${appId}/sessions`)
      .then((r) => r.json())
      .then((sessions: SessionDTO[]) => setData((prev) => (prev && prev.key === `${appId}:${fmt}` ? { ...prev, sessions } : prev)));
  }

  async function startSession() {
    if (!appId) return;
    const res = await fetch(`/api/apps/${appId}/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: `console-${Math.random().toString(36).slice(2, 6)}`, ttl_s: 3600 }),
    });
    if (res.ok) {
      const s = await res.json();
      setData((prev) => (prev ? { ...prev, sessions: [s, ...prev.sessions] } : prev));
      toast({ title: "Session started", description: `Fernet-encrypted session ${s.label} · expires in 60 min.` });
    }
  }

  async function mutateSession(s: SessionDTO, action: "rotate" | "revoke" | "extend") {
    if (!appId) return;
    if (action === "revoke") {
      const res = await fetch(`/api/apps/${appId}/sessions/${s.id}`, { method: "DELETE" });
      if (res.ok) {
        setData((prev) => (prev ? { ...prev, sessions: prev.sessions.filter((x) => x.id !== s.id) } : prev));
        toast({ title: "Session revoked", description: `${s.label} can no longer authenticate requests.` });
      }
      return;
    }
    const res = await fetch(`/api/apps/${appId}/sessions/${s.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ttl_s: 3600 }),
    });
    if (res.ok) {
      const updated: SessionDTO = await res.json();
      setData((prev) => (prev ? { ...prev, sessions: prev.sessions.map((x) => (x.id === s.id ? updated : x)) } : prev));
      toast({
        title: action === "rotate" ? "Token rotated" : "Session extended",
        description: action === "rotate" ? `${s.label} now carries a fresh Fernet token · TTL reset to 60 min.` : `${s.label} TTL extended by 60 min.`,
      });
    }
  }

  function copySpec() {
    navigator.clipboard.writeText(spec);
    toast({ title: "Spec copied", description: `${(new Blob([spec]).size / 1024).toFixed(1)} KB of OpenAPI ${fmt} on the clipboard.` });
  }

  function download() {
    if (!appId || !spec) return;
    const blob = new Blob([spec], { type: fmt === "json" ? "application/json" : "application/x-yaml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${appId}-openapi.${fmt}`;
    a.click();
    URL.revokeObjectURL(url);
    toast({ title: `Downloaded ${appId}-openapi.${fmt}` });
  }

  const pathCount = parsed?.paths ? Object.keys(parsed.paths).length : 0;
  const specKB = spec ? (new Blob([spec]).size / 1024).toFixed(1) : "0.0";

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">OpenAPI Specs & Sessions</h1>
          <p className="mt-1 text-sm text-muted-foreground">Generated OpenAPI 3.1 specs from the merged action catalog, plus Fernet-encrypted gateway sessions.</p>
        </div>
        <div className="flex gap-2">
          {apps.map((a) => (
            <button
              key={a.id}
              onClick={() => setAppId(a.id)}
              className={cn(
                "rounded-md border px-3 py-1.5 font-mono text-xs transition-all hover:-translate-y-px",
                appId === a.id ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-300 shadow-[0_0_12px_rgba(52,211,153,0.15)]" : "border-zinc-800 text-zinc-400 hover:border-zinc-600"
              )}
            >
              {a.name}
            </button>
          ))}
        </div>
      </header>

      {/* spec summary */}
      <div className="grid gap-3 sm:grid-cols-5">
        <div className="rounded-lg border bg-card/50 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">openapi</div>
          <div className="mt-1 font-mono text-sm font-bold text-emerald-400">3.1.0</div>
        </div>
        <div className="rounded-lg border bg-card/50 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">paths</div>
          <div className="mt-1 font-mono text-sm font-bold">{pathCount}</div>
        </div>
        <div className="rounded-lg border bg-card/50 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">servers</div>
          <div className="mt-1 truncate font-mono text-sm font-bold">{parsed?.servers?.length ?? 0}</div>
        </div>
        <div className="rounded-lg border bg-card/50 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">security schemes</div>
          <div className="mt-1 font-mono text-sm font-bold">{parsed?.components?.securitySchemes ? Object.keys(parsed.components.securitySchemes).length : 0}</div>
        </div>
        <div className="rounded-lg border bg-card/50 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">spec size</div>
          <div className="mt-1 font-mono text-sm font-bold">{specKB} <span className="text-[10px] text-zinc-500">KB</span></div>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        {/* Main panel: source viewer OR try-it console */}
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {/* mode switch */}
            <div className="flex overflow-hidden rounded-md border border-zinc-800">
              <button
                onClick={() => setMode("source")}
                className={cn("px-3 py-1.5 font-mono text-xs transition-colors", mode === "source" ? "bg-emerald-500/15 text-emerald-300" : "bg-black/30 text-zinc-400 hover:text-zinc-200")}
              >
                <FileJson className="mr-1 inline h-3 w-3" /> spec source
              </button>
              <button onClick={() => setMode("try")} className={cn("px-3 py-1.5 font-mono text-xs transition-colors", mode === "try" ? "bg-amber-500/15 text-amber-300" : "bg-black/30 text-zinc-400 hover:text-zinc-200")}>
                <Zap className="mr-1 inline h-3 w-3" /> try it
              </button>
            </div>

            {mode === "source" && (
              <>
                <div className="flex overflow-hidden rounded-md border border-zinc-800">
                  <button onClick={() => setFmt("json")} className={cn("px-3 py-1.5 font-mono text-xs", fmt === "json" ? "bg-emerald-500/15 text-emerald-300" : "bg-black/30 text-zinc-400 hover:text-zinc-200")}>
                    <FileJson className="mr-1 inline h-3 w-3" /> spec.json
                  </button>
                  <button onClick={() => setFmt("yaml")} className={cn("px-3 py-1.5 font-mono text-xs", fmt === "yaml" ? "bg-emerald-500/15 text-emerald-300" : "bg-black/30 text-zinc-400 hover:text-zinc-200")}>
                    <FileCode2 className="mr-1 inline h-3 w-3" /> spec.yaml
                  </button>
                </div>
                <span className="hidden font-mono text-[10px] text-zinc-600 md:inline">GET /apps/{appId}/spec.{fmt}</span>
              </>
            )}
            {mode === "try" && <span className="hidden font-mono text-[10px] text-zinc-600 md:inline">swagger-style console · {pathCount} paths</span>}

            <div className="ml-auto flex gap-1.5">
              {mode === "source" && (
                <Button size="sm" variant="outline" className="h-8 border-zinc-700 font-mono text-xs" onClick={copySpec}>
                  <Copy className="mr-1.5 h-3.5 w-3.5" /> Copy
                </Button>
              )}
              <Button size="sm" variant="outline" className="h-8 border-zinc-700 font-mono text-xs" onClick={download}>
                <Download className="mr-1.5 h-3.5 w-3.5" /> Download
              </Button>
            </div>
          </div>

          {mode === "source" ? (
            loading ? (
              <div className="flex h-72 items-center justify-center rounded-lg border border-zinc-800">
                <Loader2 className="h-5 w-5 animate-spin text-emerald-400" />
              </div>
            ) : (
              <CodeBlock code={spec} maxHeight="60vh" className="shadow-scroll" />
            )
          ) : appId && parsed ? (
            <TryItPanel appId={appId} spec={parsed} sessions={sessions} />
          ) : (
            <div className="flex h-72 items-center justify-center rounded-lg border border-zinc-800">
              <Loader2 className="h-5 w-5 animate-spin text-amber-400" />
            </div>
          )}
        </div>

        {/* Sessions panel */}
        <div className="space-y-3">
          <div className="rounded-lg border bg-card/60 p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Gateway sessions</h3>
              <span className="font-mono text-[10px] text-zinc-500">{selected?.name}</span>
            </div>
            <Button onClick={startSession} className="mb-3 w-full bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
              <KeyRound className="mr-2 h-4 w-4" /> Start authenticated session
            </Button>
            <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
              Sessions bootstrap encrypted credentials (Fernet) for actions that require auth. Pass the session id to the execute endpoint.
            </p>
            <div className="shadow-scroll max-h-[46vh] space-y-2 overflow-y-auto pr-1">
              {sessions.length === 0 && <div className="rounded border border-dashed p-4 text-center text-xs text-muted-foreground">No sessions yet.</div>}
              {sessions.map((s) => (
                <SessionCard key={s.id} session={s} onMutate={mutateSession} onChanged={refreshSessions} />
              ))}
            </div>
          </div>

          <div className="rounded-lg border bg-card/60 p-4 text-[11px] leading-relaxed text-muted-foreground">
            <div className="mb-2 font-mono text-[10px] uppercase tracking-widest text-zinc-400">cURL quickstart</div>
            <code className="block rounded bg-black/40 p-2 font-mono text-[10px] text-emerald-300">
              curl localhost:18473/apps/{appId}/spec.yaml
            </code>
            Specs feed openapi-generator, Postman & Swagger UI. x-confidence / x-risk-tags extensions are preserved per operation.
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Session card with TTL bar + rotate/revoke/extend/copy ──────────
function SessionCard({ session: s, onMutate, onChanged }: { session: SessionDTO; onMutate: (s: SessionDTO, action: "rotate" | "revoke" | "extend") => Promise<void>; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const created = new Date(s.createdAt).getTime();
  const expires = new Date(s.expiresAt).getTime();
  const remainingMs = Math.max(0, expires - now);
  const totalMs = Math.max(1, expires - created);
  const pct = Math.min(100, Math.max(0, (remainingMs / totalMs) * 100));
  const minsLeft = Math.floor(remainingMs / 60_000);
  const timeLabel = !s.expired ? (minsLeft >= 60 ? `${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m` : minsLeft >= 1 ? `${minsLeft}m` : "<1m") : "expired";
  const barColor = pct > 50 ? "bg-emerald-400" : pct > 20 ? "bg-amber-400" : "bg-red-400";

  async function run(action: "rotate" | "revoke" | "extend") {
    setBusy(action);
    await onMutate(s, action);
    setBusy(null);
  }

  return (
    <div className={cn("rounded-md border bg-black/30 p-2.5 font-mono text-[11px] transition-colors", s.expired ? "border-zinc-800/60 opacity-70" : "border-zinc-800")}>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-zinc-200">{s.label}</span>
        {s.expired ? (
          <span className="inline-flex shrink-0 items-center text-red-400">
            <Timer className="mr-1 h-3 w-3" /> expired
          </span>
        ) : (
          <span className="inline-flex shrink-0 items-center text-emerald-400">
            <ShieldCheck className="mr-1 h-3 w-3" /> {timeLabel}
          </span>
        )}
      </div>
      {/* TTL bar */}
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
        <div className={cn("h-full rounded-full transition-all", barColor)} style={{ width: `${s.expired ? 0 : pct}%` }} />
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-1">
        <span className="truncate text-[10px] text-zinc-500" title={s.encryptedToken}>
          {s.encryptedToken.slice(0, 22)}…
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <IconBtn label="Copy token" onClick={() => { navigator.clipboard.writeText(s.encryptedToken); toast({ title: "Token copied", description: `${s.label} Fernet token on clipboard.` }); }}>
            <Copy className="h-3 w-3" />
          </IconBtn>
          <IconBtn label="Extend TTL +60m" onClick={() => run("extend")} busy={busy === "extend"}>
            <Plus className="h-3 w-3" />
          </IconBtn>
          <IconBtn label="Rotate token" onClick={() => run("rotate")} busy={busy === "rotate"}>
            <RotateCw className={cn("h-3 w-3", busy === "rotate" && "animate-spin")} />
          </IconBtn>
          <IconBtn label="Revoke session" danger onClick={() => run("revoke")} busy={busy === "revoke"}>
            <Trash2 className="h-3 w-3" />
          </IconBtn>
        </div>
      </div>
      <div className="mt-0.5 flex items-center justify-between">
        <span className="truncate text-[10px] text-zinc-600">scopes: {s.scopes.join(", ") || "*"}</span>
        <button onClick={onChanged} className="text-zinc-600 transition-colors hover:text-emerald-400" title="Refresh sessions">
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

function IconBtn({ label, onClick, children, danger, busy }: { label: string; onClick: () => void; children: React.ReactNode; danger?: boolean; busy?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={busy}
      title={label}
      aria-label={label}
      className={cn(
        "rounded p-1 text-zinc-500 transition-colors hover:bg-white/5",
        danger ? "hover:text-red-400" : "hover:text-emerald-400",
        busy && "animate-pulse"
      )}
    >
      {children}
    </button>
  );
}

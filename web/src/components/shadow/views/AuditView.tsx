"use client";

import { useCallback, useEffect, useState } from "react";
import { MethodBadge, StatusDot, timeAgo } from "@/components/shadow/bits";
import type { AppDTO, AuditDTO } from "@/lib/types";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { Activity, Loader2, ScrollText } from "lucide-react";

const EVENT_COLORS: Record<string, string> = {
  execute: "text-emerald-400 border-emerald-500/35 bg-emerald-500/8",
  review: "text-violet-400 border-violet-500/35 bg-violet-500/8",
  auth: "text-amber-400 border-amber-500/35 bg-amber-500/8",
  session: "text-cyan-400 border-cyan-500/35 bg-cyan-500/8",
  rate_limit: "text-red-400 border-red-500/35 bg-red-500/8",
  pipeline: "text-zinc-300 border-zinc-600 bg-zinc-500/8",
};

const EVENT_TYPES = ["all", "execute", "review", "auth", "session", "rate_limit", "pipeline"] as const;

export function AuditView() {
  const [logs, setLogs] = useState<AuditDTO[]>([]);
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [event, setEvent] = useState("all");
  const [appId, setAppId] = useState("all");
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState(false);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [lastTick, setLastTick] = useState<string | null>(null);

  const loadLogs = useCallback((silent: boolean) => {
    const params = new URLSearchParams({ limit: "200" });
    if (event !== "all") params.set("event", event);
    if (appId !== "all") params.set("appId", appId);
    return fetch(`/api/audit?${params}`)
      .then((r) => r.json())
      .then((d) => {
        setLogs(d.logs ?? []);
        setLastTick(new Date().toISOString());
        if (!silent) setLoading(false);
      })
      .catch(() => {
        if (!silent) setLoading(false);
      });
  }, [event, appId]);

  const loadCounts = useCallback(() => {
    fetch("/api/audit?limit=500")
      .then((r) => r.json())
      .then((d) => {
        const c: Record<string, number> = {};
        for (const l of d.logs ?? []) c[l.event] = (c[l.event] ?? 0) + 1;
        setCounts(c);
      })
      .catch(() => {});
  }, []);

  // reset spinner when filters change (state-during-render pattern)
  const filterKey = `${event}|${appId}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey);
    setLoading(true);
  }

  useEffect(() => {
    loadLogs(false);
  }, [loadLogs]);

  useEffect(() => {
    loadCounts();
    fetch("/api/apps").then((r) => r.json()).then(setApps).catch(() => {});
  }, [loadCounts]);

  // live tail: silent refresh every 4s
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => {
      loadLogs(true);
      loadCounts();
    }, 4000);
    return () => clearInterval(t);
  }, [live, loadLogs, loadCounts]);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Audit Trail</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Structured gateway logging with PII masking — credentials are redacted (<code className="rounded bg-black/40 px-1 font-mono text-xs text-emerald-300">••••••••</code>), emails partially masked.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/* live tail toggle */}
          <button
            onClick={() => setLive((v) => !v)}
            aria-pressed={live}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 font-mono text-[11px] transition-all",
              live
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-300 shadow-[0_0_12px_rgba(52,211,153,0.12)]"
                : "border-zinc-800 bg-black/40 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
            )}
            title={live ? "Live tail on — refreshing every 4s" : "Enable live tail (4s refresh)"}
          >
            <Activity className={cn("h-3 w-3", live && "animate-pulse")} />
            live
            {live && <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-emerald-400" />}
          </button>
          <Select value={event} onValueChange={(v) => { setEvent(v); setLoading(true); }}>
            <SelectTrigger className="h-8 w-auto min-w-[8.5rem] border-zinc-800 bg-black/40 font-mono text-[11px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
              {EVENT_TYPES.map((e) => (
                <SelectItem key={e} value={e}>{e}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={appId} onValueChange={(v) => { setAppId(v); setLoading(true); }}>
            <SelectTrigger className="h-8 w-auto min-w-[8.5rem] border-zinc-800 bg-black/40 font-mono text-[11px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
              <SelectItem value="all">all apps</SelectItem>
              {apps.map((a) => (
                <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </header>

      {/* event count chips */}
      <div className="flex flex-wrap items-center gap-1.5">
        {EVENT_TYPES.map((e) => {
          const n = e === "all" ? Object.values(counts).reduce((acc, x) => acc + x, 0) : counts[e] ?? 0;
          const active = event === e;
          return (
            <button
              key={e}
              onClick={() => { setEvent(e); setLoading(true); }}
              aria-pressed={active}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] transition-all",
                active ? cn("border-current/40 font-semibold", EVENT_COLORS[e] ?? EVENT_COLORS.execute) : "border-zinc-800 bg-black/30 text-zinc-500 hover:border-zinc-600 hover:text-zinc-300"
              )}
            >
              {e !== "all" && <span className={cn("h-1.5 w-1.5 rounded-full", active ? "bg-current" : "bg-zinc-600")} />}
              {e}
              <span className="rounded bg-black/40 px-1 tabular-nums">{n}</span>
            </button>
          );
        })}
        {lastTick && live && (
          <span className="ml-auto font-mono text-[10px] text-zinc-600">synced {new Date(lastTick).toLocaleTimeString()}</span>
        )}
      </div>

      <div className="overflow-hidden rounded-lg border bg-card/60">
        <div className="shadow-scroll max-h-[68vh] overflow-y-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-zinc-900/95 backdrop-blur">
              <tr className="border-b border-zinc-800 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
                <th className="px-4 py-2.5 font-medium">Time</th>
                <th className="px-3 py-2.5 font-medium">Event</th>
                <th className="px-3 py-2.5 font-medium">Request</th>
                <th className="hidden px-3 py-2.5 font-medium md:table-cell">Status</th>
                <th className="hidden px-3 py-2.5 font-medium lg:table-cell">Latency</th>
                <th className="hidden px-3 py-2.5 font-medium lg:table-cell">Source IP</th>
                <th className="hidden px-3 py-2.5 font-medium xl:table-cell">Params (masked)</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((a) => (
                <tr key={a.id} className="border-b border-zinc-800/50 font-mono text-[11px] last:border-0 hover:bg-white/2">
                  <td className="whitespace-nowrap px-4 py-2 text-zinc-500">{new Date(a.createdAt).toLocaleTimeString()} <span className="text-zinc-700">{new Date(a.createdAt).toLocaleDateString()}</span></td>
                  <td className="px-3 py-2">
                    <span className={`inline-flex rounded border px-1.5 py-0.5 text-[10px] ${EVENT_COLORS[a.event] ?? EVENT_COLORS.pipeline}`}>{a.event}</span>
                  </td>
                  <td className="max-w-0 px-3 py-2">
                    <div className="flex items-center gap-2">
                      <MethodBadge method={a.method} className="min-w-[52px] scale-90" />
                      <span className="truncate text-zinc-300">{a.path}</span>
                    </div>
                    {a.actionName && <div className="mt-0.5 truncate text-[10px] text-zinc-600">{a.actionName}</div>}
                  </td>
                  <td className="hidden px-3 py-2 md:table-cell"><StatusDot code={a.statusCode} /></td>
                  <td className="hidden px-3 py-2 text-zinc-400 lg:table-cell">{a.durationMs}ms</td>
                  <td className="hidden px-3 py-2 text-zinc-500 lg:table-cell">{a.sourceIp}</td>
                  <td className="hidden max-w-0 truncate px-3 py-2 text-zinc-600 xl:table-cell" title={a.paramsMasked}>{a.paramsMasked}</td>
                </tr>
              ))}
              {!loading && logs.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-14 text-center text-sm text-muted-foreground">
                    <ScrollText className="mx-auto mb-2 h-5 w-5 opacity-40" />
                    No audit entries for this filter.
                  </td>
                </tr>
              )}
              {loading && (
                <tr>
                  <td colSpan={7} className="px-4 py-14 text-center">
                    <Loader2 className="mx-auto h-5 w-5 animate-spin text-emerald-400" />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      <div className="font-mono text-[10px] text-zinc-600">
        showing {logs.length} most recent entries · retention: in-memory SQLite
        {live && <span className="ml-2 text-emerald-500/80">· live tail active</span>}
      </div>
    </div>
  );
}

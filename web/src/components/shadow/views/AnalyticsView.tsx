"use client";

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { MethodBadge, timeAgo } from "@/components/shadow/bits";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import type { AnalyticsDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  Activity, AlarmClock, ArrowDownRight, ArrowLeftRight, ArrowUpRight, BarChart3, Clock3, Cpu, Download, FileJson,
  Flame, Gauge, KeyRound, Layers3, Lightbulb, Rocket, Sheet, ShieldCheck, Table2, Timer, TrendingUp, Zap,
} from "lucide-react";

const WINDOWS = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7 days" },
  { id: "all", label: "all time" },
] as const;

const INSIGHT_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  "trending-up": TrendingUp,
  "trending-down": ArrowDownRight,
  alert: Flame,
  shield: ShieldCheck,
  timer: Timer,
  clock: Clock3,
  layers: Layers3,
  sparkles: Lightbulb,
};

function download(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function toCsv(rows: (string | number)[][]): string {
  return rows
    .map((r) =>
      r
        .map((c) => (typeof c === "string" && (c.includes(",") || c.includes("\"")) ? `"${c.replace(/"/g, '""')}"` : c))
        .join(",")
    )
    .join("\n");
}

function pctDelta(cur: number, prev: number): number | null {
  if (!prev) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

/** ▲/▼ percentage chip coloured by whether the movement is actually good. */
function DeltaChip({ cur, prev, goodWhenUp, suffix = "" }: { cur: number; prev: number; goodWhenUp: boolean; suffix?: string }) {
  if (!prev) return <span className="font-mono text-[9px] text-zinc-600">no baseline</span>;
  const pct = pctDelta(cur, prev);
  if (pct === null) return <span className="font-mono text-[9px] text-zinc-600">no baseline</span>;
  const flat = pct === 0;
  const good = flat ? null : pct > 0 === goodWhenUp;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 font-mono text-[10px] font-semibold",
        flat ? "text-zinc-500" : good ? "text-emerald-400" : "text-red-400"
      )}
      title={`previous window: ${prev}${suffix}`}
    >
      {flat ? "■" : pct > 0 ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
      {Math.abs(pct)}% vs prev
    </span>
  );
}

function KpiCard({ label, value, sub, icon: Icon, accent, delay }: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  icon: React.ComponentType<{ className?: string }>;
  accent: "emerald" | "cyan" | "amber" | "violet" | "red" | "zinc";
  delay: number;
}) {
  const accents: Record<string, string> = {
    emerald: "text-emerald-400 border-emerald-500/25 bg-emerald-500/10",
    cyan: "text-cyan-400 border-cyan-500/25 bg-cyan-500/10",
    amber: "text-amber-400 border-amber-500/25 bg-amber-500/10",
    violet: "text-violet-400 border-violet-500/25 bg-violet-500/10",
    red: "text-red-400 border-red-500/25 bg-red-500/10",
    zinc: "text-zinc-400 border-zinc-500/25 bg-zinc-500/10",
  };
  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay, duration: 0.25, ease: "easeOut" }}
      className="relative rounded-lg border bg-card/60 p-4"
    >
      <span className={cn("absolute right-3 top-3 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border", accents[accent])}>
        <Icon className="h-4 w-4" />
      </span>
      <div className="min-w-0">
        <div className="pr-10 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{label}</div>
        <div className="mt-1.5 truncate text-2xl font-bold tabular-nums">{value}</div>
        {sub && <div className="mt-1 text-[11px] leading-snug text-muted-foreground">{sub}</div>}
      </div>
    </motion.div>
  );
}

export function AnalyticsView({ onOpenAction }: { onOpenAction: (id: string) => void }) {
  const [win, setWin] = useState<(typeof WINDOWS)[number]["id"]>("24h");
  const [data, setData] = useState<AnalyticsDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [compareOn, setCompareOn] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      try {
        setCompareOn(localStorage.getItem("shadow.analyticsCompare.v1") !== "off");
      } catch {
        /* default on */
      }
    }, 0);
    return () => clearTimeout(t);
  }, []);

  function toggleCompare() {
    setCompareOn((v) => {
      const next = !v;
      try {
        localStorage.setItem("shadow.analyticsCompare.v1", next ? "on" : "off");
      } catch {
        /* in-memory only */
      }
      return next;
    });
  }

  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => {
        if (!cancelled) setLoading(true);
        return fetch(`/api/analytics?window=${win}`).then((r) => r.json());
      })
      .then((d: AnalyticsDTO) => {
        if (!cancelled) {
          setData(d);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [win]);

  if (!data) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
        <BarChart3 className="h-4 w-4 animate-pulse text-emerald-400" /> crunching gateway analytics…
      </div>
    );
  }

  const s = data.summary;
  const cmp = data.compare;
  const showCmp = compareOn && cmp !== null;
  const trend = s.trendPct;
  const maxLat = Math.max(1, ...data.latencyByAction.map((a) => a.p90));
  const heatMax = Math.max(1, ...data.heatmap.flatMap((d) => d.hours));
  const totalPipelineJobs = data.pipeline.reduce((n, p) => n + p.jobs, 0);

  function exportJson() {
    download(`shadow-analytics-${data!.window}-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), "application/json");
  }
  function exportTimelineCsv() {
    const csv = toCsv([
      ["bucket", "calls", "errors"],
      ...data!.hourly.map((h) => [h.bucket, h.count, h.errors]),
    ]);
    download(`shadow-timeline-${data!.window}.csv`, csv, "text/csv");
  }
  function exportLatencyCsv() {
    const csv = toCsv([
      ["method", "path", "name", "app", "calls", "p50_ms", "p90_ms", "max_ms", "avg_ms", "errors"],
      ...data!.latencyByAction.map((a) => [a.method, a.path, a.name, a.appName ?? "", a.count, a.p50, a.p90, a.max, a.avg, a.errors]),
    ]);
    download(`shadow-latency-${data!.window}.csv`, csv, "text/csv");
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <section className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.3em] text-emerald-400">
            <Activity className="h-3.5 w-3.5" /> analytics · audit-trail aggregation
          </div>
          <h1 className="mt-2 text-2xl font-bold tracking-tight md:text-3xl">
            Gateway <span className="text-emerald-400">Insights</span>
          </h1>
          <p className="mt-1 max-w-xl text-sm text-muted-foreground">
            Execution volume, latency percentiles, traffic heatmaps and auto-generated findings — aggregated from the PII-masked audit trail.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Time window" className="flex overflow-hidden rounded-lg border border-zinc-800 font-mono text-[11px]">
            {WINDOWS.map((w) => (
              <button
                key={w.id}
                onClick={() => setWin(w.id)}
                aria-pressed={win === w.id}
                className={cn(
                  "px-3.5 py-2 transition-colors",
                  win === w.id ? "bg-emerald-500/15 text-emerald-300" : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"
                )}
              >
                {w.label}
              </button>
            ))}
          </div>
          <button
            onClick={toggleCompare}
            aria-pressed={compareOn}
            title={win === "all" ? "Comparison needs a bounded window" : "Compare KPIs against the previous window of the same length"}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 font-mono text-[11px] transition-colors",
              compareOn && win !== "all"
                ? "border-cyan-500/40 bg-cyan-500/10 text-cyan-300"
                : "border-zinc-800 text-zinc-500 hover:border-zinc-600 hover:text-zinc-300"
            )}
          >
            <ArrowLeftRight className="h-3 w-3" /> Δ compare
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className="h-9 border-emerald-500/40 bg-emerald-500/8 font-mono text-xs text-emerald-300 hover:bg-emerald-500/15 hover:text-emerald-200">
                <Download className="mr-1.5 h-3.5 w-3.5" /> Export
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="border-zinc-800 bg-zinc-950 font-mono text-xs">
              <DropdownMenuLabel className="text-[10px] uppercase tracking-widest text-zinc-500">analytics · {win}</DropdownMenuLabel>
              <DropdownMenuItem onClick={exportJson} className="gap-2 aria-selected:bg-emerald-500/10">
                <FileJson className="h-3.5 w-3.5 text-emerald-400" /> report.json — full snapshot
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-zinc-800" />
              <DropdownMenuItem onClick={exportTimelineCsv} className="gap-2 aria-selected:bg-emerald-500/10">
                <Table2 className="h-3.5 w-3.5 text-cyan-400" /> timeline.csv — volume + errors
              </DropdownMenuItem>
              <DropdownMenuItem onClick={exportLatencyCsv} className="gap-2 aria-selected:bg-emerald-500/10">
                <Sheet className="h-3.5 w-3.5 text-violet-400" /> latency.csv — p50/p90/max per endpoint
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </section>

      {/* KPI row */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <KpiCard
          label="Executions"
          value={loading ? "…" : s.executions}
          icon={Zap}
          accent="emerald"
          delay={0.02}
          sub={
            trend === null ? (
              "no prior-window baseline"
            ) : (
              <span className={cn("inline-flex items-center gap-1 font-mono", trend >= 0 ? "text-emerald-400" : "text-amber-400")}>
                {trend >= 0 ? <ArrowUpRight className="h-3 w-3" /> : <ArrowDownRight className="h-3 w-3" />}
                {Math.abs(trend)}% vs prev
              </span>
            )
          }
        />
        <KpiCard
          label="Error rate"
          value={loading ? "…" : `${s.errorRate}%`}
          icon={Flame}
          accent={s.errorRate > 15 ? "red" : s.errorRate > 0 ? "amber" : "emerald"}
          delay={0.06}
          sub={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{data.statusBreakdown.map((x) => `${x.count} ${x.code}`).join(" · ") || "no calls"}</span>
              {showCmp && <DeltaChip cur={s.errorRate} prev={cmp!.errorRate} goodWhenUp={false} suffix="%" />}
            </span>
          }
        />
        <KpiCard
          label="Avg latency"
          value={loading ? "…" : `${s.avgLatencyMs}ms`}
          icon={Gauge}
          accent="cyan"
          delay={0.1}
          sub={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>mean across replays</span>
              {showCmp && <DeltaChip cur={s.avgLatencyMs} prev={cmp!.avgLatencyMs} goodWhenUp={false} suffix="ms" />}
            </span>
          }
        />
        <KpiCard
          label="p90 latency"
          value={loading ? "…" : `${s.p90LatencyMs}ms`}
          icon={Timer}
          accent="violet"
          delay={0.14}
          sub={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>95% of calls faster</span>
              {showCmp && <DeltaChip cur={s.p90LatencyMs} prev={cmp!.p90LatencyMs} goodWhenUp={false} suffix="ms" />}
            </span>
          }
        />
        <KpiCard
          label="Unique paths"
          value={loading ? "…" : s.uniquePaths}
          icon={Layers3}
          accent="cyan"
          delay={0.18}
          sub={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>distinct endpoints hit</span>
              {showCmp && <DeltaChip cur={s.uniquePaths} prev={cmp!.uniquePaths} goodWhenUp />}
            </span>
          }
        />
        <KpiCard label="Busiest hour" value={loading ? "…" : s.busiestHour ?? "—"} icon={AlarmClock} accent="amber" delay={0.22} sub="peak hour · UTC" />
      </section>

      {/* A/B window comparison strip */}
      {showCmp && (
        <motion.section
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: "easeOut" }}
          className="rounded-lg border border-cyan-500/20 bg-cyan-500/[0.03] p-4"
          aria-label="Window comparison"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-widest text-cyan-300">
              <ArrowLeftRight className="h-3 w-3" /> window comparison · {win} vs {cmp!.label}
            </h3>
            <span className="font-mono text-[9px] text-zinc-600">green = healthier than the previous window</span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {(
              [
                { k: "executions", cur: s.executions, prev: cmp!.executions, fmt: (v: number) => String(v), goodWhenUp: true },
                { k: "error rate", cur: s.errorRate, prev: cmp!.errorRate, fmt: (v: number) => `${v}%`, goodWhenUp: false, pp: true },
                { k: "avg latency", cur: s.avgLatencyMs, prev: cmp!.avgLatencyMs, fmt: (v: number) => `${v}ms`, goodWhenUp: false },
                { k: "p90 latency", cur: s.p90LatencyMs, prev: cmp!.p90LatencyMs, fmt: (v: number) => `${v}ms`, goodWhenUp: false },
                { k: "unique paths", cur: s.uniquePaths, prev: cmp!.uniquePaths, fmt: (v: number) => String(v), goodWhenUp: true },
              ] as const
            ).map((m) => {
              const raw = "pp" in m && m.pp ? m.cur - m.prev : pctDelta(m.cur, m.prev);
              const flat = raw === 0;
              const good = flat ? null : (raw as number) > 0 === m.goodWhenUp;
              const noBase = m.prev === 0 && m.cur > 0;
              return (
                <div key={m.k} className="rounded-md border border-zinc-800/80 bg-black/30 px-3 py-2.5">
                  <div className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">{m.k}</div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="text-lg font-bold tabular-nums text-zinc-100">{m.fmt(m.cur)}</span>
                    <span className="font-mono text-[10px] text-zinc-600">← {noBase ? "—" : m.fmt(m.prev)}</span>
                  </div>
                  <div
                    className={cn(
                      "mt-1 font-mono text-[10px] font-semibold",
                      noBase ? "text-zinc-600" : flat ? "text-zinc-500" : good ? "text-emerald-400" : "text-red-400"
                    )}
                  >
                    {noBase ? "new activity" : flat ? "■ unchanged" : `${(raw as number) > 0 ? "▲ +" : "▼ "}${"pp" in m && m.pp ? `${raw}pp` : `${Math.abs(raw as number)}%`} vs prev`}
                  </div>
                </div>
              );
            })}
          </div>
        </motion.section>
      )}

      {/* Volume timeline */}
      <section className="rounded-lg border bg-card/60 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Execution volume · {win === "24h" ? "per hour" : win === "7d" ? "per 6h" : "per day"}</h3>
          <span className="flex items-center gap-3 font-mono text-[10px] text-zinc-500">
            <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm bg-emerald-400" /> calls</span>
            <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-sm bg-red-400" /> errors (4xx/5xx)</span>
          </span>
        </div>
        <div className="h-64">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data.hourly} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
              <defs>
                <linearGradient id="anVol" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#34d399" stopOpacity={0.45} />
                  <stop offset="100%" stopColor="#34d399" stopOpacity={0.02} />
                </linearGradient>
                <linearGradient id="anErr" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#f87171" stopOpacity={0.4} />
                  <stop offset="100%" stopColor="#f87171" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#ffffff10" vertical={false} />
              <XAxis dataKey="label" tick={{ fill: "#71717a", fontSize: 9, fontFamily: "monospace" }} axisLine={false} tickLine={false} minTickGap={24} />
              <YAxis tick={{ fill: "#71717a", fontSize: 10 }} axisLine={false} tickLine={false} allowDecimals={false} />
              <Tooltip
                contentStyle={{ background: "#0b0f0d", border: "1px solid #274", borderRadius: 8, fontSize: 11, fontFamily: "monospace" }}
                cursor={{ stroke: "#34d39955", strokeWidth: 1 }}
              />
              <Area type="monotone" dataKey="count" name="calls" stroke="#34d399" strokeWidth={2} fill="url(#anVol)" />
              <Area type="monotone" dataKey="errors" name="errors" stroke="#f87171" strokeWidth={1.5} fill="url(#anErr)" />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </section>

      {/* Latency leaderboard + heatmap */}
      <section className="grid gap-4 xl:grid-cols-2">
        <div className="rounded-lg border bg-card/60 p-4">
          <h3 className="mb-1 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Latency percentiles per endpoint</h3>
          <p className="mb-3 text-[11px] text-muted-foreground">Top endpoints by call volume · p50 / p90 spread · click to open</p>
          {data.latencyByAction.length === 0 ? (
            <div className="flex h-40 flex-col items-center justify-center gap-1.5 rounded-md border border-dashed text-center text-xs text-muted-foreground">
              <Timer className="h-4 w-4 opacity-40" />
              no executions in this window
            </div>
          ) : (
            <div className="space-y-1">
              {data.latencyByAction.map((a, i) => (
                <motion.button
                  key={a.actionId ?? `${a.method} ${a.path}`}
                  initial={{ opacity: 0, x: -8 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: 0.04 * i, duration: 0.2 }}
                  onClick={() => a.actionId && onOpenAction(a.actionId)}
                  className="group block w-full rounded px-2 py-2 text-left transition-colors hover:bg-white/4"
                >
                  <div className="flex items-center gap-2">
                    <MethodBadge method={a.method} className="min-w-[48px] scale-90" />
                    <span className="min-w-0 flex-1 truncate text-xs text-zinc-200 group-hover:text-emerald-300">{a.name}</span>
                    {a.errors > 0 && <span className="rounded border border-red-500/40 bg-red-500/10 px-1 font-mono text-[9px] text-red-400">{a.errors} err</span>}
                    <span className="font-mono text-[10px] text-zinc-500">{a.count} calls</span>
                  </div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-black/50">
                      <motion.div
                        className="absolute inset-y-0 left-0 rounded-full bg-cyan-400/30"
                        initial={{ width: 0 }}
                        animate={{ width: `${(a.p50 / maxLat) * 100}%` }}
                        transition={{ delay: 0.08 + 0.05 * i, duration: 0.4 }}
                      />
                      <motion.div
                        className="absolute inset-y-0 left-0 rounded-full bg-violet-400/60"
                        initial={{ width: 0 }}
                        animate={{ width: `${(a.p90 / maxLat) * 100}%` }}
                        transition={{ delay: 0.12 + 0.05 * i, duration: 0.5 }}
                      />
                    </div>
                    <span className="w-8 text-right font-mono text-[9px] text-cyan-400/90" title="p50">{a.p50}ms</span>
                    <span className="w-10 text-right font-mono text-[9px] text-violet-300" title="p90">{a.p90}ms</span>
                    <span className="w-12 text-right font-mono text-[9px] text-zinc-600" title="max">{a.max}ms max</span>
                  </div>
                </motion.button>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-card/60 p-4">
          <div className="mb-1 flex items-center justify-between">
            <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Traffic heatmap · last 7 days</h3>
            <span className="flex items-center gap-1 font-mono text-[9px] text-zinc-600">
              low
              {[0.12, 0.3, 0.55, 0.8, 1].map((o) => (
                <span key={o} className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: `rgba(52, 211, 153, ${o})` }} />
              ))}
              high
            </span>
          </div>
          <p className="mb-3 text-[11px] text-muted-foreground">Hour-of-day × day execution density (UTC hours · UTC day labels)</p>
          <div className="overflow-x-auto pb-1">
            <div className="min-w-[560px]">
              <div className="mb-1 grid grid-cols-[36px_repeat(24,1fr)] gap-[2px] font-mono text-[8px] text-zinc-600">
                <span />
                {Array.from({ length: 24 }, (_, h) => (
                  <span key={h} className="text-center">{h % 3 === 0 ? String(h).padStart(2, "0") : ""}</span>
                ))}
              </div>
              {data.heatmap.map((row, ri) => (
                <motion.div
                  key={row.day}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ delay: 0.05 * ri }}
                  className="mb-[2px] grid grid-cols-[36px_repeat(24,1fr)] items-center gap-[2px]"
                >
                  <span className="font-mono text-[9px] text-zinc-500">{row.weekday} {row.day.slice(5)}</span>
                  {row.hours.map((v, h) => (
                    <span
                      key={h}
                      title={`${row.day} ${String(h).padStart(2, "0")}:00 — ${v} call${v === 1 ? "" : "s"}`}
                      className="aspect-square w-full rounded-[2px] transition-transform hover:scale-125 hover:ring-1 hover:ring-emerald-400/60"
                      style={{
                        background: v === 0 ? "rgba(255,255,255,0.04)" : `rgba(52, 211, 153, ${0.12 + 0.88 * Math.sqrt(v / heatMax)})`,
                      }}
                    />
                  ))}
                </motion.div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* App share + pipeline + keys */}
      <section className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-lg border bg-card/60 p-4">
          <h3 className="mb-3 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Traffic share by app</h3>
          {data.appShare.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">no traffic attributed yet</div>
          ) : (
            <div className="space-y-2.5">
              {data.appShare.map((a, i) => (
                <div key={a.appId}>
                  <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate font-medium">{a.name}</span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                      {a.executions} calls · {a.sharePct}%
                      {a.errorRate > 0 && <span className="ml-1.5 text-amber-400">{a.errorRate}% err</span>}
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-black/50">
                    <motion.div
                      className="h-full rounded-full bg-gradient-to-r from-emerald-500/70 to-emerald-400"
                      initial={{ width: 0 }}
                      animate={{ width: `${a.sharePct}%` }}
                      transition={{ delay: 0.06 * i, duration: 0.5, ease: "easeOut" }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-card/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Pipeline performance</h3>
            <Rocket className="h-3.5 w-3.5 text-zinc-600" />
          </div>
          {data.pipeline.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">no completed jobs yet</div>
          ) : (
            <div className="space-y-2">
              {data.pipeline.map((p) => (
                <div key={p.mode} className="rounded-md border border-zinc-800/70 bg-black/25 p-2.5">
                  <div className="flex items-center justify-between">
                    <span className={cn(
                      "inline-flex h-5 items-center rounded border px-1.5 font-mono text-[10px] font-bold uppercase",
                      p.mode === "static" ? "border-zinc-600 text-zinc-300" : "border-violet-500/40 text-violet-400"
                    )}>
                      {p.mode}
                    </span>
                    <span className={cn("font-mono text-[10px]", p.successRate === 100 ? "text-emerald-400" : "text-amber-400")}>{p.successRate}% ok</span>
                  </div>
                  <div className="mt-2 grid grid-cols-3 gap-2 font-mono text-[10px]">
                    <div><span className="block text-zinc-500">jobs</span><span className="text-xs font-bold">{p.jobs}</span></div>
                    <div><span className="block text-zinc-500">avg dur</span><span className="text-xs font-bold text-cyan-400">{p.avgDurationSec}s</span></div>
                    <div><span className="block text-zinc-500">avg found</span><span className="text-xs font-bold text-emerald-400">{p.avgActionsFound}</span></div>
                  </div>
                </div>
              ))}
              <div className="pt-0.5 text-right font-mono text-[9px] text-zinc-600">{totalPipelineJobs} completed jobs analyzed</div>
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-card/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">API key usage</h3>
            <KeyRound className="h-3.5 w-3.5 text-zinc-600" />
          </div>
          {data.keyUsage.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">no keys issued</div>
          ) : (
            <div className="space-y-1.5">
              {data.keyUsage.map((k) => {
                const max = data.keyUsage[0]?.callCount || 1;
                return (
                  <div key={k.prefix} className="group relative overflow-hidden rounded border border-zinc-800/70 bg-black/25 px-2.5 py-2">
                    <span
                      className="absolute inset-y-0 left-0 bg-emerald-500/8"
                      style={{ width: `${Math.max(6, (k.callCount / max) * 100)}%` }}
                    />
                    <span className="relative flex items-center gap-2">
                      <Cpu className={cn("h-3 w-3 shrink-0", k.active ? "text-emerald-400" : "text-zinc-600")} />
                      <span className="min-w-0 flex-1 truncate text-[11px]">{k.name}</span>
                      <span className="font-mono text-[9px] text-zinc-600">{k.prefix}</span>
                      <span className="font-mono text-[11px] font-bold text-emerald-400">{k.callCount}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Auto insights */}
      <section className="relative overflow-hidden rounded-lg border border-emerald-500/20 bg-gradient-to-br from-emerald-950/25 via-card to-card p-4">
        <div className="grid-bg absolute inset-0 opacity-40" />
        <div className="relative">
          <div className="mb-3 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-emerald-400">
            <Lightbulb className="h-3.5 w-3.5" /> auto-generated insights
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {data.insights.map((ins, i) => {
              const Icon = INSIGHT_ICONS[ins.icon] ?? Lightbulb;
              return (
                <motion.div
                  key={i}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.05 * i, duration: 0.25 }}
                  className={cn(
                    "flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-xs",
                    ins.kind === "warn" && "border-amber-500/30 bg-amber-500/8 text-amber-200",
                    ins.kind === "good" && "border-emerald-500/30 bg-emerald-500/8 text-emerald-200",
                    ins.kind === "info" && "border-zinc-800 bg-black/25 text-zinc-300"
                  )}
                >
                  <Icon className={cn(
                    "mt-0.5 h-3.5 w-3.5 shrink-0",
                    ins.kind === "warn" && "text-amber-400",
                    ins.kind === "good" && "text-emerald-400",
                    ins.kind === "info" && "text-zinc-500"
                  )} />
                  <span className="leading-relaxed">{ins.text}</span>
                </motion.div>
              );
            })}
          </div>
          <div className="mt-3 font-mono text-[9px] text-zinc-600">
            window start {new Date(data.from).toLocaleString()} · aggregated from {s.executions} execute events ({timeAgo(data.from)})
          </div>
        </div>
      </section>
    </div>
  );
}

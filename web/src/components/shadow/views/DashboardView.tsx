"use client";

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Bar, BarChart, CartesianGrid, Cell, Area, AreaChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { StatCard, BandBadge, MethodBadge, timeAgo, StatusDot, DashboardSkeleton } from "@/components/shadow/bits";
import type { AppDTO, AuditDTO, JobDTO, StatsDTO } from "@/lib/types";
import { Boxes, FlaskConical, Gauge, Layers, Radio, ShieldAlert, TrendingUp, Zap } from "lucide-react";

const BAND_COLORS = ["#34d399", "#fbbf24", "#f87171"];
const CODE_COLORS: Record<string, string> = { "2xx": "#34d399", "3xx": "#22d3ee", "4xx": "#fbbf24", "5xx": "#f87171" };

export function DashboardView({ onNavigate, onOpenAction }: { onNavigate: (v: string, appId?: string) => void; onOpenAction: (id: string) => void }) {
  const [stats, setStats] = useState<StatsDTO | null>(null);
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [jobs, setJobs] = useState<JobDTO[]>([]);
  const [audit, setAudit] = useState<AuditDTO[]>([]);

  useEffect(() => {
    async function load() {
      const [s, a, j, au] = await Promise.all([fetch("/api/stats").then((r) => r.json()), fetch("/api/apps").then((r) => r.json()), fetch("/api/jobs").then((r) => r.json()), fetch("/api/audit?limit=8").then((r) => r.json())]);
      setStats(s);
      setApps(a);
      setJobs(j.slice(0, 4));
      setAudit(au.logs ?? []);
    }
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, []);

  if (!stats) {
    return <DashboardSkeleton />;
  }

  return (
    <div className="space-y-6">
      {/* Hero */}
      <section className="scanlines panel-glow relative overflow-hidden rounded-xl border border-emerald-500/20 bg-gradient-to-br from-emerald-950/40 via-card to-card p-6 md:p-8">
        <div className="grid-bg absolute inset-0 opacity-60" />
        <div className="relative">
          <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.3em] text-emerald-400">
            <span className="pulse-dot inline-block h-2 w-2 rounded-full bg-emerald-400" />
            gateway online · m8 dashboard
          </div>
          <h1 className="glow-emerald mt-3 text-2xl font-bold tracking-tight md:text-4xl">
            Shadow <span className="text-emerald-400">APK</span> Gateway
          </h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground md:text-base">
            Turn Android APKs into executable, documented APIs. Static bytecode parsers + optional Frida instrumentation → merged action catalog →
            OpenAPI 3.1 → live gateway with auth, audit and rate limiting.
          </p>
          <div className="mt-4 flex flex-wrap gap-2 font-mono text-[10px] text-zinc-400">
            {["5 static parsers", "Frida hooks + TLS bypass", "URL clustering", "confidence scoring", "OpenAPI 3.1", "HAR replay", "token-bucket limiter"].map((f) => (
              <span key={f} className="rounded-full border border-zinc-700/70 bg-black/30 px-2.5 py-1">
                {f}
              </span>
            ))}
          </div>
        </div>
      </section>

      {/* Stat cards */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {[
          { label: "Apps indexed", value: stats.apps, sub: `${stats.jobsRunning} jobs running`, icon: Boxes, accent: "emerald" as const },
          { label: "API actions", value: stats.actions, sub: `${stats.approved} approved`, icon: Layers, accent: "cyan" as const },
          { label: "Avg confidence", value: stats.avgConfidence.toFixed(2), sub: "0.0 → 1.0 scale", icon: Gauge, accent: "emerald" as const },
          { label: "Dynamic verified", value: stats.dynamicVerified, sub: "Frida-captured", icon: Radio, accent: "violet" as const },
          { label: "Risk-flagged", value: stats.riskActions, sub: "login/payment/2fa/pii", icon: ShieldAlert, accent: "amber" as const },
          { label: "Executions 24h", value: stats.executions24h, sub: "via gateway", icon: TrendingUp, accent: "red" as const },
        ].map((cfg, i) => (
          <motion.div
            key={cfg.label}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05 * i, duration: 0.25, ease: "easeOut" }}
          >
            <StatCard {...cfg} />
          </motion.div>
        ))}
      </section>

      {/* Charts row */}
      <section className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-lg border bg-card/60 p-4">
          <h3 className="mb-1 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Confidence distribution</h3>
          <div className="mb-2 flex flex-wrap gap-2">
            {stats.confidenceHistogram.map((h, i) => (
              <span key={h.band} className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400">
                <span className="inline-block h-2 w-2 rounded-sm" style={{ background: BAND_COLORS[i] }} />
                {h.band.split(" ")[1]}: <span className="font-mono font-semibold text-zinc-200">{h.count}</span>
              </span>
            ))}
          </div>
          <div className="h-44">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={stats.confidenceHistogram} dataKey="count" nameKey="band" innerRadius={45} outerRadius={65} paddingAngle={4} stroke="none">
                  {stats.confidenceHistogram.map((_, i) => (
                    <Cell key={i} fill={BAND_COLORS[i]} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{ background: "#0b0f0d", border: "1px solid #274", borderRadius: 8, fontSize: 11, fontFamily: "monospace" }}
                  labelStyle={{ color: "#a7f3d0" }}
                />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-lg border bg-card/60 p-4">
          <h3 className="mb-3 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Evidence by parser source</h3>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={stats.sourceBreakdown} layout="vertical" margin={{ left: 18 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#ffffff10" horizontal={false} />
                <XAxis type="number" tick={{ fill: "#71717a", fontSize: 10 }} axisLine={false} tickLine={false} allowDecimals={false} />
                <YAxis type="category" dataKey="source" tick={{ fill: "#a1a1aa", fontSize: 10, fontFamily: "monospace" }} axisLine={false} tickLine={false} width={62} />
                <Tooltip contentStyle={{ background: "#0b0f0d", border: "1px solid #274", borderRadius: 8, fontSize: 11, fontFamily: "monospace" }} cursor={{ fill: "#ffffff08" }} />
                <Bar dataKey="count" fill="#34d399" radius={[0, 4, 4, 0]} barSize={14} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-lg border bg-card/60 p-4">
          <h3 className="mb-3 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Gateway executions (7 days)</h3>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={stats.executionsByDay}>
                <defs>
                  <linearGradient id="exec" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#34d399" stopOpacity={0.5} />
                    <stop offset="100%" stopColor="#34d399" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#ffffff10" vertical={false} />
                <XAxis dataKey="day" tick={{ fill: "#71717a", fontSize: 9 }} tickFormatter={(d: string) => d.slice(5)} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: "#71717a", fontSize: 10 }} axisLine={false} tickLine={false} allowDecimals={false} width={24} />
                <Tooltip contentStyle={{ background: "#0b0f0d", border: "1px solid #274", borderRadius: 8, fontSize: 11, fontFamily: "monospace" }} />
                <Area type="monotone" dataKey="count" stroke="#34d399" strokeWidth={2} fill="url(#exec)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </section>

      {/* Lists row: jobs / top actions / activity */}
      <section className="grid gap-4 lg:grid-cols-3">
        {/* Recent jobs */}
        <div className="rounded-lg border bg-card/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Recent pipeline jobs</h3>
            <button onClick={() => onNavigate("pipeline")} className="font-mono text-[10px] uppercase tracking-widest text-emerald-400 hover:underline">
              open pipeline →
            </button>
          </div>
          <div className="space-y-2">
            {jobs.map((j) => (
              <div key={j.id} className="flex items-center gap-3 rounded-md border border-zinc-800/70 bg-black/25 px-3 py-2">
                <span className={`inline-flex h-6 items-center rounded border px-1.5 font-mono text-[10px] font-bold uppercase ${j.mode === "static" ? "border-zinc-600 text-zinc-300" : "border-violet-500/40 text-violet-400"}`}>
                  {j.mode}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium">{j.fileName}</div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {j.status === "done" ? `${j.actionsFound} actions` : j.stage} · {timeAgo(j.createdAt)}
                  </div>
                </div>
                <span className={`font-mono text-[10px] uppercase ${j.status === "done" ? "text-emerald-400" : "text-amber-400"}`}>{j.status === "done" ? <FlaskConical className="h-3.5 w-3.5" /> : `${j.progress}%`}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Top executed actions — audit aggregation */}
        <div className="rounded-lg border bg-card/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Top executed actions</h3>
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-zinc-500">
              24h
              {stats.errorRates.length > 0 && (
                <span className="inline-flex items-center gap-1">
                  {stats.errorRates.map((e) => (
                    <span key={e.code} className="inline-flex items-center gap-0.5">
                      <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: CODE_COLORS[e.code] ?? "#71717a" }} />
                      {e.count} {e.code}
                    </span>
                  ))}
                </span>
              )}
            </span>
          </div>
          {stats.topActions.length === 0 ? (
            <div className="flex h-32 flex-col items-center justify-center gap-1.5 rounded-md border border-dashed text-center text-xs text-muted-foreground">
              <TrendingUp className="h-4 w-4 opacity-40" />
              no gateway executions yet — run one from an action drawer
            </div>
          ) : (
            <div className="space-y-1">
              {stats.topActions.map((a, i) => {
                const max = stats.topActions[0]?.count || 1;
                return (
                  <motion.button
                    key={a.actionId ?? a.path}
                    initial={{ opacity: 0, x: -8 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: 0.05 * i, duration: 0.22 }}
                    onClick={() => a.actionId && onOpenAction(a.actionId)}
                    className="group relative block w-full overflow-hidden rounded px-2 py-1.5 text-left transition-colors hover:bg-white/4"
                    title={`${a.method} ${a.path} — ${a.count} calls · avg ${a.avgLatencyMs}ms`}
                  >
                    {/* relative volume bar */}
                    <motion.span
                      className="absolute inset-y-0 left-0 rounded bg-emerald-500/10 group-hover:bg-emerald-500/16"
                      initial={{ width: 0 }}
                      animate={{ width: `${Math.max(8, (a.count / max) * 100)}%` }}
                      transition={{ delay: 0.1 + 0.06 * i, duration: 0.5, ease: "easeOut" }}
                    />
                    <span className="relative flex items-center gap-2">
                      <span className="w-4 shrink-0 font-mono text-[10px] font-bold text-zinc-600">{i + 1}</span>
                      <MethodBadge method={a.method} className="min-w-[48px] scale-90" />
                      <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-200 group-hover:text-emerald-300">{a.name}</span>
                      {a.appName && <span className="hidden max-w-24 truncate rounded bg-black/40 px-1.5 py-0.5 font-mono text-[9px] text-zinc-500 md:inline">{a.appName}</span>}
                      <span className="w-14 shrink-0 text-right font-mono text-[10px] text-zinc-500">{a.avgLatencyMs}ms</span>
                      <span className="w-6 shrink-0 text-right font-mono text-[11px] font-bold text-emerald-400">{a.count}</span>
                    </span>
                  </motion.button>
                );
              })}
              <div className="mt-1.5 flex justify-between px-2 font-mono text-[9px] text-zinc-600">
                <span>calls ranked by audit volume</span>
                <button onClick={() => onNavigate("audit")} className="uppercase tracking-widest text-emerald-500/80 hover:underline">audit trail →</button>
              </div>
            </div>
          )}
        </div>

        {/* Recent audit */}
        <div className="rounded-lg border bg-card/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Latest gateway activity</h3>
            <button onClick={() => onNavigate("audit")} className="font-mono text-[10px] uppercase tracking-widest text-emerald-400 hover:underline">
              full audit log →
            </button>
          </div>
          <div className="space-y-1.5">
            {audit.map((a) => (
              <div key={a.id} className="flex items-center gap-2.5 rounded px-2 py-1.5 font-mono text-[11px] hover:bg-white/3">
                <MethodBadge method={a.method} className="min-w-[56px] scale-90" />
                <span className="min-w-0 flex-1 truncate text-zinc-300">{a.path}</span>
                <StatusDot code={a.statusCode} />
                <span className="hidden w-14 text-right text-zinc-600 sm:inline">{timeAgo(a.createdAt)}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Apps mini-grid */}
      <section>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Indexed applications</h3>
          <button onClick={() => onNavigate("apps")} className="font-mono text-[10px] uppercase tracking-widest text-emerald-400 hover:underline">
            explore catalog →
          </button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {apps.map((app, i) => (
            <motion.button
              key={app.id}
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.06 * i, duration: 0.25, ease: "easeOut" }}
              onClick={() => onNavigate("apps", app.id)}
              className="group rounded-lg border bg-card/60 p-4 text-left transition-all hover:-translate-y-0.5 hover:border-emerald-500/40 hover:shadow-[0_8px_30px_rgba(52,211,153,0.09)]"
            >
              <div className="flex items-center justify-between">
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-emerald-500/25 bg-emerald-500/10 font-mono text-[10px] font-bold text-emerald-400">
                    {app.name.slice(0, 2).toUpperCase()}
                  </span>
                  <span className="truncate font-semibold group-hover:text-emerald-400">{app.name}</span>
                </span>
                <BandBadge band={app.stats && app.stats.avgConfidence >= 0.75 ? "high" : app.stats && app.stats.avgConfidence >= 0.4 ? "medium" : "low"} />
              </div>
              <div className="mt-2.5 font-mono text-[11px] text-muted-foreground">{app.packageName} · v{app.version}</div>
              <div className="mt-3 grid grid-cols-3 gap-2 font-mono text-[10px]">
                <div className="rounded border border-zinc-800 bg-black/25 px-2 py-1.5">
                  <span className="block text-zinc-500">actions</span>
                  <span className="text-sm font-bold text-emerald-400">{app.stats?.actions ?? 0}</span>
                </div>
                <div className="rounded border border-zinc-800 bg-black/25 px-2 py-1.5">
                  <span className="block text-zinc-500">approved</span>
                  <span className="text-sm font-bold text-emerald-400">{app.stats?.approved ?? 0}</span>
                </div>
                <div className="rounded border border-zinc-800 bg-black/25 px-2 py-1.5">
                  <span className="block text-zinc-500">dynamic</span>
                  <span className="text-sm font-bold text-violet-400">{app.stats?.dynamicVerified ?? 0}</span>
                </div>
              </div>
            </motion.button>
          ))}
        </div>
      </section>
    </div>
  );
}

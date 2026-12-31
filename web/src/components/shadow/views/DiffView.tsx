"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BandBadge, ConfidenceMeter, MethodBadge, RiskTag, SourceChip, StatusBadge } from "@/components/shadow/bits";
import type { ActionDTO, AppDTO, DiffDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import { ArrowLeftRight, Equal, GitCompareArrows, Layers, Loader2, Minus, Plus, Radio, ShieldAlert } from "lucide-react";

interface MatrixResponse {
  matrix: { id: string; name: string; cells: { appId: string; similarity: number; matched: number; union: number }[] }[];
}

export function DiffView({ onOpenAction }: { onOpenAction: (id: string) => void }) {
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [leftId, setLeftId] = useState<string | null>(null);
  const [rightId, setRightId] = useState<string | null>(null);
  const [diffState, setDiffState] = useState<{ key: string; data: DiffDTO | null } | null>(null);
  const [matrix, setMatrix] = useState<MatrixResponse | null>(null);

  useEffect(() => {
    fetch("/api/apps")
      .then((r) => r.json())
      .then((a: AppDTO[]) => {
        setApps(a);
        if (a.length >= 2) {
          // default: the two most recently created apps (usually share template lineage → interesting diff)
          const byNewest = [...a].sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1));
          setLeftId(byNewest[1].id);
          setRightId(byNewest[0].id);
        } else if (a.length === 1) {
          setLeftId(a[0].id);
        }
      });
    fetch("/api/diff/matrix")
      .then((r) => r.json())
      .then(setMatrix)
      .catch(() => {});
  }, []);

  const activeKey = leftId && rightId && leftId !== rightId ? `${leftId}:${rightId}` : null;

  useEffect(() => {
    if (!activeKey) return;
    let cancelled = false;
    const [l, r] = activeKey.split(":");
    fetch(`/api/diff?left=${l}&right=${r}`)
      .then((r2) => r2.json())
      .then((d) => {
        if (!cancelled) setDiffState({ key: activeKey, data: d.error ? null : d });
      })
      .catch(() => {
        if (!cancelled) setDiffState({ key: activeKey, data: null });
      });
    return () => {
      cancelled = true;
    };
  }, [activeKey]);

  const loading = activeKey !== null && (!diffState || diffState.key !== activeKey);
  const diff = diffState?.key === activeKey ? diffState.data : null;

  const matrixApps = matrix?.matrix ?? [];

  function swap() {
    if (!leftId || !rightId) return;
    setLeftId(rightId);
    setRightId(leftId);
  }

  function heatColor(sim: number): string {
    if (sim >= 0.8) return "bg-emerald-500/70 text-black";
    if (sim >= 0.5) return "bg-emerald-500/45 text-emerald-100";
    if (sim >= 0.25) return "bg-amber-500/40 text-amber-100";
    if (sim > 0) return "bg-red-500/30 text-red-100";
    return "bg-zinc-800/70 text-zinc-500";
  }

  if (apps.length < 2) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-20 text-center text-sm text-muted-foreground">
        <GitCompareArrows className="h-6 w-6 opacity-40" />
        Diffing needs at least two indexed apps. Run another pipeline job first.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-xl font-bold tracking-tight md:text-2xl">Multi-APK Diffing</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Compare API surfaces across applications. Paths are normalized (<code className="rounded bg-black/40 px-1 font-mono text-xs text-emerald-300">{"{user_id}"} → {"{*}"}</code>) and matched by method + template.
        </p>
      </header>

      {/* Similarity heat matrix */}
      {matrixApps.length > 1 && (
        <section className="rounded-xl border bg-card/60 p-4">
          <h2 className="mb-3 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            <Layers className="h-3.5 w-3.5 text-emerald-400" /> API surface similarity matrix
          </h2>
          <div className="shadow-scroll overflow-x-auto pb-1">
            <table className="border-separate border-spacing-1 text-[11px]">
              <thead>
                <tr>
                  <th className="px-2" />
                  {matrixApps.map((m) => (
                    <th key={m.id} className="max-w-24 truncate px-2 pb-1 font-mono text-[9px] font-medium text-zinc-400" title={m.name}>
                      {m.name.split(" ")[0]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrixApps.map((row) => (
                  <tr key={row.id}>
                    <td className="max-w-28 truncate px-2 text-right font-mono text-[9px] text-zinc-400" title={row.name}>
                      {row.name.split(" ")[0]}
                    </td>
                    {row.cells.map((cell) => (
                      <td key={cell.appId}>
                        <button
                          className={cn(
                            "flex h-9 w-16 items-center justify-center rounded font-mono text-[10px] font-bold transition-transform hover:scale-105",
                            heatColor(cell.similarity),
                            row.id === leftId && cell.appId === rightId && "ring-2 ring-emerald-400"
                          )}
                          title={`${row.name} ↔ ${matrixApps.find((m) => m.id === cell.appId)?.name}: ${Math.round(cell.similarity * 100)}% (${cell.matched}/${cell.union} endpoints)`}
                          onClick={() => {
                            if (row.id === cell.appId) return;
                            setLeftId(row.id);
                            setRightId(cell.appId);
                          }}
                        >
                          {Math.round(cell.similarity * 100)}%
                        </button>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 font-mono text-[10px] text-zinc-600">click a cell to diff that pair · hover for counts</p>
        </section>
      )}

      {/* Selectors */}
      <section className="flex flex-wrap items-center gap-3 rounded-xl border bg-card/60 p-4">
        <AppSelect label="Left (base)" apps={apps} value={leftId} onChange={setLeftId} exclude={rightId} />
        <button onClick={swap} className="rounded-md border border-zinc-800 p-2 text-zinc-400 transition-colors hover:border-emerald-500/40 hover:text-emerald-400" title="Swap sides">
          <ArrowLeftRight className="h-4 w-4" />
        </button>
        <AppSelect label="Right (compare)" apps={apps} value={rightId} onChange={setRightId} exclude={leftId} />
        {loading && <Loader2 className="ml-auto h-4 w-4 animate-spin text-emerald-400" />}
      </section>

      {!diff && leftId === rightId && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-amber-300">Pick two different apps to compare.</div>
      )}

      {diff && (
        <>
          {/* Summary */}
          <section className="grid gap-3 md:grid-cols-[1fr_auto_1fr]">
            <SideCard app={diff.left} side="left" />
            <div className="flex flex-col items-center justify-center gap-2 px-2">
              <div className="relative flex h-20 w-20 items-center justify-center">
                <svg viewBox="0 0 80 80" className="absolute inset-0 -rotate-90">
                  <circle cx="40" cy="40" r="34" fill="none" stroke="oklch(0.985 0 0 / 8%)" strokeWidth="7" />
                  <circle
                    cx="40"
                    cy="40"
                    r="34"
                    fill="none"
                    stroke="oklch(0.79 0.17 162)"
                    strokeWidth="7"
                    strokeLinecap="round"
                    strokeDasharray={`${(diff.summary.similarityPct / 100) * 2 * Math.PI * 34} ${2 * Math.PI * 34}`}
                  />
                </svg>
                <span className="font-mono text-sm font-bold text-emerald-400">{diff.summary.similarityPct}%</span>
              </div>
              <span className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">overlap</span>
            </div>
            <SideCard app={diff.right} side="right" />
          </section>

          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <SumCard label="matched" value={diff.summary.matched} cls="text-emerald-400" icon={Equal} />
            <SumCard label={`only in ${diff.left.name.split(" ")[0]}`} value={diff.summary.onlyLeft} cls="text-cyan-400" icon={Minus} />
            <SumCard label={`only in ${diff.right.name.split(" ")[0]}`} value={diff.summary.onlyRight} cls="text-amber-400" icon={Plus} />
            <SumCard
              label="risk delta"
              value={`${diff.summary.riskDelta.added.length}▲ ${diff.summary.riskDelta.removed.length}▼`}
              cls="text-red-400"
              icon={ShieldAlert}
            />
          </section>

          {(diff.summary.riskDelta.added.length > 0 || diff.summary.riskDelta.removed.length > 0) && (
            <section className="flex flex-wrap items-center gap-2 rounded-lg border bg-card/50 p-3 text-xs">
              <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">risk tags:</span>
              {diff.summary.riskDelta.added.map((t) => (
                <span key={t} className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/8 px-1.5 py-0.5 font-mono text-[10px] text-red-400">
                  <Plus className="h-2.5 w-2.5" /> {t}
                </span>
              ))}
              {diff.summary.riskDelta.removed.map((t) => (
                <span key={t} className="inline-flex items-center gap-1 rounded border border-zinc-600 bg-zinc-500/8 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 line-through">
                  {t}
                </span>
              ))}
            </section>
          )}

          {/* Matched endpoints */}
          {diff.matched.length > 0 && (
            <Section title={`Shared endpoints (${diff.matched.length})`}>
              <div className="divide-y divide-zinc-800/60">
                {diff.matched.map((m) => {
                  const added = m.right.riskTags.filter((t) => !m.left.riskTags.includes(t));
                  const removed = m.left.riskTags.filter((t) => !m.right.riskTags.includes(t));
                  const common = m.left.riskTags.filter((t) => m.right.riskTags.includes(t));
                  return (
                    <div key={m.signature} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 hover:bg-white/2">
                      <MethodBadge method={m.method} />
                      <span className="font-mono text-xs text-zinc-200">{m.signature.split(" ")[1]}</span>
                      <RiskDeltaChips added={added} removed={removed} common={common} />
                      <div className="ml-auto flex flex-wrap items-center gap-4">
                        {m.left.dynamicVerified !== m.right.dynamicVerified && (
                          <span
                            className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-violet-500/8 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-violet-300"
                            title={`dynamic verification differs: ${diff.left.name}=${m.left.dynamicVerified ? "frida" : "static"} · ${diff.right.name}=${m.right.dynamicVerified ? "frida" : "static"}`}
                          >
                            <Radio className="h-2.5 w-2.5" /> verify drift
                          </span>
                        )}
                        <ConfidenceMeter value={m.left.confidence} band={m.left.confidence >= 0.75 ? "high" : m.left.confidence >= 0.4 ? "medium" : "low"} />
                        <DeltaChip delta={m.confidenceDelta} />
                        <ConfidenceMeter value={m.right.confidence} band={m.right.confidence >= 0.75 ? "high" : m.right.confidence >= 0.4 ? "medium" : "low"} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </Section>
          )}

          {/* Only-in columns */}
          <div className="grid gap-4 xl:grid-cols-2">
            <OnlyColumn title={`${diff.left.name} only`} actions={diff.onlyLeft} onOpenAction={onOpenAction} emptyHint="No exclusive endpoints." />
            <OnlyColumn title={`${diff.right.name} only`} actions={diff.onlyRight} onOpenAction={onOpenAction} emptyHint="No exclusive endpoints." />
          </div>
        </>
      )}
    </div>
  );
}

function AppSelect({ label, apps, value, onChange, exclude }: { label: string; apps: AppDTO[]; value: string | null; onChange: (v: string) => void; exclude?: string | null }) {
  return (
    <div className="min-w-52 flex-1">
      <label className="mb-1.5 block font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{label}</label>
      <Select value={value ?? undefined} onValueChange={onChange}>
        <SelectTrigger className="h-9 w-full border-zinc-800 bg-black/40 font-mono text-xs">
          <SelectValue placeholder="select app" />
        </SelectTrigger>
        <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
          {apps
            .filter((a) => a.id !== exclude)
            .map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name} · v{a.version}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function SideCard({ app, side }: { app: DiffDTO["left"]; side: "left" | "right" }) {
  return (
    <div className={cn("rounded-lg border bg-card/50 p-4", side === "left" ? "border-cyan-500/25" : "border-amber-500/25")}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold">{app.name}</div>
          <div className="font-mono text-[10px] text-muted-foreground">
            {app.packageName} · v{app.version}
          </div>
        </div>
        <div className="text-right">
          <div className="font-mono text-lg font-bold">{app.actionCount}</div>
          <div className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">endpoints</div>
        </div>
      </div>
      <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-zinc-500">
        <span>avg confidence</span>
        <span className={app.avgConfidence >= 0.75 ? "text-emerald-400" : app.avgConfidence >= 0.4 ? "text-amber-400" : "text-red-400"}>{app.avgConfidence.toFixed(2)}</span>
      </div>
    </div>
  );
}

function SumCard({ label, value, cls, icon: Icon }: { label: string; value: React.ReactNode; cls: string; icon: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border bg-card/50 p-3">
      <div className={cn("rounded-md border border-current/20 bg-current/5 p-1.5", cls)}>
        <Icon className="h-3.5 w-3.5" />
      </div>
      <div>
        <div className={cn("font-mono text-lg font-bold leading-none", cls)}>{value}</div>
        <div className="mt-1 max-w-40 truncate font-mono text-[9px] uppercase tracking-widest text-zinc-500">{label}</div>
      </div>
    </div>
  );
}

function DeltaChip({ delta }: { delta: number }) {
  const cls = delta > 0 ? "border-emerald-500/40 text-emerald-400" : delta < 0 ? "border-red-500/40 text-red-400" : "border-zinc-700 text-zinc-500";
  return (
    <span className={cn("inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold", cls)}>
      {delta > 0 ? "+" : ""}
      {delta.toFixed(2)}
    </span>
  );
}

// per-endpoint risk-tag delta: red = gained risk on the right side, dim struck-through = dropped
function RiskDeltaChips({ added, removed, common }: { added: string[]; removed: string[]; common?: string[] }) {
  if (added.length === 0 && removed.length === 0 && (common?.length ?? 0) === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1" title="risk tags: common on both sides, +/− marks the delta (left → right)">
      {common?.map((t) => (
        <RiskTag key={`c-${t}`} tag={t} className="scale-90" />
      ))}
      {added.map((t) => (
        <span key={`a-${t}`} className="inline-flex items-center gap-0.5 rounded border border-red-500/40 bg-red-500/8 px-1 py-0.5 font-mono text-[9px] text-red-400">
          <Plus className="h-2.5 w-2.5" />
          {t}
        </span>
      ))}
      {removed.map((t) => (
        <span key={`r-${t}`} className="inline-flex items-center gap-0.5 rounded border border-zinc-600/60 bg-zinc-500/8 px-1 py-0.5 font-mono text-[9px] text-zinc-400 line-through">
          <Minus className="h-2.5 w-2.5" />
          {t}
        </span>
      ))}
    </span>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border bg-card/60">
      <h3 className="border-b border-zinc-800 bg-zinc-900/60 px-4 py-2.5 font-mono text-[10px] uppercase tracking-widest text-zinc-400">{title}</h3>
      {children}
    </section>
  );
}

function OnlyColumn({ title, actions, onOpenAction, emptyHint }: { title: string; actions: ActionDTO[]; onOpenAction: (id: string) => void; emptyHint: string }) {
  return (
    <Section title={`${title} (${actions.length})`}>
      {actions.length === 0 ? (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">{emptyHint}</div>
      ) : (
        <div className="shadow-scroll max-h-96 divide-y divide-zinc-800/60 overflow-y-auto">
          {actions.map((a) => (
            <button key={a.id} onClick={() => onOpenAction(a.id)} className="group flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-2.5 text-left hover:bg-emerald-500/4">
              <MethodBadge method={a.method} />
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200 group-hover:text-emerald-300">{a.path}</span>
              <div className="flex items-center gap-1.5">
                {a.sources.slice(0, 2).map((s) => (
                  <SourceChip key={s} source={s} />
                ))}
              </div>
              <ConfidenceMeter value={a.confidence} band={a.confidenceBand} className="scale-90" />
            </button>
          ))}
        </div>
      )}
    </Section>
  );
}

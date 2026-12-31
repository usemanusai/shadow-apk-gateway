"use client";

import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import type { ConfidenceBand } from "@/lib/types";
import type { SignalContribution } from "@/lib/signals";
import { Wand2, CheckCircle2, AlertTriangle } from "lucide-react";

/**
 * Waterfall visualization of the official confidence scoring table:
 * every signal's contribution floats from the running total, penalties
 * drop it, and the final bar lands on the stored score. Band thresholds
 * (0.40 / 0.75) are drawn as dashed guides. If the stored score predates
 * the shared scorer (signals do not sum to it), an amber "legacy residual"
 * segment closes the gap honestly.
 */

const SHORT: Record<string, string> = {
  dynamic: "DYN",
  static: "STA",
  agree: "AGR",
  http2xx: "2XX",
  concat: "CNC",
  native: "NAT",
  hash: "HSH",
};

interface Props {
  signals: SignalContribution[];
  final: number;
  band: ConfidenceBand;
  exact: boolean;
}

export function ConfidenceWaterfall({ signals, final, band, exact }: Props) {
  const [hover, setHover] = useState<number | null>(null);

  const W = 660;
  const H = 240;
  const plot = { x0: 34, x1: 650, y0: 200, y1: 26 }; // y1 = score 1.0, y0 = score 0
  const y = (v: number) => plot.y0 - (plot.y0 - plot.y1) * Math.max(0, Math.min(1, v));

  const model = useMemo(() => {
    const running: { sig: SignalContribution; from: number; to: number }[] = [];
    let cum = 0;
    for (const sig of signals) {
      const from = cum;
      cum = Math.max(0, Math.min(1, cum + (sig.hit ? sig.applied : 0)));
      running.push({ sig, from, to: cum });
    }
    const sum = Math.round(cum * 100) / 100;
    const residual = Math.round((final - sum) * 100) / 100;
    const hasResidual = Math.abs(residual) > 0.005;
    const residualSeg = hasResidual ? { from: sum, to: Math.max(0, Math.min(1, sum + residual)) } : null;
    return { running, residual, hasResidual, residualSeg };
  }, [signals, final]);

  const { running, residualSeg } = model;
  const cols = signals.length + (model.hasResidual ? 1 : 0) + 1; // signals [+ residual] + final
  const colW = (plot.x1 - plot.x0) / cols;
  const bw = Math.min(46, colW * 0.62); // bar width
  const bandMeta = { high: "fill-emerald-500/80 stroke-emerald-300", medium: "fill-amber-500/80 stroke-amber-300", low: "fill-red-500/80 stroke-red-300" }[band];
  const bandText = { high: "text-emerald-300", medium: "text-amber-300", low: "text-red-300" }[band];

  const xOf = (i: number) => plot.x0 + colW * i + (colW - bw) / 2;

  const hovered = hover === null ? null : hover < running.length ? running[hover] : null;

  const fmt = (v: number) => (v > 0 ? `+${v.toFixed(2)}` : v === 0 ? "—" : `−${Math.abs(v).toFixed(2)}`);

  return (
    <div className="rounded-lg border border-zinc-800 bg-black/30 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h4 className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Confidence signal breakdown</h4>
        {exact ? (
          <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/8 px-1.5 py-0.5 font-mono text-[9px] text-emerald-400">
            <CheckCircle2 className="h-2.5 w-2.5" /> exact derivation
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/8 px-1.5 py-0.5 font-mono text-[9px] text-amber-400">
            <AlertTriangle className="h-2.5 w-2.5" /> derived · legacy score
          </span>
        )}
      </div>

      {/* hover detail panel */}
      <div className="mb-2 min-h-[38px] rounded border border-zinc-800/80 bg-zinc-900/60 px-2.5 py-1.5">
        {hovered ? (
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className={cn("font-mono text-[11px] font-bold", hovered.sig.hit ? (hovered.sig.applied >= 0 ? "text-emerald-300" : "text-red-300") : "text-zinc-500")}>
              {hovered.sig.label} {fmt(hovered.sig.hit ? hovered.sig.applied : 0)}
            </span>
            <span className="text-[11px] leading-tight text-zinc-400">{hovered.sig.why}</span>
          </div>
        ) : model.hasResidual ? (
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="font-mono text-[11px] font-bold text-amber-300">legacy residual {fmt(model.residual)}</span>
            <span className="text-[11px] leading-tight text-zinc-400">This score was written by an older scorer version — the amber segment closes the gap to the stored value.</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className={cn("font-mono text-[11px] font-bold", bandText)}>final {final.toFixed(2)} · {band}</span>
            <span className="text-[11px] leading-tight text-zinc-400">Hover or tap a signal column to see why it fired.</span>
          </div>
        )}
      </div>

      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} className="min-w-[520px]" role="img" aria-label={`Confidence waterfall: ${signals.filter((s) => s.hit).map((s) => s.label).join(", ")} → ${final.toFixed(2)} ${band}`}>
          {/* gridlines + scale */}
          {[0, 0.25, 0.5, 0.75, 1].map((v) => (
            <g key={v}>
              <line x1={plot.x0} x2={plot.x1} y1={y(v)} y2={y(v)} stroke="currentColor" className="text-zinc-800" strokeWidth="1" />
              <text x={plot.x0 - 6} y={y(v) + 3} textAnchor="end" className="fill-zinc-600 font-mono" fontSize="8">
                {v.toFixed(2)}
              </text>
            </g>
          ))}
          {/* band thresholds */}
          <line x1={plot.x0} x2={plot.x1} y1={y(0.4)} y2={y(0.4)} stroke="#f59e0b" strokeWidth="1" strokeDasharray="3 4" opacity="0.45" />
          <line x1={plot.x0} x2={plot.x1} y1={y(0.75)} y2={y(0.75)} stroke="#34d399" strokeWidth="1" strokeDasharray="3 4" opacity="0.45" />
          <text x={plot.x1} y={y(0.75) - 3} textAnchor="end" className="fill-emerald-500/70 font-mono" fontSize="7">high ≥ 0.75</text>
          <text x={plot.x1} y={y(0.4) - 3} textAnchor="end" className="fill-amber-500/70 font-mono" fontSize="7">medium ≥ 0.40</text>

          {/* signal columns */}
          {running.map(({ sig, from, to }, i) => {
            const top = y(Math.max(from, to));
            const bot = y(Math.min(from, to));
            const h = Math.max(bot - top, 0);
            const isBonus = sig.applied >= 0;
            return (
              <g key={sig.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onClick={() => setHover(hover === i ? null : i)} className="cursor-pointer">
                <rect x={plot.x0 + colW * i} y={plot.y1} width={colW} height={plot.y0 - plot.y1} className={cn("transition-colors", hover === i ? "fill-white/6" : "fill-transparent")} />
                {sig.hit ? (
                  <>
                    {/* connector from previous running level */}
                    <line x1={xOf(i) + bw} x2={xOf(i) + bw + (colW - bw)} y1={y(i === 0 ? 0 : running[i - 1].to)} y2={y(i === 0 ? 0 : running[i - 1].to)} stroke="currentColor" className="text-zinc-600" strokeWidth="1" strokeDasharray="2 3" />
                    <rect x={xOf(i)} y={top} width={bw} height={Math.max(h, 2)} rx="2" className={cn(isBonus ? "fill-emerald-500/70 stroke-emerald-400/80" : "fill-red-500/70 stroke-red-400/80")} strokeWidth="1" />
                    <text x={xOf(i) + bw / 2} y={top - 4} textAnchor="middle" className={cn("font-mono font-bold", isBonus ? "fill-emerald-300" : "fill-red-300")} fontSize="9">
                      {fmt(sig.applied)}
                    </text>
                  </>
                ) : (
                  <rect x={xOf(i)} y={y(from) - 1} width={bw} height="2" rx="1" className="fill-transparent stroke-zinc-600" strokeWidth="1" strokeDasharray="2 2" />
                )}
                <text x={xOf(i) + bw / 2} y={plot.y0 + 12} textAnchor="middle" className={cn("font-mono", sig.hit ? "fill-zinc-300" : "fill-zinc-600")} fontSize="8" fontWeight={sig.hit ? 700 : 400}>
                  {SHORT[sig.key]}
                </text>
                <text x={xOf(i) + bw / 2} y={plot.y0 + 22} textAnchor="middle" className={cn("font-mono", sig.hit ? "fill-zinc-500" : "fill-zinc-700")} fontSize="7">
                  {sig.hit ? fmt(sig.weight) : "·"}
                </text>
              </g>
            );
          })}

          {/* legacy residual segment */}
          {residualSeg && (
            <g onMouseEnter={() => setHover(running.length)} onMouseLeave={() => setHover(null)} onClick={() => setHover(hover === running.length ? null : running.length)} className="cursor-pointer">
              <rect x={plot.x0 + colW * running.length} y={plot.y1} width={colW} height={plot.y0 - plot.y1} className={cn("transition-colors", hover === running.length ? "fill-white/6" : "fill-transparent")} />
              <rect x={xOf(running.length)} y={y(Math.max(residualSeg.from, residualSeg.to))} width={bw} height={Math.max(Math.abs(y(residualSeg.from) - y(residualSeg.to)), 2)} rx="2" className="fill-amber-500/50 stroke-amber-400/70" strokeWidth="1" strokeDasharray="3 2" />
              <text x={xOf(running.length) + bw / 2} y={y(Math.max(residualSeg.from, residualSeg.to)) - 4} textAnchor="middle" className="fill-amber-300 font-mono font-bold" fontSize="9">
                {fmt(model.residual)}
              </text>
              <text x={xOf(running.length) + bw / 2} y={plot.y0 + 12} textAnchor="middle" className="fill-zinc-300 font-mono" fontSize="8" fontWeight={700}>
                RES
              </text>
              <text x={xOf(running.length) + bw / 2} y={plot.y0 + 22} textAnchor="middle" className="fill-zinc-500 font-mono" fontSize="7">
                legacy
              </text>
            </g>
          )}

          {/* final bar */}
          <g onMouseEnter={() => setHover(cols - 1)} onMouseLeave={() => setHover(null)} onClick={() => setHover(hover === cols - 1 ? null : cols - 1)} className="cursor-pointer">
            <rect x={plot.x0 + colW * (cols - 1)} y={plot.y1} width={colW} height={plot.y0 - plot.y1} className={cn("transition-colors", hover === cols - 1 ? "fill-white/6" : "fill-transparent")} />
            <rect x={xOf(cols - 1)} y={y(final)} width={bw} height={y(0) - y(final)} rx="2" className={cn(bandMeta)} strokeWidth="1.2" />
            <text x={xOf(cols - 1) + bw / 2} y={y(final) - 4} textAnchor="middle" className={cn("font-mono font-bold", bandText)} fontSize="10">
              {final.toFixed(2)}
            </text>
            <text x={xOf(cols - 1) + bw / 2} y={plot.y0 + 12} textAnchor="middle" className="fill-zinc-200 font-mono" fontSize="8" fontWeight={700}>
              SCORE
            </text>
          </g>

          <Wand2x plot={plot} />
        </svg>
      </div>

      {/* legend */}
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[9px] text-zinc-500">
        <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-3 rounded-sm bg-emerald-500/70" /> bonus</span>
        <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-3 rounded-sm bg-red-500/70" /> penalty</span>
        {model.hasResidual && <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-3 rounded-sm bg-amber-500/50" /> legacy residual</span>}
        <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-3 rounded-sm border border-dashed border-zinc-600" /> not fired</span>
        <span className="ml-auto inline-flex items-center gap-1"><Wand2 className="h-2.5 w-2.5" /> official scoring table</span>
        <span className="basis-full text-right text-amber-500/70 sm:hidden">← scroll horizontally for all columns →</span>
      </div>
    </div>
  );
}

/** baseline axis */
function Wand2x({ plot }: { plot: { x0: number; x1: number; y0: number; y1: number } }) {
  return <line x1={plot.x0} x2={plot.x1} y1={plot.y0} y2={plot.y0} stroke="currentColor" className="text-zinc-700" strokeWidth="1" />;
}

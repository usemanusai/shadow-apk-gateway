"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { JsonBlock } from "@/components/shadow/bits";
import type { ReplayDiffDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import { ArrowRight, CheckCircle2, Loader2, Play, Plus, XCircle, XSquare } from "lucide-react";

const VERDICT_META: Record<ReplayDiffDTO["diff"]["verdict"], { label: string; cls: string; hint: string }> = {
  identical: { label: "identical", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400", hint: "Replay matches the captured HAR entry." },
  equivalent: { label: "equivalent", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300", hint: "Same status + minor key differences." },
  drift: { label: "api drift", cls: "border-amber-500/40 bg-amber-500/10 text-amber-400", hint: "Response shape or status changed — review recommended." },
  regression: { label: "regression", cls: "border-red-500/40 bg-red-500/10 text-red-400", hint: "Schema fields disappeared or 2xx turned into an error." },
};

export function ReplayDiffPanel({ actionId, onReplayed }: { actionId: string; onReplayed?: () => void }) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ReplayDiffDTO | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setRunning(true);
    setError(null);
    try {
      const res = await fetch(`/api/actions/${actionId}/replay-diff`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.detail ?? data.error ?? "replay failed");
        setResult(null);
      } else {
        setResult(data);
        onReplayed?.();
      }
    } catch {
      toast({ title: "Replay failed", variant: "destructive" });
    } finally {
      setRunning(false);
    }
  }

  const v = result ? VERDICT_META[result.diff.verdict] : null;

  return (
    <div className="space-y-3 rounded-md border border-emerald-500/20 bg-emerald-500/3 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold text-emerald-300">HAR replay & response diffing</h4>
          <p className="mt-0.5 text-[11px] text-muted-foreground">Re-executes through the replay engine and diffs against the latest captured trace.</p>
        </div>
        <Button size="sm" onClick={run} disabled={running} className="h-8 bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
          {running ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Play className="mr-1.5 h-3.5 w-3.5" />}
          Replay & diff
        </Button>
      </div>

      {error && <div className="rounded border border-amber-500/40 bg-amber-500/8 p-2.5 font-mono text-[11px] text-amber-300">{error}</div>}

      {result && v && (
        <div className="space-y-3">
          {/* verdict + status + similarity + latency */}
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-md border border-zinc-800 bg-black/40 p-3">
              <div className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">verdict</div>
              <div className={cn("mt-1.5 inline-flex items-center gap-1.5 rounded border px-2 py-1 font-mono text-xs font-bold uppercase tracking-wider", v.cls)}>
                {result.diff.verdict === "regression" ? <XSquare className="h-3.5 w-3.5" /> : result.diff.verdict === "drift" ? <XCircle className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                {v.label}
              </div>
              <p className="mt-1.5 text-[10px] leading-snug text-muted-foreground">{v.hint}</p>
            </div>
            <div className="space-y-2 rounded-md border border-zinc-800 bg-black/40 p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">status</span>
                <span className="flex items-center gap-1.5 font-mono font-bold">
                  <span className={result.diff.statusFrom < 300 ? "text-emerald-400" : "text-red-400"}>{result.diff.statusFrom}</span>
                  <ArrowRight className="h-3 w-3 text-zinc-600" />
                  <span className={result.diff.statusTo < 300 ? "text-emerald-400" : "text-red-400"}>{result.diff.statusTo}</span>
                  {result.diff.statusMatch ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 text-red-400" />
                  )}
                </span>
              </div>
              <div>
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">body similarity (jaccard)</span>
                  <span className={cn("font-mono font-bold", result.diff.jaccard >= 0.9 ? "text-emerald-400" : result.diff.jaccard >= 0.7 ? "text-amber-400" : "text-red-400")}>
                    {Math.round(result.diff.jaccard * 100)}%
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-zinc-700/60">
                  <div
                    className={cn("stripes h-full rounded-full", result.diff.jaccard >= 0.9 ? "bg-emerald-400" : result.diff.jaccard >= 0.7 ? "bg-amber-400" : "bg-red-400")}
                    style={{ width: `${Math.max(3, result.diff.jaccard * 100)}%` }}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="font-mono text-[9px] uppercase tracking-widest text-zinc-500">latency delta</span>
                <span className={cn("font-mono font-bold", Math.abs(result.diff.latencyDeltaMs) < 150 ? "text-emerald-400" : "text-amber-400")}>
                  {result.diff.latencyDeltaMs > 0 ? "+" : ""}
                  {result.diff.latencyDeltaMs}ms
                </span>
              </div>
            </div>
          </div>

          {/* schema keys */}
          {result.diff.parsed && (
            <div className="rounded-md border border-zinc-800 bg-black/40 p-3">
              <div className="mb-2 font-mono text-[9px] uppercase tracking-widest text-zinc-500">schema comparison · captured {result.diff.capturedKeys.length} keys ↔ replayed {result.diff.replayedKeys.length} keys</div>
              <div className="flex flex-wrap gap-1.5">
                {result.diff.missingKeys.map((k) => (
                  <span key={k} className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/8 px-1.5 py-0.5 font-mono text-[10px] text-red-400" title="Existed in capture, missing in replay (schema regression)">
                    <XSquare className="h-2.5 w-2.5" /> {k}
                  </span>
                ))}
                {result.diff.newKeys.map((k) => (
                  <span key={k} className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/8 px-1.5 py-0.5 font-mono text-[10px] text-amber-400" title="New field appearing in replay">
                    <Plus className="h-2.5 w-2.5" /> {k}
                  </span>
                ))}
                {result.diff.missingKeys.length === 0 && result.diff.newKeys.length === 0 && (
                  <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/8 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">
                    <CheckCircle2 className="h-2.5 w-2.5" /> schema intact
                  </span>
                )}
              </div>
            </div>
          )}

          {/* side-by-side bodies */}
          <div className="grid gap-2 lg:grid-cols-2">
            <JsonBlock data={result.trace.responseBodySample} label={`captured · HAR ${result.trace.harEntryId} · ${result.trace.responseStatus}`} maxHeight="12rem" />
            <JsonBlock data={result.replay.body} label={`replayed · gateway · ${result.replay.status} · ${result.replay.durationMs}ms`} maxHeight="12rem" />
          </div>
        </div>
      )}
    </div>
  );
}

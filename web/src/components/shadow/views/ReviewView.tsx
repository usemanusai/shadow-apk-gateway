"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { BandBadge, ConfidenceMeter, MethodBadge, RiskTag, SourceChip, StatusBadge, timeAgo } from "@/components/shadow/bits";
import type { ActionDTO } from "@/lib/types";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { ClipboardCheck, Gavel, Loader2, RefreshCw, ShieldCheck, ShieldX } from "lucide-react";

type QueueItem = ActionDTO & { appName: string };

export function ReviewView({ onOpenAction }: { onOpenAction: (id: string) => void }) {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [counts, setCounts] = useState({ pending: 0, approved: 0, rejected: 0 });
  const [loading, setLoading] = useState(true);
  const [threshold, setThreshold] = useState("0.40");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reviewer, setReviewer] = useState("web-analyst");

  const load = useCallback(async () => {
    const r = await fetch("/api/review").then((r) => r.json());
    setQueue(r.queue ?? []);
    setCounts(r.counts ?? { pending: 0, approved: 0, rejected: 0 });
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/review")
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setQueue(d.queue ?? []);
        setCounts(d.counts ?? { pending: 0, approved: 0, rejected: 0 });
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function bulk(status: "approved" | "rejected") {
    setBusy(true);
    const res = await fetch("/api/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confidenceMin: Number(threshold) || 0, status, reviewer }),
    });
    const data = await res.json();
    setBusy(false);
    if (res.ok) {
      toast({ title: `Bulk ${status}`, description: `${data.updated} pending actions ${status} (confidence ≥ ${threshold}).` });
      load();
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Review Queue</h1>
          <p className="mt-1 text-sm text-muted-foreground">Approve, reject or annotate discovered actions before they go live. Mirrors <code className="rounded bg-black/40 px-1 font-mono text-xs text-emerald-300">review_cli</code>.</p>
        </div>
        <div className="flex items-center gap-3 font-mono text-xs">
          <span className="text-amber-400">● {counts.pending} pending</span>
          <span className="text-emerald-400">● {counts.approved} approved</span>
          <span className="text-red-400">● {counts.rejected} rejected</span>
        </div>
      </header>

      {/* Bulk controls */}
      <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-card/50 p-4">
        <ClipboardCheck className="h-4 w-4 text-emerald-400" />
        <span className="font-mono text-xs text-zinc-300">auto-approve where confidence ≥</span>
        <Input value={threshold} onChange={(e) => setThreshold(e.target.value)} className="h-8 w-20 border-zinc-800 bg-black/40 text-center font-mono text-xs" />
        <Input value={reviewer} onChange={(e) => setReviewer(e.target.value)} className="h-8 w-40 border-zinc-800 bg-black/40 font-mono text-xs" title="reviewer id" />
        <Button onClick={() => bulk("approved")} disabled={busy} size="sm" className="h-8 bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
          {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />}
          Approve batch
        </Button>
        <Button onClick={() => bulk("rejected")} disabled={busy} size="sm" variant="outline" className="h-8 border-red-500/40 text-red-400 hover:bg-red-500/10">
          <ShieldX className="mr-1.5 h-3.5 w-3.5" /> Reject batch
        </Button>
        <Button onClick={() => { setRefreshing(true); load().finally(() => setRefreshing(false)); }} size="sm" variant="ghost" className="ml-auto h-8 text-muted-foreground">
          <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", refreshing && "animate-spin")} /> refresh
        </Button>
      </div>

      {/* Queue */}
      <div className="space-y-2">
        {loading && <div className="py-16 text-center text-sm text-muted-foreground"><Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-emerald-400" />loading queue…</div>}
        {!loading && queue.length === 0 && (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-16 text-center text-sm text-muted-foreground">
            <Gavel className="h-6 w-6 opacity-40" />
            Queue clear — every action has been reviewed. 🟢
          </div>
        )}
        {queue.map((a) => (
          <div key={a.id} className="group flex flex-wrap items-center gap-3 rounded-lg border bg-card/50 p-3 transition-colors hover:border-emerald-500/30">
            <button onClick={() => onOpenAction(a.id)} className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left">
              <MethodBadge method={a.method} />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium group-hover:text-emerald-400">{a.name}</span>
                  <Badge variant="outline" className="border-zinc-800 px-1 py-0 font-mono text-[9px] text-zinc-500">{a.appName}</Badge>
                </div>
                <div className="truncate font-mono text-[11px] text-muted-foreground">{a.host}{a.path}</div>
              </div>
              <div className="ml-2 hidden items-center gap-1.5 md:flex">
                {a.sources.map((s) => (
                  <SourceChip key={s} source={s} />
                ))}
              </div>
              <div className="hidden gap-1 lg:flex">
                {a.riskTags.map((t) => (
                  <RiskTag key={t} tag={t} />
                ))}
              </div>
              <div className="ml-auto flex items-center gap-3">
                <ConfidenceMeter value={a.confidence} band={a.confidenceBand} />
                <BandBadge band={a.confidenceBand} />
                <span className="hidden font-mono text-[10px] text-zinc-600 xl:inline">{timeAgo(a.createdAt)}</span>
              </div>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

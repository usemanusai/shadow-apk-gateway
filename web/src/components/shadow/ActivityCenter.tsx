"use client";

// ─── Activity Center — header bell aggregating pipeline event history ──────
// Every pipeline start/finish observed by the global WS watcher lands here,
// persisted in localStorage with unread flags. Solves the "toast missed in
// ~5s" problem: open the bell any time to review recent pipeline activity.
// Clicking an event jumps to the finished app's catalog (or the pipeline view
// for started jobs). "Clear" wipes the history; opening the popover marks all
// entries read.

import { useEffect, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { timeAgo } from "@/components/shadow/bits";
import type { ActivityEvent } from "@/components/shadow/PipelineToaster";
import { cn } from "@/lib/utils";
import { Bell, CheckCircle2, Inbox, Rocket, Trash2, XCircle } from "lucide-react";

const KIND_META = {
  started: { icon: Rocket, ring: "border-amber-500/30 bg-amber-500/10", iconCls: "text-amber-400", label: "Pipeline started" },
  finished: { icon: CheckCircle2, ring: "border-emerald-500/30 bg-emerald-500/10", iconCls: "text-emerald-400", label: "Pipeline finished" },
  failed: { icon: XCircle, ring: "border-red-500/30 bg-red-500/10", iconCls: "text-red-400", label: "Pipeline failed" },
} as const;

export function ActivityCenter({
  events,
  unread,
  live,
  onMarkRead,
  onClear,
  onNavigate,
}: {
  events: ActivityEvent[];
  unread: number;
  live: boolean;
  onMarkRead: () => void;
  onClear: () => void;
  onNavigate: (v: string, appId?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [, forceTick] = useState(0); // re-render for relative times
  const prevUnread = useRef(unread);

  // keep "x min ago" fresh
  useEffect(() => {
    const t = setInterval(() => forceTick((x) => x + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  // opening the bell marks everything read (after a tick so the badge fade is visible)
  useEffect(() => {
    if (open) {
      const t = setTimeout(onMarkRead, 600);
      return () => clearTimeout(t);
    }
  }, [open, onMarkRead]);

  // subtle bump when new events arrive while closed (handled by badge pulse)
  useEffect(() => {
    prevUnread.current = unread;
  }, [unread]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          className={cn(
            "relative inline-flex items-center justify-center rounded-md border border-zinc-800 bg-black/30 p-2 transition-colors hover:border-emerald-500/40 hover:text-emerald-400",
            unread > 0 && "border-amber-500/40 text-amber-400",
          )}
          title="Activity center — pipeline events"
          aria-label={`Activity center, ${unread} unread event${unread === 1 ? "" : "s"}`}
        >
          <Bell className={cn("h-3.5 w-3.5", unread > 0 && "animate-pulse")} />
          {unread > 0 && (
            <span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full border border-black bg-amber-500 px-1 font-mono text-[9px] font-bold text-black shadow-[0_0_8px_rgba(251,191,36,0.6)]">
              {unread > 9 ? "9+" : unread}
            </span>
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" sideOffset={8} className="w-[340px] border-zinc-800 bg-card p-0 md:w-[380px]">
        {/* header */}
        <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3">
          <Inbox className="h-3.5 w-3.5 text-emerald-400" />
          <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-emerald-400">activity</span>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[9px]",
              live ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400" : "border-zinc-700 bg-black/30 text-zinc-500",
            )}
            title={live ? "Live via WebSocket" : "Stream offline — events appear when reconnected"}
          >
            <span className={cn("h-1 w-1 rounded-full", live ? "bg-emerald-400 pulse-dot" : "bg-zinc-500")} />
            {live ? "live" : "offline"}
          </span>
          <span className="ml-auto font-mono text-[9px] text-zinc-600">{events.length}/30</span>
          {events.length > 0 && (
            <button
              onClick={onClear}
              className="rounded p-1 text-zinc-500 transition-colors hover:bg-red-500/10 hover:text-red-400"
              title="Clear activity history"
              aria-label="Clear activity history"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* list */}
        <div className="shadow-scroll max-h-80 overflow-y-auto">
          {events.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
              <Bell className="h-5 w-5 text-zinc-700" />
              <p className="text-xs text-muted-foreground">No pipeline activity yet.</p>
              <p className="font-mono text-[10px] text-zinc-600">Submit an APK analysis — start/finish events land here (toasts auto-dismiss, this history persists).</p>
            </div>
          ) : (
            <ul className="divide-y divide-zinc-800/60">
              {events.map((ev) => {
                const meta = KIND_META[ev.kind] ?? KIND_META.started;
                const Icon = meta.icon;
                const jump = () => {
                  setOpen(false);
                  if (ev.kind === "finished" && ev.appId) onNavigate("apps", ev.appId);
                  else onNavigate("pipeline");
                };
                return (
                  <li key={ev.id}>
                    <button
                      onClick={jump}
                      className={cn(
                        "group flex w-full items-start gap-2.5 px-4 py-2.5 text-left transition-colors hover:bg-emerald-500/4",
                        !ev.read && "bg-emerald-500/[0.03]",
                      )}
                    >
                      <span className={cn("mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border", meta.ring)}>
                        <Icon className={cn("h-3 w-3", meta.iconCls)} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className={cn("truncate text-[11px] font-semibold", ev.kind === "failed" ? "text-red-300" : "text-zinc-100")}>{meta.label}</span>
                          {!ev.read && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" title="unread" />}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[10px] text-zinc-400" title={ev.fileName}>
                          {ev.fileName}
                          {ev.kind === "finished" && ev.actionsFound !== null && (
                            <span className="text-emerald-400/80"> · {ev.actionsFound} actions</span>
                          )}
                        </span>
                        <span className="mt-0.5 block font-mono text-[9px] text-zinc-600">{timeAgo(ev.at)}</span>
                      </span>
                      <span className="mt-1 shrink-0 font-mono text-[9px] uppercase tracking-widest text-zinc-600 transition-colors group-hover:text-emerald-400">
                        {ev.kind === "finished" && ev.appId ? "open →" : "view →"}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <Separator className="bg-zinc-800" />
        <div className="flex items-center justify-between px-4 py-2 font-mono text-[9px] text-zinc-600">
          <span>events persist locally across reloads</span>
          <button onClick={() => onNavigate("pipeline")} className="uppercase tracking-widest text-emerald-500/80 transition-colors hover:text-emerald-400">
            pipeline view →
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

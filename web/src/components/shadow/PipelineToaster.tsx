"use client";

// ─── Global pipeline event watcher ──────────────────────────────────────────
// Subscribes to the pipeline-ws mini-service (socket.io via the Caddy gateway)
// for the WHOLE console session — regardless of the active view — and:
//   1. toasts when a pipeline job finishes (with actions-found count + jump link)
//   2. toasts when a new job starts running
//   3. renders a live "jobs running" header chip (click → pipeline view)
//   4. feeds the Activity Center: every start/finish becomes a persistent,
//      unread-counted event (localStorage) so missed toasts are recoverable
// Degrades silently to header-chip-from-polling if the socket is unavailable
// (the chip then falls back to the 20s /api/stats refresh maintained by the shell).

import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { toast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { Rocket } from "lucide-react";

type FinishedEvt = {
  id: string;
  appId: string | null;
  actionsFound: number | null;
  appName: string | null;
  skillId?: string | null;
  profile?: string | null;
  verified?: boolean;
  needsHuman?: boolean;
  warnings?: string[];
  failed?: boolean;
};
type SnapshotEvt = { jobs: { id: string; status: string; fileName: string; mode: string; profile?: string; skillId?: string | null }[]; at: string };

export type ActivityKind = "started" | "finished" | "failed";

export interface ActivityEvent {
  id: string;
  kind: ActivityKind;
  jobId: string;
  fileName: string;
  mode?: string;
  profile?: string;
  skillId?: string | null;
  appName: string | null;
  appId: string | null;
  actionsFound: number | null;
  at: string; // ISO timestamp
  read: boolean;
}

const ACTIVITY_KEY = "shadow.activity.v1";
const MAX_EVENTS = 30;

/** Load persisted events (keeps unread flags across reloads). */
function loadEvents(): ActivityEvent[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(ACTIVITY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ActivityEvent[];
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_EVENTS);
  } catch {
    return [];
  }
}

export function usePipelineEvents(onNavigate?: (v: string, appId?: string) => void) {
  const [runningCount, setRunningCount] = useState<number | null>(null); // null = unknown/disconnected
  const [live, setLive] = useState(false);
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const socketRef = useRef<Socket | null>(null);
  // remember which jobs were already running at connect time so we never toast historic state
  const knownRunning = useRef<Set<string> | null>(null);

  // hydrate persisted history once (microtask deferral keeps SSR markup stable
  // and satisfies react-hooks/set-state-in-effect — same pattern as round 5)
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) setEvents(loadEvents());
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const addEvent = useCallback((ev: ActivityEvent) => {
    setEvents((prev) => {
      const next = [ev, ...prev.filter((e) => e.id !== ev.id)].slice(0, MAX_EVENTS);
      try {
        window.localStorage.setItem(ACTIVITY_KEY, JSON.stringify(next));
      } catch {
        /* storage full / unavailable — in-memory only */
      }
      return next;
    });
  }, []);

  const markAllRead = useCallback(() => {
    setEvents((prev) => {
      if (prev.every((e) => e.read)) return prev;
      const next = prev.map((e) => (e.read ? e : { ...e, read: true }));
      try {
        window.localStorage.setItem(ACTIVITY_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const clearEvents = useCallback(() => {
    setEvents([]);
    try {
      window.localStorage.removeItem(ACTIVITY_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    // NOTE: do NOT pass a custom path — the default /socket.io request path keeps
    // the XTransformPort query intact through the Caddy gateway.
    const socket = io(process.env.NEXT_PUBLIC_PIPELINE_SOCKET_URL ?? "/?XTransformPort=17303", { reconnectionDelayMax: 8000, timeout: 6000, forceNew: true });
    socketRef.current = socket;

    socket.on("connect", () => {
      setLive(true);
      socket.emit("subscribe:jobs");
    });
    socket.on("disconnect", () => {
      setLive(false);
      setRunningCount(null);
      knownRunning.current = null;
    });

    socket.on("pipeline:snapshot", (d: SnapshotEvt) => {
      const running = d.jobs.filter((j) => j.status === "running" || j.status === "queued");
      setRunningCount(running.length);

      if (knownRunning.current === null) {
        // first snapshot after (re)connect — baseline only, no toasts
        knownRunning.current = new Set(running.map((j) => j.id));
        return;
      }
      // toast + activity event for newly started jobs
      for (const j of running) {
        if (!knownRunning.current.has(j.id)) {
          knownRunning.current.add(j.id);
          toast({
            title: "Pipeline started",
            description: `${j.fileName} · ${j.profile ?? j.mode} analysis queued`,
          });
          addEvent({
            id: `started-${j.id}`,
            kind: "started",
            jobId: j.id,
            fileName: j.fileName,
            mode: j.mode,
            profile: j.profile,
            skillId: j.skillId,
            appName: null,
            appId: null,
            actionsFound: null,
            at: new Date().toISOString(),
            read: false,
          });
        }
      }
    });

    socket.on("pipeline:progress", (d: { id: string; status: string }) => {
      if ((d.status === "running" || d.status === "queued") && knownRunning.current && !knownRunning.current.has(d.id)) {
        knownRunning.current.add(d.id);
      }
    });

    socket.on("pipeline:finished", (d: FinishedEvt) => {
      knownRunning.current?.delete(d.id);
      setRunningCount((c) => (c === null ? null : Math.max(0, c - 1)));
      const failed = Boolean(d.failed);
      const description = failed
        ? `${d.appName ?? "Pipeline job"} failed — open the pipeline for logs`
        : d.skillId
          ? `${d.appName ?? "New app"} compiled runtime skill ${d.skillId}${d.verified ? " (verified)" : ""}`
          : `${d.appName ?? "New app"} indexed · ${d.actionsFound ?? "?"} actions extracted`;
      toast({
        title: failed ? "Pipeline failed" : "Pipeline finished ✓",
        description,
        variant: failed ? "destructive" : undefined,
        action: onNavigate ? (
          <ToastAction
            altText={failed ? "Open pipeline logs" : d.skillId ? "Open runtime skills" : "Open the new app catalog"}
            onClick={() => (failed ? onNavigate("pipeline") : d.skillId ? onNavigate("skills") : d.appId ? onNavigate("apps", d.appId) : onNavigate("pipeline"))}
          >
            {failed ? "Open pipeline" : d.skillId ? "Open skills" : "Open catalog"}
          </ToastAction>
        ) : undefined,
      });
      addEvent({
        id: `finished-${d.id}`,
        kind: failed ? "failed" : "finished",
        jobId: d.id,
        fileName: d.appName ?? "New app",
        profile: d.profile ?? undefined,
        skillId: d.skillId,
        appName: d.appName,
        appId: d.appId,
        actionsFound: d.actionsFound,
        at: new Date().toISOString(),
        read: false,
      });
    });

    return () => {
      socket.removeAllListeners();
      socket.close();
      socketRef.current = null;
    };
  }, [onNavigate, addEvent]);

  const unread = events.filter((e) => !e.read).length;
  return { runningCount, live, events, unread, markAllRead, clearEvents };
}

export function JobsIndicator({ count, live, onClick }: { count: number | null; live: boolean; onClick: () => void }) {
  if (count === null || count === 0) return null;
  return (
    <button
      onClick={onClick}
      title={live ? "Live pipeline stream — click to open" : "Jobs running (polling) — click to open"}
      aria-label={`${count} pipeline job${count === 1 ? "" : "s"} running — open pipeline`}
      className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-mono text-[10px] font-bold text-amber-400 transition-colors hover:bg-amber-500/20"
    >
      <Rocket className={live ? "h-3 w-3 animate-pulse" : "h-3 w-3"} />
      {count} job{count === 1 ? "" : "s"}
      <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-amber-400" />
    </button>
  );
}

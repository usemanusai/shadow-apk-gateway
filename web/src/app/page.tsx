"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ShadowLogo } from "@/components/shadow/bits";
import { ActionDrawer } from "@/components/shadow/ActionDrawer";
import { AccessView } from "@/components/shadow/views/AccessView";
import { DashboardView } from "@/components/shadow/views/DashboardView";
import { AnalyticsView } from "@/components/shadow/views/AnalyticsView";
import { AppsView } from "@/components/shadow/views/AppsView";
import { ReviewView } from "@/components/shadow/views/ReviewView";
import { PipelineView } from "@/components/shadow/views/PipelineView";
import { SkillsView } from "@/components/shadow/views/SkillsView";
import { SpecView } from "@/components/shadow/views/SpecView";
import { AuditView } from "@/components/shadow/views/AuditView";
import { DocsView } from "@/components/shadow/views/DocsView";
import { DiffView } from "@/components/shadow/views/DiffView";
import { DamruView } from "@/components/shadow/views/DamruView";
import { TemplatesView } from "@/components/shadow/views/TemplatesView";
import { PhoneView } from "@/components/shadow/views/PhoneView";
import { CommandPalette } from "@/components/shadow/CommandPalette";
import { usePipelineEvents, JobsIndicator } from "@/components/shadow/PipelineToaster";
import { ActivityCenter } from "@/components/shadow/ActivityCenter";
import { SessionMenu } from "@/components/shadow/SessionMenu";
import { AnimatePresence, motion } from "framer-motion";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { StatsDTO } from "@/lib/types";
import { Activity, BookOpen, Boxes, ClipboardCheck, Command, FileJson, Fingerprint, Github, GitCompareArrows, KeyRound, LayoutDashboard, Menu, Rocket, ScrollText, ShieldCheck, Smartphone, Sparkles, Waypoints } from "lucide-react";

type View = "dashboard" | "analytics" | "apps" | "diff" | "review" | "pipeline" | "skills" | "damru" | "templates" | "phone" | "spec" | "access" | "audit" | "docs";

const NAV: { id: View; label: string; icon: React.ComponentType<{ className?: string }>; hint: string }[] = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard, hint: "1" },
  { id: "analytics", label: "Analytics", icon: Activity, hint: "2" },
  { id: "apps", label: "Apps & Actions", icon: Boxes, hint: "3" },
  { id: "diff", label: "APK Diffing", icon: GitCompareArrows, hint: "4" },
  { id: "review", label: "Review Queue", icon: ClipboardCheck, hint: "5" },
  { id: "pipeline", label: "Pipeline", icon: Rocket, hint: "6" },
  { id: "skills", label: "Runtime Skills", icon: Sparkles, hint: "" },
  { id: "damru", label: "Stealth Lab", icon: Fingerprint, hint: "7" },
  { id: "templates", label: "Templates", icon: Waypoints, hint: "" },
  { id: "phone", label: "Real Phone", icon: Smartphone, hint: "" },
  { id: "spec", label: "OpenAPI & Sessions", icon: FileJson, hint: "8" },
  { id: "access", label: "Access & Keys", icon: KeyRound, hint: "9" },
  { id: "audit", label: "Audit Trail", icon: ScrollText, hint: "0" },
  { id: "docs", label: "Docs & FAQ", icon: BookOpen, hint: "g h" },
];

// Number hints attach to the views that declare them (templates & docs are
// chord-only: "g t" / "g h" — fixes the old off-by-one where docs displayed 0
// while 0 actually navigated to Audit).
const VIEW_BY_HINT = new Map(NAV.filter((n) => /^[0-9]$/.test(n.hint)).map((n) => [n.hint, n.id]));
const GOTO_KEYS = new Map<string, View>([
  ["d", "dashboard"], ["a", "analytics"], ["c", "apps"], ["f", "diff"], ["r", "review"],
  ["p", "pipeline"], ["u", "skills"], ["s", "damru"], ["t", "templates"], ["v", "phone"], ["o", "spec"], ["k", "access"], ["l", "audit"], ["h", "docs"],
]);

function NavList({ view, badge, onNavigate }: { view: View; badge: string | null; onNavigate: (v: View) => void }) {
  return (
    <nav className="flex flex-col gap-1" aria-label="Primary">
      {NAV.map((item) => {
        const Icon = item.icon;
        const itemBadge = item.id === "review" ? badge : null;
        return (
          <button
            key={item.id}
            onClick={() => onNavigate(item.id)}
            aria-current={view === item.id ? "page" : undefined}
            className={cn(
              "group flex items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition-all",
              view === item.id
                ? "border border-emerald-500/30 bg-emerald-500/10 font-medium text-emerald-300"
                : "border border-transparent text-zinc-400 hover:bg-white/4 hover:text-zinc-100"
            )}
          >
            <Icon className={cn("h-4 w-4 shrink-0", view === item.id ? "text-emerald-400" : "text-zinc-500 group-hover:text-zinc-300")} />
            <span className="truncate">{item.label}</span>
            {itemBadge && itemBadge !== "0" && (
              <span className="ml-auto rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-400">{itemBadge}</span>
            )}
            <span
              className={cn(
                "hidden shrink-0 rounded border border-zinc-800 bg-black/30 px-1 font-mono text-[9px] text-zinc-600 lg:group-hover:inline",
                itemBadge && itemBadge !== "0" ? "ml-1.5" : "ml-auto",
                item.hint === "" && "invisible",
              )}
              title={item.hint ? `Press ${item.hint}` : undefined}
            >
              {item.hint || "·"}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

const SHORTCUT_GROUPS: { title: string; keys: { k: string; d: string }[] }[] = [
  {
    title: "Navigation",
    keys: [
      { k: "1 … 0", d: "jump to view by number (dashboard…audit)" },
      { k: "g then d/a/c/f/r/p/u/s/t/v/o/k/l/h", d: "goto dashboard / analytics / catalog / diff / review / pipeline / runtime skills / stealth lab / templates / virtual phone / openapi / keys / audit / docs" },
      { k: "⌘K or /", d: "open command palette & global action search" },
      { k: "?", d: "show this shortcuts overlay" },
      { k: "Esc", d: "close overlays & drawers" },
    ],
  },
];

function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg border-zinc-800 bg-card p-0">
        <DialogHeader className="border-b border-zinc-800 px-5 py-4">
          <DialogTitle className="flex items-center gap-2 text-sm font-bold">
            <Command className="h-4 w-4 text-emerald-400" /> Keyboard shortcuts
          </DialogTitle>
          <DialogDescription className="sr-only">List of global keyboard shortcuts</DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-4 overflow-y-auto p-5">
          {SHORTCUT_GROUPS.map((g) => (
            <div key={g.title}>
              <div className="mb-2 font-mono text-[10px] uppercase tracking-widest text-emerald-400">{g.title}</div>
              <div className="space-y-1.5">
                {g.keys.map((k) => (
                  <div key={k.k} className="flex items-center justify-between gap-4 rounded-md border border-zinc-800/70 bg-black/25 px-3 py-2">
                    <kbd className="shrink-0 rounded border border-zinc-700 bg-black/60 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">{k.k}</kbd>
                    <span className="text-right text-[11px] text-muted-foreground">{k.d}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function Page() {
  const [view, setView] = useState<View>("dashboard");
  const [appId, setAppId] = useState<string | null>(null);
  const [actionId, setActionId] = useState<string | null>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [stats, setStats] = useState<StatsDTO | null>(null);
  const [stealthActionId, setStealthActionId] = useState<string | null>(null);

  const launchStealthReplay = useCallback((actionId: string) => {
    setStealthActionId(actionId);
    setActionId(null); // close the drawer
    navigateRef.current("damru");
  }, []);

  const refreshStats = useCallback(() => {
    fetch("/api/stats").then((r) => r.json()).then(setStats).catch(() => {});
  }, []);

  useEffect(() => {
    refreshStats();
    const t = setInterval(refreshStats, 20_000);
    return () => clearInterval(t);
  }, [refreshStats]);

  const navigate = useCallback((v: string, nextAppId?: string) => {
    setView(v as View);
    if (v === "apps") setAppId(nextAppId ?? null);
    setMobileNav(false);
    setShortcutsOpen(false);
    window.scrollTo({ top: 0 });
  }, []);

  const openAction = useCallback((id: string) => setActionId(id), []);

  const navigateRef = useRef(navigate);
  const refreshStatsRef = useRef(refreshStats);
  // global pipeline event subscription: toasts on job start/finish from ANY view,
  // plus a live header chip while jobs are running
  const { runningCount, live, events, unread, markAllRead, clearEvents } = usePipelineEvents(
    useCallback((v: string, appId?: string) => {
      navigateRef.current(v, appId);
      refreshStatsRef.current();
    }, [])
  );

  // ─── Global keyboard shortcuts: 1-0, g-chords, /, ? ─────────────────
  useEffect(() => {
    let pendingGoto: string | null = null;
    let gotoTimer: ReturnType<typeof setTimeout> | null = null;

    function isTypingTarget(t: EventTarget | null): boolean {
      if (!(t instanceof HTMLElement)) return false;
      const tag = t.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
    }

    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;

      if (pendingGoto) {
        const target = GOTO_KEYS.get(e.key.toLowerCase());
        if (target) {
          e.preventDefault();
          navigate(target);
        }
        pendingGoto = null;
        if (gotoTimer) clearTimeout(gotoTimer);
        return;
      }

      if (e.key === "g" || e.key === "G") {
        pendingGoto = "g";
        if (gotoTimer) clearTimeout(gotoTimer);
        gotoTimer = setTimeout(() => (pendingGoto = null), 1200);
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
        return;
      }
      const idx = VIEW_BY_HINT.get(e.key);
      if (idx && !e.shiftKey) {
        e.preventDefault();
        navigate(idx);
      }
    }

    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (gotoTimer) clearTimeout(gotoTimer);
    };
  }, [navigate]);

  return (
    <div className="grid-bg flex min-h-screen flex-col bg-background">
      {/* ─── Header ─────────────────────────────────────────── */}
      <header className="sticky top-0 z-40 border-b border-zinc-800/80 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1600px] items-center gap-3 px-4 md:px-6">
          <button className="rounded-md p-1.5 text-zinc-400 hover:bg-white/5 hover:text-zinc-100 lg:hidden" onClick={() => setMobileNav(true)} aria-label="Open navigation">
            <Menu className="h-5 w-5" />
          </button>
          <button onClick={() => navigate("dashboard")} className="flex items-center gap-2.5" aria-label="Shadow APK Gateway home">
            <ShadowLogo className="h-7 w-7" />
            <span className="hidden text-sm font-bold tracking-tight sm:inline">
              Shadow <span className="text-emerald-400">APK</span> Gateway
            </span>
          </button>
          <span className="hidden items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/8 px-2.5 py-1 font-mono text-[10px] text-emerald-400 md:inline-flex">
            <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-emerald-400" />
            gateway online
          </span>
          <JobsIndicator count={runningCount} live={live} onClick={() => navigate("pipeline")} />
          <div className="ml-auto flex items-center gap-2 font-mono text-[10px] text-zinc-500">
            <SessionMenu />
            <ActivityCenter
              events={events}
              unread={unread}
              live={live}
              onMarkRead={markAllRead}
              onClear={clearEvents}
              onNavigate={navigate}
            />
            <button
              onClick={() => setShortcutsOpen(true)}
              className="hidden items-center gap-1.5 rounded-md border border-zinc-800 bg-black/30 px-2 py-1.5 transition-colors hover:border-emerald-500/40 hover:text-emerald-400 sm:inline-flex"
              title="Keyboard shortcuts (?)"
              aria-label="Show keyboard shortcuts"
            >
              <kbd className="font-mono text-[10px] text-zinc-500">?</kbd>
            </button>
            <button
              onClick={() => setPaletteOpen(true)}
              className="inline-flex items-center gap-2 rounded-md border border-zinc-800 bg-black/30 px-2.5 py-1.5 transition-colors hover:border-emerald-500/40 hover:text-emerald-400"
              title="Command palette (Ctrl/Cmd+K or /)"
              aria-label="Open command palette"
            >
              <Command className="h-3.5 w-3.5" />
              <span className="hidden text-[10px] tracking-widest text-zinc-500 md:inline">⌘K</span>
            </button>
            <span className="hidden sm:inline">{stats ? `${stats.apps} apps · ${stats.actions} actions` : "…"} </span>
            <a
              href="https://github.com/usemanusai/shadow-apk-gateway"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-zinc-800 px-2 py-1 transition-colors hover:border-emerald-500/40 hover:text-emerald-400"
            >
              <Github className="h-3.5 w-3.5" /> <span className="hidden md:inline">usemanusai</span>
            </a>
          </div>
        </div>
      </header>

      {/* ─── Body ───────────────────────────────────────────── */}
      <div className="mx-auto flex w-full max-w-[1600px] flex-1 px-4 md:px-6">
        {/* Sidebar (desktop) */}
        <aside className="sticky top-14 hidden h-[calc(100vh-3.5rem)] w-60 shrink-0 flex-col gap-6 py-6 pr-6 lg:flex">
          <NavList view={view} badge={stats ? String(stats.pending) : null} onNavigate={(v) => navigate(v)} />
          <div className="mt-auto rounded-lg border border-zinc-800/80 bg-card/40 p-3">
            <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-emerald-400">
              <ShieldCheck className="h-3.5 w-3.5" /> offline capable
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
              Static-only mode works fully offline. Dynamic mode requires Docker + KVM emulator.
            </p>
          </div>
        </aside>

        {/* Main */}
        <main className="min-w-0 flex-1 py-6">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={view + (appId ?? "")}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.18, ease: "easeOut" }}
            >
              {view === "dashboard" && <DashboardView onNavigate={navigate} onOpenAction={openAction} />}
              {view === "analytics" && <AnalyticsView onOpenAction={openAction} />}
              {view === "apps" && <AppsView selectedAppId={appId} onSelectApp={setAppId} onOpenAction={openAction} />}
              {view === "diff" && <DiffView onOpenAction={openAction} />}
              {view === "review" && <ReviewView onOpenAction={openAction} />}
              {view === "pipeline" && <PipelineView onNavigate={navigate} />}
              {view === "skills" && <SkillsView onNavigate={navigate} />}
              {view === "damru" && (
                <DamruView
                  onOpenAction={openAction}
                  pendingActionId={stealthActionId}
                  onPendingConsumed={() => setStealthActionId(null)}
                />
              )}
              {view === "templates" && <TemplatesView onNavigate={navigate} />}
              {view === "phone" && <PhoneView onNavigate={navigate} />}
              {view === "spec" && <SpecView />}
              {view === "access" && <AccessView />}
              {view === "audit" && <AuditView />}
              {view === "docs" && <DocsView />}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      {/* ─── Footer (sticky bottom) ─────────────────────────── */}
      <footer className="mt-auto border-t border-zinc-800/80 bg-background/90">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-4 font-mono text-[10px] text-zinc-500 md:px-6" style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}>
          <span className="inline-flex items-center gap-1.5">
            <ShadowLogo className="h-4 w-4" />
            shadow-apk-gateway <span className="text-zinc-600">v1.0.0 · M8 web dashboard</span>
          </span>
          <span className="hidden text-zinc-700 sm:inline">|</span>
          <span>static (L2) + dynamic (L3) → merger (L4) → gateway (L5)</span>
          <span className="ml-auto inline-flex items-center gap-1 text-zinc-600">
            for authorized security research only
            <ShieldCheck className="h-3 w-3 text-emerald-500/70" />
          </span>
        </div>
      </footer>

      {/* ─── Mobile nav sheet ───────────────────────────────── */}
      <Sheet open={mobileNav} onOpenChange={setMobileNav}>
        <SheetContent side="left" className="w-72 border-r border-zinc-800 bg-background p-4">
          <SheetHeader className="mb-4 flex flex-row items-center gap-2 border-b border-zinc-800 pb-3 text-left">
            <ShadowLogo className="h-6 w-6" />
            <SheetTitle className="text-sm">Navigation</SheetTitle>
          </SheetHeader>
          <NavList view={view} badge={stats ? String(stats.pending) : null} onNavigate={(v) => navigate(v)} />
        </SheetContent>
      </Sheet>

      {/* ─── Action detail drawer ───────────────────────────── */}
      <ActionDrawer actionId={actionId} onClose={() => setActionId(null)} onActionChanged={refreshStats} onStealthReplay={launchStealthReplay} />

      {/* ─── Command palette (⌘K) ───────────────────────────── */}
      <CommandPalette open={paletteOpen} setOpen={setPaletteOpen} onNavigate={navigate} onOpenAction={openAction} />

      {/* ─── Keyboard shortcuts overlay (?) ─────────────────── */}
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import type { ActionDTO, AppDTO } from "@/lib/types";
import { MethodBadge } from "@/components/shadow/bits";
import {
  Activity,
  BookOpen,
  Boxes,
  ClipboardCheck,
  FileJson,
  Fingerprint,
  GitCompareArrows,
  KeyRound,
  LayoutDashboard,
  Loader2,
  Radio,
  Rocket,
  ScrollText,
  Sparkles,
  Waypoints,
  Smartphone,
  Zap,
} from "lucide-react";

const NAV_ITEMS = [
  { id: "dashboard", label: "Dashboard", hint: "gateway overview & charts", icon: LayoutDashboard },
  { id: "analytics", label: "Analytics", hint: "execution trends, latency & heatmap", icon: Activity },
  { id: "apps", label: "Apps & Actions", hint: "explore discovered API surfaces", icon: Boxes },
  { id: "diff", label: "APK Diffing", hint: "compare API surfaces across apps", icon: GitCompareArrows },
  { id: "review", label: "Review Queue", hint: "approve / reject actions", icon: ClipboardCheck },
  { id: "pipeline", label: "Pipeline", hint: "submit APK for analysis", icon: Rocket },
  { id: "skills", label: "Runtime Skills", hint: "compiled SKILL.md packages · verify · MCP setup", icon: Sparkles },
  { id: "damru", label: "Stealth Lab", hint: "Damru device farm · stealth replays & benchmarks", icon: Fingerprint },
  { id: "templates", label: "Workflow Templates", hint: "10 automation blueprints · AI-customizable · live runs", icon: Waypoints },
  { id: "phone", label: "Real Phone", hint: "controllable device · watch agents operate live", icon: Smartphone },
  { id: "spec", label: "OpenAPI & Sessions", hint: "spec.json / spec.yaml export", icon: FileJson },
  { id: "access", label: "Access & Keys", hint: "API keys, scopes & rate limits", icon: KeyRound },
  { id: "audit", label: "Audit Trail", hint: "masked gateway activity log", icon: ScrollText },
  { id: "docs", label: "Docs & FAQ", hint: "architecture & scoring model", icon: BookOpen },
];

interface ActionHit extends ActionDTO {
  appName: string;
}

export function CommandPalette({
  open,
  setOpen,
  onNavigate,
  onOpenAction,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
  onNavigate: (view: string, appId?: string) => void;
  onOpenAction?: (actionId: string) => void;
}) {
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ActionHit[]>([]);
  const [searching, setSearching] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) return;
    fetch("/api/apps")
      .then((r) => r.json())
      .then(setApps)
      .catch(() => {});
  }, [open]);

  // debounced global action search (server-side, cross-app)
  useEffect(() => {
    if (!open) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    const q = query.trim();
    if (q.length < 2) {
      // hits are derived-empty for short queries; nothing to fetch
      return;
    }
    timerRef.current = setTimeout(() => {
      setSearching(true);
      fetch(`/api/actions/search?q=${encodeURIComponent(q)}`)
        .then((r) => r.json())
        .then((d) => setHits(d.results ?? []))
        .catch(() => setHits([]))
        .finally(() => setSearching(false));
    }, 220);
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        setSearching(false);
      }
    };
  }, [query, open]);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (!open) setQuery("");
        setOpen(!open);
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [open, setOpen]);

  function run(view: string, appId?: string) {
    setQuery("");
    setOpen(false);
    onNavigate(view, appId);
  }

  function openHit(a: ActionHit) {
    setQuery("");
    setOpen(false);
    onOpenAction?.(a.id);
  }

  const trimmed = query.trim();
  const showActions = trimmed.length >= 2;
  const visibleHits = showActions ? hits : [];

  return (
    <CommandDialog open={open} onOpenChange={setOpen}>
      <CommandInput placeholder="Search views, apps, actions…" className="h-11 border-0 bg-transparent" value={query} onValueChange={setQuery} />
      <CommandList className="shadow-scroll">
        <CommandEmpty className="py-6 text-center font-mono text-xs text-muted-foreground">
          {searching ? "searching…" : "No matches found."}
        </CommandEmpty>

        {showActions && (
          <CommandGroup heading={searching ? "Actions — searching…" : `Actions (${visibleHits.length})`}>
            {visibleHits.map((a) => (
              <CommandItem
                key={a.id}
                value={`action ${a.method} ${a.path} ${a.name} ${a.appName}`}
                onSelect={() => openHit(a)}
                className="gap-2 font-mono text-xs text-zinc-300 aria-selected:bg-emerald-500/10 aria-selected:text-emerald-300"
              >
                <MethodBadge method={a.method} className="min-w-[42px]" />
                <span className="truncate text-zinc-200">{a.path}</span>
                <span className="ml-auto flex shrink-0 items-center gap-2 text-[10px] text-zinc-600">
                  {a.dynamicVerified && <Radio className="h-3 w-3 text-emerald-500" />}
                  <span className="rounded bg-zinc-800/80 px-1 py-0.5">{a.appName}</span>
                  <span>{a.confidence.toFixed(2)}</span>
                </span>
              </CommandItem>
            ))}
            {!searching && visibleHits.length === 0 && (
              <div className="px-3 py-2 text-center font-mono text-[11px] text-zinc-600">no action endpoints match “{trimmed}”</div>
            )}
          </CommandGroup>
        )}

        {showActions && <CommandSeparator className="bg-zinc-800" />}

        <CommandGroup heading="Navigate">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <CommandItem key={item.id} value={`go ${item.label} ${item.hint}`} onSelect={() => run(item.id)} className="gap-2.5 font-mono text-xs text-zinc-300 aria-selected:bg-emerald-500/10 aria-selected:text-emerald-300">
                <Icon className="h-3.5 w-3.5 text-emerald-400" />
                <span>{item.label}</span>
                <span className="ml-auto text-[10px] text-zinc-600">{item.hint}</span>
              </CommandItem>
            );
          })}
        </CommandGroup>

        {!showActions && (
          <>
            <CommandSeparator className="bg-zinc-800" />
            <CommandGroup heading="Jump to app catalog">
              {apps.map((a) => (
                <CommandItem key={a.id} value={`app ${a.name} ${a.packageName}`} onSelect={() => run("apps", a.id)} className="gap-2.5 font-mono text-xs text-zinc-300 aria-selected:bg-emerald-500/10 aria-selected:text-emerald-300">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-emerald-500/15 text-[9px] font-bold text-emerald-400">
                    {a.name.slice(0, 2).toUpperCase()}
                  </span>
                  <span className="truncate">{a.name}</span>
                  <span className="ml-auto text-[10px] text-zinc-600">{a.stats?.actions ?? 0} actions</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {showActions && visibleHits.length > 0 && (
          <>
            <CommandSeparator className="bg-zinc-800" />
            <div className="flex items-center gap-1.5 px-3 py-1.5 font-mono text-[10px] text-zinc-600">
              <Zap className="h-3 w-3 text-emerald-500/70" /> Enter opens the action drawer (docs · evidence · execute)
              {searching && <Loader2 className="ml-auto h-3 w-3 animate-spin" />}
            </div>
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}

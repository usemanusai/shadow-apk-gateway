"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ArrowLeft, Bookmark, BookmarkPlus, Boxes, ChevronLeft, ChevronRight, Copy, Download, Ellipsis, FileArchive, FileDown, FileJson, FileUp, Filter, HardDriveDownload, Layers, Radio, Rows3, Search, Send, X } from "lucide-react";
import { BandBadge, ConfidenceMeter, MethodBadge, RiskTag, SourceChip, StatusBadge, fmtBytes, timeAgo } from "@/components/shadow/bits";
import type { ActionDTO, AppDTO } from "@/lib/types";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

export function AppsView({ selectedAppId, onSelectApp, onOpenAction }: { selectedAppId: string | null; onSelectApp: (id: string | null) => void; onOpenAction: (id: string) => void }) {
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/apps")
      .then((r) => r.json())
      .then(setApps)
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
        <Boxes className="mr-2 h-4 w-4 animate-pulse text-emerald-400" /> loading catalog…
      </div>
    );
  }

  if (!selectedAppId) {
    return (
      <div className="space-y-5">
        <header>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Application Catalog</h1>
          <p className="mt-1 text-sm text-muted-foreground">Indexed APKs and their discovered API surfaces. Select an app to explore its action catalog.</p>
        </header>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {apps.map((app) => (
            <button key={app.id} onClick={() => onSelectApp(app.id)} className="group flex flex-col rounded-xl border bg-card/60 p-5 text-left transition-all hover:-translate-y-0.5 hover:border-emerald-500/40 hover:shadow-[0_8px_30px_rgba(52,211,153,0.07)]">
              <div className="flex items-start justify-between gap-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/8">
                  <FileArchive className="h-5 w-5 text-emerald-400" />
                </div>
                <BandBadge band={app.stats && app.stats.avgConfidence >= 0.75 ? "high" : app.stats && app.stats.avgConfidence >= 0.4 ? "medium" : "low"} />
              </div>
              <h3 className="mt-3 font-semibold group-hover:text-emerald-400">{app.name}</h3>
              <p className="font-mono text-[11px] text-muted-foreground">{app.packageName}</p>
              <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[10px] text-zinc-500">
                <span className="rounded border border-zinc-800 px-1.5 py-0.5">v{app.version} ({app.versionCode})</span>
                <span className="rounded border border-zinc-800 px-1.5 py-0.5">{fmtBytes(app.sizeBytes)}</span>
                <span className={cn("rounded border px-1.5 py-0.5", app.analysisMode === "static" ? "border-zinc-700 text-zinc-400" : "border-violet-500/40 text-violet-400")}>{app.analysisMode}</span>
              </div>
              <div className="mt-4 grid grid-cols-4 gap-1.5 text-center font-mono text-[10px]">
                <MiniStat label="actions" value={app.stats?.actions ?? 0} className="text-emerald-400" />
                <MiniStat label="approved" value={app.stats?.approved ?? 0} className="text-emerald-400" />
                <MiniStat label="pending" value={app.stats?.pending ?? 0} className="text-amber-400" />
                <MiniStat label="dynamic" value={app.stats?.dynamicVerified ?? 0} className="text-violet-400" />
              </div>
              <div className="mt-4 flex items-center justify-between border-t border-zinc-800/70 pt-3">
                <span className="font-mono text-[10px] text-muted-foreground">avg confidence {app.stats?.avgConfidence.toFixed(2) ?? "—"}</span>
                <span className="inline-flex items-center gap-0.5 font-mono text-[10px] uppercase tracking-widest text-emerald-400 opacity-0 transition-opacity group-hover:opacity-100">
                  explore <ChevronRight className="h-3 w-3" />
                </span>
              </div>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return <AppDetail appId={selectedAppId} onBack={() => onSelectApp(null)} onOpenAction={onOpenAction} />;
}

function MiniStat({ label, value, className }: { label: string; value: number; className?: string }) {
  return (
    <div className="rounded border border-zinc-800 bg-black/25 px-1 py-1.5">
      <span className={cn("block text-sm font-bold", className)}>{value}</span>
      <span className="text-zinc-500">{label}</span>
    </div>
  );
}

// ─── App detail + action explorer (paginated, sortable) ─────────────
interface FilterPreset {
  id: string;
  name: string;
  filters: { q: string; method: string; status: string; band: string; source: string; risk: string };
  createdAt: number;
}
const PRESETS_KEY = "shadow.filterPresets.v1";

function AppDetail({ appId, onBack, onOpenAction }: { appId: string; onBack: () => void; onOpenAction: (id: string) => void }) {
  const [app, setApp] = useState<AppDTO | null>(null);
  const [actions, setActions] = useState<ActionDTO[]>([]);
  const [riskTags, setRiskTags] = useState<string[]>([]);

  // filters
  const [q, setQ] = useState("");
  const [method, setMethod] = useState("all");
  const [status, setStatus] = useState("all");
  const [band, setBand] = useState("all");
  const [source, setSource] = useState("all");
  const [risk, setRisk] = useState("all");

  // table controls: pagination, sort, row density
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState("25");
  const [sort, setSort] = useState("conf-desc");
  const [density, setDensity] = useState<"compact" | "cozy">("cozy");

  // saved filter presets (localStorage, shared across apps)
  const [presets, setPresets] = useState<FilterPreset[]>([]);
  const [saveOpen, setSaveOpen] = useState(false);
  const [presetName, setPresetName] = useState("");

  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const raw = localStorage.getItem(PRESETS_KEY);
        if (raw) setPresets(JSON.parse(raw) as FilterPreset[]);
      } catch {
        /* corrupt presets — start fresh */
      }
    }, 0);
    return () => clearTimeout(t);
  }, []);

  const currentFilters = { q, method, status, band, source, risk };
  const persistPresets = useCallback((next: FilterPreset[]) => {
    setPresets(next);
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
    } catch {
      /* storage full/blocked — in-memory only */
    }
  }, []);

  function savePreset() {
    const name = presetName.trim();
    if (!name) return;
    const preset: FilterPreset = { id: `p${Date.now().toString(36)}`, name: name.slice(0, 40), filters: { q, method, status, band, source, risk }, createdAt: Date.now() };
    persistPresets([...presets, preset]);
    setPresetName("");
    setSaveOpen(false);
    toast({ title: "Preset saved", description: `“${preset.name}” is available in every app catalog.` });
  }

  function applyPreset(p: FilterPreset) {
    setQ(p.filters.q);
    setMethod(p.filters.method);
    setStatus(p.filters.status);
    setBand(p.filters.band);
    setSource(p.filters.source);
    setRisk(p.filters.risk);
    toast({ title: "Preset applied", description: p.name });
  }

  function deletePreset(id: string) {
    const gone = presets.find((p) => p.id === id);
    // functional update: safe even if several deletes land in one batch
    setPresets((prev) => {
      const next = prev.filter((p) => p.id !== id);
      try {
        localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
      } catch {
        /* storage blocked — state already updated */
      }
      return next;
    });
    if (gone) toast({ title: "Preset deleted", description: gone.name });
  }

  // ── preset portability: export / import (JSON file) ──────────────
  const fileInputRef = useRef<HTMLInputElement>(null);

  function exportPresets() {
    if (presets.length === 0) {
      toast({ title: "No presets to export", description: "Save at least one filter preset first." });
      return;
    }
    const payload = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), presets }, null, 2);
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "shadow-filter-presets.json";
    a.click();
    URL.revokeObjectURL(url);
    toast({ title: "Presets exported", description: `${presets.length} preset${presets.length === 1 ? "" : "s"} → shadow-filter-presets.json` });
  }

  function importPresets(file: File) {
    file
      .text()
      .then((txt) => {
        const parsed = JSON.parse(txt) as unknown;
        const list = Array.isArray(parsed) ? parsed : (parsed as { presets?: unknown })?.presets;
        if (!Array.isArray(list)) throw new Error("bad shape");
        const valid: FilterPreset[] = [];
        for (const item of list) {
          const f = item as Partial<FilterPreset>;
          const fl = f?.filters as Partial<FilterPreset["filters"]> | undefined;
          if (typeof f?.name === "string" && f.name.trim() && fl && ["q", "method", "status", "band", "source", "risk"].every((k) => typeof fl[k as keyof typeof fl] === "string")) {
            valid.push({
              id: typeof f.id === "string" && f.id ? f.id : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
              name: f.name.slice(0, 40),
              filters: fl as FilterPreset["filters"],
              createdAt: typeof f.createdAt === "number" ? f.createdAt : Date.now(),
            });
          }
        }
        if (valid.length === 0) {
          toast({ title: "Nothing imported", description: "No valid presets found in that file." });
          return;
        }
        const existingIds = new Set(presets.map((p) => p.id));
        const merged = [...presets, ...valid.filter((v) => !existingIds.has(v.id))];
        persistPresets(merged);
        toast({ title: "Presets imported", description: `${valid.length} imported · ${merged.length} total` });
      })
      .catch(() => {
        toast({ title: "Import failed", description: "That file isn't a valid presets export.", variant: "destructive" });
      });
  }

  const activePresetId = presets.find((p) => JSON.stringify(p.filters) === JSON.stringify(currentFilters))?.id;

  const loadActions = useCallback(() => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (method !== "all") params.set("method", method);
    if (status !== "all") params.set("status", status);
    if (band !== "all") params.set("band", band);
    if (source !== "all") params.set("source", source);
    if (risk !== "all") params.set("risk", risk);
    fetch(`/api/apps/${appId}/actions?${params}`)
      .then((r) => r.json())
      .then((d) => {
        setActions(d.actions ?? []);
        setRiskTags(d.riskTags ?? []);
      });
  }, [appId, q, method, status, band, source, risk]);

  useEffect(() => {
    fetch(`/api/apps/${appId}`)
      .then((r) => r.json())
      .then(setApp);
  }, [appId]);

  useEffect(() => {
    const t = setTimeout(loadActions, 200);
    return () => clearTimeout(t);
  }, [loadActions]);

  // reset to page 1 whenever the result set changes (state-during-render pattern, no effect needed)
  const filterKey = `${q}|${method}|${status}|${band}|${source}|${risk}|${pageSize}|${sort}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey);
    setPage(1);
  }

  const sorted = useMemo(() => {
    const list = [...actions];
    switch (sort) {
      case "conf-asc":
        return list.sort((a, b) => a.confidence - b.confidence);
      case "path":
        return list.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
      case "name":
        return list.sort((a, b) => a.name.localeCompare(b.name));
      default:
        return list.sort((a, b) => b.confidence - a.confidence);
    }
  }, [actions, sort]);

  const size = pageSize === "all" ? Math.max(sorted.length, 1) : parseInt(pageSize, 10);
  const pageCount = Math.max(1, Math.ceil(sorted.length / size));
  const safePage = Math.min(page, pageCount);
  const pageRows = sorted.slice((safePage - 1) * size, safePage * size);
  const rangeStart = sorted.length === 0 ? 0 : (safePage - 1) * size + 1;
  const rangeEnd = Math.min(safePage * size, sorted.length);

  const hasFilters = q || method !== "all" || status !== "all" || band !== "all" || source !== "all" || risk !== "all";

  if (!app) return <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">loading app…</div>;

  return (
    <div className="space-y-5">
      <button onClick={onBack} className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground transition-colors hover:text-emerald-400">
        <ArrowLeft className="h-3.5 w-3.5" /> back to catalog
      </button>

      {/* App header */}
      <div className="panel-glow rounded-xl border border-emerald-500/20 bg-card/70 p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl font-bold tracking-tight md:text-2xl">{app.name}</h1>
            <p className="mt-1 font-mono text-xs text-muted-foreground">
              {app.packageName} · v{app.version} ({app.versionCode}) · {fmtBytes(app.sizeBytes)} · sha256 {app.sha256.slice(0, 20)}…
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {app.analyzers.map((a) => (
                <span key={a} className="rounded border border-zinc-800 bg-black/30 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">{a}</span>
              ))}
              <span className="rounded border border-emerald-500/30 bg-emerald-500/8 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">analyzed {timeAgo(app.analyzedAt)}</span>
            </div>
          </div>
          <div className="flex flex-col items-end gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" className="h-8 border-emerald-500/40 bg-emerald-500/8 font-mono text-xs text-emerald-300 hover:bg-emerald-500/15 hover:text-emerald-200">
                  <Download className="mr-1.5 h-3.5 w-3.5" /> Export
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="border-zinc-800 bg-zinc-950 font-mono text-xs">
                <DropdownMenuLabel className="text-[10px] uppercase tracking-widest text-zinc-500">review-cli export</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => window.open(`/api/apps/${appId}/catalog`, "_blank")} className="gap-2 aria-selected:bg-emerald-500/10">
                  <FileJson className="h-3.5 w-3.5 text-emerald-400" /> catalog.json — approved only
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => window.open(`/api/apps/${appId}/catalog?include_unapproved=true`, "_blank")} className="gap-2 aria-selected:bg-emerald-500/10">
                  <FileJson className="h-3.5 w-3.5 text-amber-400" /> catalog.json — include unapproved
                </DropdownMenuItem>
                <DropdownMenuSeparator className="bg-zinc-800" />
                <DropdownMenuItem onClick={() => window.open(`/api/apps/${appId}/har`, "_blank")} className="gap-2 aria-selected:bg-emerald-500/10">
                  <HardDriveDownload className="h-3.5 w-3.5 text-cyan-400" /> capture.har — Frida traces (HAR 1.2)
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => window.open(`/api/apps/${appId}/postman`, "_blank")} className="gap-2 aria-selected:bg-emerald-500/10">
                  <Send className="h-3.5 w-3.5 text-orange-400" /> postman_collection.json — v2.1
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <div className="grid grid-cols-3 gap-2 text-center font-mono text-[10px] sm:grid-cols-5">
              <MiniStat label="actions" value={app.stats?.actions ?? 0} className="text-emerald-400" />
              <MiniStat label="approved" value={app.stats?.approved ?? 0} className="text-emerald-400" />
              <MiniStat label="pending" value={app.stats?.pending ?? 0} className="text-amber-400" />
              <MiniStat label="dynamic" value={app.stats?.dynamicVerified ?? 0} className="text-violet-400" />
              <MiniStat label="risk" value={app.stats?.riskActions ?? 0} className="text-red-400" />
            </div>
          </div>
        </div>
        {/* review coverage bar — proportion of approved / pending / rejected actions */}
        {app.stats && app.stats.actions > 0 && (
          <div className="mt-4">
            <div className="flex h-2 overflow-hidden rounded-full bg-black/50" role="img" aria-label={`Review coverage: ${app.stats.approved} approved, ${app.stats.pending} pending, ${app.stats.rejected} rejected`}>
              <div className="h-full bg-emerald-500/80 transition-all duration-500" style={{ width: `${(app.stats.approved / app.stats.actions) * 100}%` }} />
              <div className="h-full bg-amber-500/70 transition-all duration-500" style={{ width: `${(app.stats.pending / app.stats.actions) * 100}%` }} />
              <div className="h-full bg-red-500/60 transition-all duration-500" style={{ width: `${(app.stats.rejected / app.stats.actions) * 100}%` }} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[9px] text-zinc-500">
              <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-1.5 rounded-sm bg-emerald-500/80" /> approved {Math.round((app.stats.approved / app.stats.actions) * 100)}%</span>
              <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-1.5 rounded-sm bg-amber-500/70" /> pending {Math.round((app.stats.pending / app.stats.actions) * 100)}%</span>
              {app.stats.rejected > 0 && (
                <span className="inline-flex items-center gap-1.5"><span className="inline-block h-1.5 w-1.5 rounded-sm bg-red-500/60" /> rejected {Math.round((app.stats.rejected / app.stats.actions) * 100)}%</span>
              )}
              <span className="ml-auto uppercase tracking-widest">review coverage</span>
            </div>
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="rounded-lg border bg-card/50 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-52 flex-1">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, path, host…" className="h-8 border-zinc-800 bg-black/40 pl-8 font-mono text-xs" />
          </div>
          <FilterSelect value={method} onChange={setMethod} options={[["all", "method"], ["GET", "GET"], ["POST", "POST"], ["PUT", "PUT"], ["PATCH", "PATCH"], ["DELETE", "DELETE"]]} />
          <FilterSelect value={status} onChange={setStatus} options={[["all", "status"], ["approved", "approved"], ["pending", "pending"], ["rejected", "rejected"]]} />
          <FilterSelect value={band} onChange={setBand} options={[["all", "confidence"], ["high", "high ≥0.75"], ["medium", "medium"], ["low", "low <0.40"]]} />
          <FilterSelect value={source} onChange={setSource} options={[["all", "source"], ["retrofit", "retrofit"], ["okhttp", "okhttp"], ["webview", "webview"], ["jsasset", "jsasset"], ["deeplink", "deeplink"], ["dynamic", "dynamic"]]} />
          <FilterSelect value={risk} onChange={setRisk} options={[["all", "risk tag"], ...riskTags.map((t) => [t, t] as [string, string])]} />
          <FilterSelect value={sort} onChange={setSort} options={[["conf-desc", "sort: conf ↓"], ["conf-asc", "sort: conf ↑"], ["path", "sort: path"], ["name", "sort: name"]]} />
          {hasFilters && (
            <Button variant="ghost" size="sm" className="h-8 px-2 font-mono text-[10px] text-muted-foreground" onClick={() => { setQ(""); setMethod("all"); setStatus("all"); setBand("all"); setSource("all"); setRisk("all"); }}>
              <X className="mr-1 h-3 w-3" /> clear
            </Button>
          )}
          <Popover open={saveOpen} onOpenChange={setSaveOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                disabled={!hasFilters}
                title={hasFilters ? "Save current filters as a preset" : "Set at least one filter first"}
                className="h-8 px-2 font-mono text-[10px] text-muted-foreground enabled:hover:text-emerald-300"
              >
                <BookmarkPlus className="mr-1 h-3 w-3" /> save
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 border-zinc-800 bg-zinc-950 p-3">
              <div className="font-mono text-[10px] uppercase tracking-widest text-zinc-500">save filter preset</div>
              <Input
                autoFocus
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && savePreset()}
                placeholder="e.g. pending payment risk…"
                maxLength={40}
                className="mt-2 h-8 border-zinc-800 bg-black/40 font-mono text-xs"
              />
              <div className="mt-1 font-mono text-[9px] leading-relaxed text-zinc-600">
                {q && <><span className="text-zinc-400">q:</span> {q.slice(0, 18)}{q.length > 18 ? "…" : " "}</>}
                {[method, status, band, source, risk].filter((v) => v !== "all").join(" · ")}
              </div>
              <div className="mt-2 flex justify-end gap-1.5">
                <Button size="sm" variant="ghost" className="h-7 font-mono text-[10px] text-zinc-500" onClick={() => setSaveOpen(false)}>cancel</Button>
                <Button size="sm" disabled={!presetName.trim()} onClick={savePreset} className="h-7 bg-emerald-500/15 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/25">
                  <Bookmark className="mr-1 h-3 w-3" /> save preset
                </Button>
              </div>
            </PopoverContent>
          </Popover>
          {/* presets portability menu: export / import */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                title="Export or import saved presets"
                aria-label="Preset export and import options"
                className="h-8 w-8 px-0 text-muted-foreground hover:text-emerald-300"
              >
                <Ellipsis className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="border-zinc-800 bg-zinc-950 font-mono text-xs">
              <DropdownMenuLabel className="text-[10px] uppercase tracking-widest text-zinc-500">presets · {presets.length} saved</DropdownMenuLabel>
              <DropdownMenuItem onClick={exportPresets} className="gap-2 aria-selected:bg-emerald-500/10">
                <FileDown className="h-3.5 w-3.5 text-emerald-400" /> export presets (.json)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => fileInputRef.current?.click()} className="gap-2 aria-selected:bg-emerald-500/10">
                <FileUp className="h-3.5 w-3.5 text-cyan-400" /> import presets from file…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            aria-hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) importPresets(f);
              e.target.value = ""; // allow re-importing the same file
            }}
          />
          <div className="ml-auto flex items-center gap-2">
            {/* row density toggle */}
            <div className="flex overflow-hidden rounded border border-zinc-800" role="group" aria-label="Row density">
              <button onClick={() => setDensity("compact")} title="Compact rows" aria-label="Compact rows" className={cn("px-1.5 py-1.5", density === "compact" ? "bg-emerald-500/15 text-emerald-300" : "text-zinc-500 hover:text-zinc-300")}>
                <Rows3 className="h-3 w-3" />
              </button>
              <button onClick={() => setDensity("cozy")} title="Comfortable rows" aria-label="Comfortable rows" className={cn("border-l border-zinc-800 px-1.5 py-1.5", density === "cozy" ? "bg-emerald-500/15 text-emerald-300" : "text-zinc-500 hover:text-zinc-300")}>
                <Layers className="h-3 w-3" />
              </button>
            </div>
            <span className="font-mono text-[10px] text-zinc-500">{actions.length} / {app.stats?.actions ?? 0} actions</span>
          </div>
        </div>
        {/* saved filter presets */}
        {presets.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-zinc-800/60 pt-2" role="list" aria-label="Saved filter presets">
            <Bookmark className="h-3 w-3 text-zinc-600" aria-hidden />
            <span className="mr-1 font-mono text-[9px] uppercase tracking-widest text-zinc-600">presets</span>
            {presets.map((p) => (
              <span
                key={p.id}
                role="listitem"
                className={cn(
                  "group inline-flex max-w-[15rem] items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] transition-all",
                  activePresetId === p.id
                    ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-300 shadow-[0_0_10px_rgba(52,211,153,0.15)]"
                    : "border-zinc-800 text-zinc-400 hover:border-emerald-500/30 hover:text-emerald-300"
                )}
              >
                <button onClick={() => applyPreset(p)} className="truncate" title={`Apply “${p.name}”`} aria-pressed={activePresetId === p.id}>
                  {p.name}
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    deletePreset(p.id);
                  }}
                  className="shrink-0 rounded text-zinc-600 opacity-60 transition-all hover:text-red-400 group-hover:opacity-100"
                  aria-label={`Delete preset ${p.name}`}
                  title="Delete preset"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Action table */}
      <div className="overflow-hidden rounded-lg border bg-card/60">
        <div className="shadow-scroll max-h-[62vh] overflow-y-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-zinc-900/95 backdrop-blur">
              <tr className="border-b border-zinc-800 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
                <th className="px-4 py-2.5 font-medium">Method</th>
                <th className="px-3 py-2.5 font-medium">Endpoint</th>
                <th className="hidden px-3 py-2.5 font-medium lg:table-cell">Confidence</th>
                <th className="hidden px-3 py-2.5 font-medium xl:table-cell">Sources</th>
                <th className="hidden px-3 py-2.5 font-medium md:table-cell">Risk</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map((a) => (
                <ActionRow key={a.id} action={a} density={density} onOpenAction={onOpenAction} />
              ))}
              {pageRows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center text-sm text-muted-foreground">
                    <Filter className="mx-auto mb-2 h-5 w-5 opacity-40" />
                    No actions match the current filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* pagination footer */}
        <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800 bg-zinc-900/50 px-4 py-2.5">
          <span className="font-mono text-[10px] text-zinc-500">
            showing <span className="text-zinc-300">{rangeStart}–{rangeEnd}</span> of <span className="text-zinc-300">{sorted.length}</span>
          </span>
          <div className="flex items-center gap-1">
            <PageBtn disabled={safePage <= 1} onClick={() => setPage(1)} label="First page">«</PageBtn>
            <PageBtn disabled={safePage <= 1} onClick={() => setPage(safePage - 1)} label="Previous page">
              <ChevronLeft className="h-3.5 w-3.5" />
            </PageBtn>
            {pageNumbers(safePage, pageCount).map((p) => (
              <button
                key={p}
                onClick={() => setPage(p)}
                aria-label={`Page ${p}`}
                aria-current={p === safePage ? "page" : undefined}
                className={cn(
                  "h-7 min-w-7 rounded px-1.5 font-mono text-[11px] transition-colors",
                  p === safePage ? "bg-emerald-500/15 font-bold text-emerald-300 ring-1 ring-emerald-500/40" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-200"
                )}
              >
                {p}
              </button>
            ))}
            <PageBtn disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)} label="Next page">
              <ChevronRight className="h-3.5 w-3.5" />
            </PageBtn>
            <PageBtn disabled={safePage >= pageCount} onClick={() => setPage(pageCount)} label="Last page">»</PageBtn>
          </div>
          <div className="ml-auto flex items-center gap-2 font-mono text-[10px] text-zinc-500">
            rows/page
            <Select value={pageSize} onValueChange={setPageSize}>
              <SelectTrigger className="h-7 w-[4.6rem] border-zinc-800 bg-black/40 font-mono text-[11px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
                {["10", "25", "50", "100", "all"].map((s) => (
                  <SelectItem key={s} value={s}>{s}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    </div>
  );
}

function pageNumbers(current: number, total: number): number[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set<number>([1, total, current - 1, current, current + 1]);
  return [...out].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
}

function PageBtn({ disabled, onClick, label, children }: { disabled: boolean; onClick: () => void; label: string; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="flex h-7 min-w-7 items-center justify-center rounded px-1 font-mono text-[11px] text-zinc-400 transition-colors enabled:hover:bg-white/5 enabled:hover:text-emerald-300 disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function ActionRow({ action: a, density, onOpenAction }: { action: ActionDTO; density: "compact" | "cozy"; onOpenAction: (id: string) => void }) {
  const py = density === "compact" ? "py-1.5" : "py-2.5";
  return (
    <tr onClick={() => onOpenAction(a.id)} className="group cursor-pointer border-b border-zinc-800/50 transition-colors last:border-0 hover:bg-emerald-500/4">
      <td className={cn("px-4", py)}><MethodBadge method={a.method} /></td>
      <td className={cn("max-w-0 px-3", py)}>
        <div className="flex items-center gap-2">
          <span className="truncate font-mono text-xs text-zinc-200 group-hover:text-emerald-300">{a.path}</span>
          <button
            onClick={(e) => {
              e.stopPropagation();
              navigator.clipboard.writeText(`${a.method} ${a.urlTemplate}`);
              toast({ title: "Endpoint copied", description: `${a.method} ${a.urlTemplate}` });
            }}
            className="shrink-0 rounded p-1 text-zinc-600 opacity-0 transition-opacity hover:bg-white/5 hover:text-emerald-400 group-hover:opacity-100"
            title="Copy method + URL"
            aria-label={`Copy ${a.name} endpoint`}
          >
            <Copy className="h-3 w-3" />
          </button>
          {a.dynamicVerified && <Radio className="h-3 w-3 shrink-0 text-emerald-500" />}
        </div>
        <div className="truncate text-[11px] text-muted-foreground">{a.name} · {a.host}</div>
      </td>
      <td className={cn("hidden px-3 lg:table-cell", py)}><ConfidenceMeter value={a.confidence} band={a.confidenceBand} /></td>
      <td className={cn("hidden px-3 xl:table-cell", py)}>
        <div className="flex flex-wrap gap-1">
          {a.sources.map((s) => (
            <SourceChip key={s} source={s} />
          ))}
        </div>
      </td>
      <td className={cn("hidden px-3 md:table-cell", py)}>
        <div className="flex flex-wrap gap-1">
          {a.riskTags.length ? a.riskTags.map((t) => <RiskTag key={t} tag={t} />) : <span className="font-mono text-[10px] text-zinc-600">—</span>}
        </div>
      </td>
      <td className={cn("px-3", py)}><StatusBadge status={a.status} /></td>
    </tr>
  );
}

function FilterSelect({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-8 w-auto min-w-[7.2rem] border-zinc-800 bg-black/40 font-mono text-[11px]">
        <SelectValue placeholder={options[0][1]} />
      </SelectTrigger>
      <SelectContent className="border-zinc-800 bg-zinc-900 font-mono text-xs">
        {options.map(([v, label]) => (
          <SelectItem key={v} value={v}>{label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

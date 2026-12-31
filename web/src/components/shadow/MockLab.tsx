"use client";

// ─── Mock Lab: WireMock-style scenario overrides for the replay engine ─────
// Create mock response scenarios per action, activate one as a persistent
// override, or pick one ad-hoc for the next execute call.

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { JsonBlock } from "@/components/shadow/bits";
import type { ScenarioDTO } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ChevronDown, FlaskConical, Loader2, Plus, Power, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "@/hooks/use-toast";

interface Props {
  actionId: string;
  selectedId: string; // "" = gateway default
  onSelect: (id: string) => void;
}

export function MockLab({ actionId, selectedId, onSelect }: Props) {
  const [scenarios, setScenarios] = useState<ScenarioDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [managing, setManaging] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // create form
  const [name, setName] = useState("");
  const [status, setStatus] = useState("200");
  const [delayMs, setDelayMs] = useState("0");
  const [bodyText, setBodyText] = useState("{}");
  const [activateNow, setActivateNow] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    await Promise.resolve();
    setLoading(true);
    setCreating(false);
    try {
      const res = await fetch(`/api/actions/${actionId}/scenarios`);
      setScenarios(res.ok ? await res.json() : []);
    } catch {
      setScenarios([]);
    } finally {
      setLoading(false);
    }
  }, [actionId]);

  useEffect(() => {
    queueMicrotask(() => {
      void load();
    });
  }, [load]);

  const enabledCount = scenarios.filter((s) => s.enabled).length;

  async function create() {
    setFormError(null);
    if (!name.trim()) {
      setFormError("Name is required");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText || "{}");
    } catch (e) {
      setFormError(`Invalid JSON: ${(e as Error).message}`);
      return;
    }
    const st = parseInt(status, 10);
    if (!Number.isFinite(st) || st < 100 || st > 599) {
      setFormError("Status must be 100–599");
      return;
    }
    const res = await fetch(`/api/actions/${actionId}/scenarios`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim(), status: st, delayMs: parseInt(delayMs, 10) || 0, body: parsed, enabled: activateNow }),
    });
    if (res.status === 201) {
      const sc: ScenarioDTO = await res.json();
      setScenarios((prev) => [sc, ...prev.map((x) => (activateNow ? { ...x, enabled: false } : x))]);
      if (activateNow) onSelect(sc.id);
      toast({ title: "Scenario saved", description: `${sc.name} · ${sc.status} · ${sc.delayMs}ms${sc.enabled ? " · ACTIVE override" : ""}` });
      setName("");
      setStatus("200");
      setDelayMs("0");
      setBodyText("{}");
      setActivateNow(false);
    } else {
      const j = await res.json().catch(() => ({}));
      setFormError(j.detail ?? "Failed to save scenario");
    }
  }

  async function toggleEnable(sc: ScenarioDTO) {
    setBusyId(sc.id);
    const res = await fetch(`/api/scenarios/${sc.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !sc.enabled }),
    });
    if (res.ok) {
      const updated: ScenarioDTO = await res.json();
      setScenarios((prev) => prev.map((x) => (x.id === sc.id ? updated : updated.enabled ? { ...x, enabled: false } : x)));
      if (updated.enabled) onSelect(sc.id);
      else if (selectedId === sc.id) onSelect("");
      toast({ title: updated.enabled ? "Override active" : "Override disabled", description: updated.enabled ? `${updated.name} replaces the engine mock until disabled.` : `${updated.name} no longer overrides executions.` });
    }
    setBusyId(null);
  }

  async function remove(sc: ScenarioDTO) {
    setBusyId(sc.id);
    const res = await fetch(`/api/scenarios/${sc.id}`, { method: "DELETE" });
    if (res.ok) {
      setScenarios((prev) => prev.filter((x) => x.id !== sc.id));
      if (selectedId === sc.id) onSelect("");
      toast({ title: "Scenario deleted", description: sc.name });
    }
    setBusyId(null);
  }

  return (
    <div className="space-y-2 rounded-md border border-violet-500/25 bg-violet-500/[0.04] p-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-mono text-[10px] uppercase tracking-widest text-violet-300">
          <FlaskConical className="mr-1.5 inline h-3.5 w-3.5" />
          Mock lab
          {enabledCount > 0 && (
            <span className="ml-2 rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 text-[9px] font-bold text-violet-300">{enabledCount} active</span>
          )}
        </h4>
        <button onClick={() => setManaging((m) => !m)} className="flex items-center gap-1 font-mono text-[10px] text-violet-300/80 transition-colors hover:text-violet-200" aria-expanded={managing}>
          {managing ? "hide" : "manage"}
          <ChevronDown className={cn("h-3 w-3 transition-transform", managing && "rotate-180")} />
        </button>
      </div>

      {/* scenario picker for the next execute */}
      <select
        value={selectedId}
        onChange={(e) => onSelect(e.target.value)}
        className="h-8 w-full rounded-md border border-zinc-800 bg-black/40 px-2 font-mono text-xs text-zinc-300 outline-none focus:border-violet-500/50"
        aria-label="Mock scenario for next execution"
      >
        <option value="">gateway default · engine mock{enabledCount > 0 ? " (pinned override wins)" : ""}</option>
        {scenarios.map((s) => (
          <option key={s.id} value={s.id}>
            {s.enabled ? "● " : ""}
            {s.name} · {s.status} · {s.delayMs}ms
          </option>
        ))}
      </select>
      <p className="text-[10px] leading-relaxed text-zinc-500">
        Pick a scenario for this execution, or flip the power icon below to pin one as a persistent override for every caller.
      </p>

      {/* management panel */}
      {managing && (
        <div className="space-y-3 border-t border-violet-500/20 pt-3">
          {loading ? (
            <div className="flex justify-center py-3">
              <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            </div>
          ) : (
            <>
              {scenarios.length === 0 && <div className="rounded border border-dashed border-zinc-800 p-3 text-center text-[11px] text-zinc-500">No scenarios yet — stub your first mock response below.</div>}
              <div className="space-y-1.5">
                {scenarios.map((s) => (
                  <div key={s.id} className={cn("rounded border bg-black/40 px-2.5 py-2 transition-colors", s.enabled ? "border-violet-500/50" : "border-zinc-800")}>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => toggleEnable(s)}
                        disabled={busyId === s.id}
                        title={s.enabled ? "Disable persistent override" : "Make active override"}
                        aria-label={s.enabled ? "Disable persistent override" : "Make active override"}
                        className={cn("rounded p-1 transition-colors", s.enabled ? "bg-violet-500/20 text-violet-300" : "text-zinc-500 hover:bg-white/5 hover:text-violet-300")}
                      >
                        {busyId === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
                      </button>
                      <span className={cn("min-w-0 flex-1 truncate font-mono text-[11px]", s.enabled ? "font-semibold text-violet-200" : "text-zinc-300")}>{s.name}</span>
                      <span className={cn("rounded px-1.5 py-0.5 font-mono text-[9px] font-bold", s.status < 300 ? "bg-emerald-500/12 text-emerald-300" : s.status < 500 ? "bg-amber-500/12 text-amber-300" : "bg-red-500/12 text-red-300")}>{s.status}</span>
                      <span className="font-mono text-[9px] text-zinc-500">{s.delayMs}ms</span>
                      <button onClick={() => remove(s)} disabled={busyId === s.id} title="Delete scenario" aria-label="Delete scenario" className="rounded p-1 text-zinc-500 transition-colors hover:bg-red-500/10 hover:text-red-400">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="mt-1.5">
                      <JsonBlock data={s.body} maxHeight="6rem" label="scenario body" />
                    </div>
                  </div>
                ))}
              </div>

              {/* create form */}
              <div className="space-y-2 rounded border border-zinc-800 bg-black/30 p-2.5">
                <button onClick={() => setCreating((c) => !c)} className="flex w-full items-center gap-1.5 font-mono text-[10px] uppercase tracking-widest text-zinc-400 transition-colors hover:text-violet-300" aria-expanded={creating}>
                  <Plus className="h-3 w-3" /> new scenario
                </button>
                {creating && (
                  <div className="space-y-2 pt-1">
                    <div className="grid grid-cols-[1fr_72px_72px] gap-2">
                      <div className="space-y-1">
                        <Label className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">name</Label>
                        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="rate-limited" className="h-7 border-zinc-800 bg-black/50 font-mono text-[11px]" />
                      </div>
                      <div className="space-y-1">
                        <Label className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">status</Label>
                        <Input value={status} onChange={(e) => setStatus(e.target.value)} inputMode="numeric" className="h-7 border-zinc-800 bg-black/50 font-mono text-[11px]" />
                      </div>
                      <div className="space-y-1">
                        <Label className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">delay</Label>
                        <Input value={delayMs} onChange={(e) => setDelayMs(e.target.value)} inputMode="numeric" className="h-7 border-zinc-800 bg-black/50 font-mono text-[11px]" />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label className="font-mono text-[9px] uppercase tracking-wider text-zinc-500">response body (json)</Label>
                      <textarea
                        value={bodyText}
                        onChange={(e) => setBodyText(e.target.value)}
                        rows={4}
                        spellCheck={false}
                        className="w-full resize-y rounded border border-zinc-800 bg-black/60 p-2 font-mono text-[11px] leading-relaxed text-violet-200/90 outline-none transition-colors focus:border-violet-500/50"
                      />
                    </div>
                    {formError && (
                      <p className="flex items-start gap-1 text-[10px] leading-relaxed text-red-400">
                        <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" /> {formError}
                      </p>
                    )}
                    <div className="flex items-center justify-between">
                      <label className="flex cursor-pointer items-center gap-2 font-mono text-[10px] uppercase tracking-wider text-zinc-400">
                        <Switch checked={activateNow} onCheckedChange={setActivateNow} aria-label="Activate immediately" />
                        activate now
                      </label>
                      <Button onClick={create} size="sm" className="h-7 bg-violet-500 px-3 font-bold text-white hover:bg-violet-400">
                        Save scenario
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

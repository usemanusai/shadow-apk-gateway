"use client";

// ─── Runtime Skills view ────────────────────────────────────────────────────
// Lists every compiled apk2skill runtime skill from the Python gateway, with
// SKILL.md / skill.json downloads, static verification, and the apk2skill MCP
// server setup guide. Skills are produced by the Pipeline view with
// profile=uichat or profile=both.

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { CodeBlock, timeAgo } from "@/components/shadow/bits";
import { SkillMcpDialog } from "@/components/shadow/SkillMcpDialog";
import type { AppDTO, SkillDTO, SkillVerificationDTO } from "@/lib/types";
import { fetchSkills, skillJsonUrl, skillMarkdownUrl, verifySkill } from "@/lib/skills/client";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  CheckCircle2,
  Download,
  FileJson,
  FileText,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  TriangleAlert,
} from "lucide-react";

interface VerifyState {
  loading: boolean;
  report?: SkillVerificationDTO;
  error?: string;
}

export function SkillsView({ onNavigate }: { onNavigate?: (v: string, appId?: string) => void }) {
  const [skills, setSkills] = useState<SkillDTO[]>([]);
  const [apps, setApps] = useState<AppDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<Record<string, VerifyState>>({});
  const [mcpSkill, setMcpSkill] = useState<SkillDTO | null>(null);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      setSkills(await fetchSkills());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load runtime skills");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void load();
      fetch("/api/apps")
        .then((r) => (r.ok ? r.json() : []))
        .then((list: AppDTO[]) => setApps(Array.isArray(list) ? list : []))
        .catch(() => setApps([]));
    });
  }, [load]);

  async function verify(skill: SkillDTO) {
    setVerifyState((prev) => ({ ...prev, [skill.skillId]: { loading: true } }));
    try {
      const report = await verifySkill(skill.skillId, { staticOnly: true });
      setVerifyState((prev) => ({ ...prev, [skill.skillId]: { loading: false, report } }));
      toast({
        title: report.ok ? "Skill verified" : "Verification found issues",
        description: report.ok
          ? `${skill.skillId} resolved all required roles.`
          : `${report.issues.length} issue(s) reported for ${skill.skillId}.`,
        variant: report.ok ? undefined : "destructive",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Verification failed";
      setVerifyState((prev) => ({ ...prev, [skill.skillId]: { loading: false, error: message } }));
      toast({ title: "Verification failed", description: message, variant: "destructive" });
    }
  }

  const appForSkill = (skill: SkillDTO): AppDTO | undefined =>
    apps.find((app) => app.packageName === skill.packageName);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Runtime Skills</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Compiled apk2skill runtime skills — download SKILL.md, verify selectors, and configure the apk2skill MCP server.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void load(true)}
          disabled={refreshing}
          className="border-zinc-800 bg-black/30 font-mono text-[11px]"
        >
          {refreshing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
          Refresh
        </Button>
      </header>

      {loading && (
        <div className="flex h-32 items-center justify-center gap-2 rounded-lg border border-dashed text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> loading compiled skills…
        </div>
      )}

      {!loading && error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-4 text-sm text-rose-300">
          <div className="flex items-center gap-2 font-medium">
            <TriangleAlert className="h-4 w-4" /> {error}
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} className="mt-3 border-rose-500/30 text-rose-200">
            Retry
          </Button>
        </div>
      )}

      {!loading && !error && skills.length === 0 && (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-card/40 p-8 text-center">
          <Sparkles className="mx-auto h-8 w-8 text-emerald-400/70" />
          <h2 className="mt-3 text-base font-semibold">No compiled runtime skills yet</h2>
          <p className="mx-auto mt-1 max-w-lg text-sm text-muted-foreground">
            Run the analysis pipeline with profile <span className="font-mono text-emerald-300">AI-Chat SKILL.md</span> or{" "}
            <span className="font-mono text-emerald-300">Both</span> to compile a runtime skill from an AI-chat APK.
          </p>
          {onNavigate && (
            <Button onClick={() => onNavigate("pipeline")} className="mt-4 bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
              Open Pipeline
            </Button>
          )}
        </div>
      )}

      {!loading && !error && skills.length > 0 && (
        <div className="grid gap-4 xl:grid-cols-2">
          {skills.map((skill) => {
            const app = appForSkill(skill);
            const vs = verifyState[skill.skillId];
            return (
              <article key={skill.skillId} className="rounded-xl border border-zinc-800/80 bg-card/50 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate text-base font-semibold">{skill.displayName}</h2>
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                        {skill.skillId}
                      </span>
                      {skill.verifiedDynamically ? (
                        <span className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
                          <ShieldCheck className="h-3 w-3" /> dynamic verified
                        </span>
                      ) : (
                        <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                          static only
                        </span>
                      )}
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                      {skill.packageName} · {skill.uiFramework}
                      {skill.generatedAt ? ` · generated ${timeAgo(skill.generatedAt)}` : ""}
                    </div>
                  </div>
                  <FileText className="h-5 w-5 shrink-0 text-emerald-400/80" />
                </div>

                {skill.capabilities.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {skill.capabilities.map((cap) => (
                      <span key={cap} className="rounded border border-zinc-800 bg-black/30 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                        {cap}
                      </span>
                    ))}
                  </div>
                )}

                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <a
                    href={skillMarkdownUrl(skill.skillId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
                  >
                    <Download className="h-3.5 w-3.5" /> SKILL.md
                  </a>
                  <a
                    href={skillJsonUrl(skill.skillId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-black/30 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-500"
                  >
                    <FileJson className="h-3.5 w-3.5" /> skill.json
                  </a>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void verify(skill)}
                    disabled={vs?.loading}
                    className="h-8 border-zinc-700 bg-black/30 text-xs"
                  >
                    {vs?.loading ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />}
                    Verify
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setMcpSkill(skill)}
                    className="h-8 border-zinc-700 bg-black/30 text-xs"
                  >
                    <Terminal className="mr-1.5 h-3.5 w-3.5" /> MCP setup
                  </Button>
                  {app && onNavigate && (
                    <button
                      onClick={() => onNavigate("apps", app.id)}
                      className="text-xs font-medium text-emerald-400 hover:underline"
                    >
                      open catalog →
                    </button>
                  )}
                </div>

                {vs?.error && (
                  <div className="mt-3 rounded border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-300">
                    {vs.error}
                  </div>
                )}
                {vs?.report && (
                  <div
                    className={cn(
                      "mt-3 rounded border px-3 py-2 text-xs",
                      vs.report.ok
                        ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-200"
                        : "border-rose-500/30 bg-rose-500/5 text-rose-200",
                    )}
                  >
                    <div className="flex items-center gap-1.5 font-medium">
                      {vs.report.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <TriangleAlert className="h-3.5 w-3.5" />}
                      {vs.report.ok ? "All required roles resolved" : "Verification issues"}
                    </div>
                    {Object.keys(vs.report.rolesResolved).length > 0 && (
                      <div className="mt-1 font-mono text-[10px] text-zinc-400">
                        resolved: {Object.entries(vs.report.rolesResolved).map(([role, sel]) => `${role}=${sel}`).join(" · ")}
                      </div>
                    )}
                    {vs.report.rolesMissing.length > 0 && (
                      <div className="mt-1 font-mono text-[10px] text-rose-300">
                        missing: {vs.report.rolesMissing.join(", ")}
                      </div>
                    )}
                    {vs.report.issues.length > 0 && (
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px]">
                        {vs.report.issues.map((issue, idx) => (
                          <li key={idx}>{issue}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      <SkillMcpDialog skill={mcpSkill} onOpenChange={(open) => { if (!open) setMcpSkill(null); }} />
    </div>
  );
}

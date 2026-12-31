"use client";

// ─── Shared apk2skill MCP setup dialog ──────────────────────────────────────
// Used by both the Pipeline view (per completed job) and the Runtime Skills
// view. Fetches the real MCP config + setup guide from the gateway's
// /api/skills/{id}/mcp endpoint and renders copyable JSON plus the tool list.

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CodeBlock } from "@/components/shadow/bits";
import type { SkillDTO, SkillMcpDTO } from "@/lib/types";
import { fetchSkillMcp } from "@/lib/skills/client";
import { toast } from "@/hooks/use-toast";
import { ClipboardCopy, Loader2, Terminal } from "lucide-react";

export function SkillMcpDialog({
  skill,
  onOpenChange,
  deviceSerial,
}: {
  skill: SkillDTO | null;
  onOpenChange: (open: boolean) => void;
  deviceSerial?: string;
}) {
  const [payload, setPayload] = useState<SkillMcpDTO | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const skillId = skill?.skillId ?? null;
  const serial = deviceSerial?.trim() || undefined;

  useEffect(() => {
    if (!skillId) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setLoading(true);
      setError(null);
      setPayload(null);
      fetchSkillMcp(skillId, serial)
        .then((next) => {
          if (!cancelled) setPayload(next);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : "Failed to build MCP setup");
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    });
    return () => {
      cancelled = true;
    };
  }, [skillId, serial]);

  async function copyConfig() {
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload.config, null, 2));
      toast({ title: "MCP config copied", description: "Paste it into your AI IDE's MCP settings." });
    } catch {
      toast({ title: "Clipboard unavailable", description: "Select the JSON block and copy it manually.", variant: "destructive" });
    }
  }

  return (
    <Dialog open={skill !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto border-zinc-800 bg-zinc-950">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-emerald-400" />
            MCP setup{skill ? ` — ${skill.displayName}` : ""}
          </DialogTitle>
          <DialogDescription>
            Add the apk2skill runtime MCP server to your AI IDE to drive the compiled skill on a real device.
          </DialogDescription>
        </DialogHeader>

        {loading && (
          <div className="flex h-24 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> building MCP setup…
          </div>
        )}
        {error && (
          <div className="rounded border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-sm text-rose-300">{error}</div>
        )}
        {payload && (
          <div className="space-y-4">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">MCP client config</span>
                <Button variant="outline" size="sm" onClick={() => void copyConfig()} className="h-7 border-zinc-700 bg-black/30 text-[11px]">
                  <ClipboardCopy className="mr-1.5 h-3 w-3" /> Copy JSON
                </Button>
              </div>
              <CodeBlock code={JSON.stringify(payload.config, null, 2)} label="mcp.json" maxHeight="16rem" />
            </div>
            <div>
              <div className="mb-1.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Setup guide</div>
              <CodeBlock code={payload.instructions} label="MCP_SETUP.md" maxHeight="24rem" />
            </div>
            <div>
              <div className="mb-1.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Runtime tools ({payload.tools.length})</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {payload.tools.map((tool) => (
                  <div key={tool.name} className="rounded border border-zinc-800 bg-black/30 p-2.5">
                    <div className="font-mono text-[11px] text-emerald-300">{tool.name}</div>
                    <div className="mt-0.5 text-[11px] text-zinc-400">{tool.description}</div>
                    {tool.inputs.length > 0 && (
                      <div className="mt-1 font-mono text-[10px] text-zinc-500">{tool.inputs.join(", ")}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

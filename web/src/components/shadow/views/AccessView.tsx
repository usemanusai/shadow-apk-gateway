"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CodeBlock, StatCard, timeAgo } from "@/components/shadow/bits";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  Activity,
  BadgeCheck,
  Bot,
  Boxes,
  Check,
  Copy,
  Eye,
  EyeOff,
  Gauge,
  KeyRound,
  KeySquare,
  Loader2,
  MessagesSquare,
  Plus,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
  Webhook,
} from "lucide-react";

interface KeyUsage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

interface ApiKeyDTO {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  callCount: number;
  active: boolean;
  usage?: KeyUsage;
}

const SCOPES = ["execute", "read", "review", "admin"] as const;
const SCOPE_HINTS: Record<string, string> = {
  execute: "run actions, replay HAR, pipeline submit, AI inference (/v1/*) — enforced server-side (403)",
  read: "GET catalog / spec / audit / diff reads + /v1/models — enforced for presented keys",
  review: "approve / reject actions (PATCH + bulk) — enforced server-side (403)",
  admin: "issue + revoke API keys — enforced server-side (403)",
};

// Client mirror of the server-side enforcement matrix (src/lib/scopes.ts)
const SCOPE_MATRIX_UI: { route: string; scope: string; note: string }[] = [
  { route: "GET /apps · /actions · /spec · /audit · /diff · /jobs", scope: "read", note: "catalog + telemetry" },
  { route: "GET /apps/{id}/catalog · /apps/{id}/har", scope: "read", note: "exports" },
  { route: "POST …/actions/{aid}/execute · /replay-diff", scope: "execute", note: "executor + replay" },
  { route: "POST /apps/{id}/sessions · POST /jobs", scope: "execute", note: "sessions + pipeline" },
  { route: "PATCH /actions/{aid} · POST /review", scope: "review", note: "review workflow" },
  { route: "POST /api/keys · DELETE /api/keys/{id}", scope: "admin", note: "key management" },
  { route: "POST /v1/chat/completions · /v1/messages · /v1/responses", scope: "execute", note: "BYOK AI inference" },
  { route: "GET /v1/models · /v1/models/{id} · POST /v1/messages/count_tokens", scope: "read", note: "model provider" },
];

/** The four BYOK provider surfaces, mirrored server-side by the /v1 routes. */
const AI_ENDPOINTS = [
  {
    id: "chat_completions",
    method: "POST",
    path: "/v1/chat/completions",
    title: "Chat Completions",
    icon: MessagesSquare,
    wire: "OpenAI wire format",
    auth: "Authorization: Bearer",
    scope: "execute",
    note: "Streaming SSE + non-streaming, native tool-calling, image_url vision parts.",
    snippet: `curl -X POST {BASE}/v1/chat/completions \\
  -H "Authorization: Bearer $SHADOW_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Hello gateway"}],
    "stream": true
  }'`,
  },
  {
    id: "messages",
    method: "POST",
    path: "/v1/messages",
    title: "Anthropic Messages",
    icon: Bot,
    wire: "Anthropic wire format",
    auth: "x-api-key (or Bearer)",
    scope: "execute",
    note: "message_start → content_block_delta → message_stop events; tool_use blocks; count_tokens endpoint included.",
    snippet: `curl -X POST {BASE}/v1/messages \\
  -H "x-api-key: $SHADOW_API_KEY" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "auto",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Hello gateway"}]
  }'`,
  },
  {
    id: "responses",
    method: "POST",
    path: "/v1/responses",
    title: "Responses API",
    icon: Sparkles,
    wire: "OpenAI Responses format",
    auth: "Authorization: Bearer",
    scope: "execute",
    note: "Typed SSE events (response.output_text.delta → response.completed), function_call items, instructions field.",
    snippet: `curl -X POST {BASE}/v1/responses \\
  -H "Authorization: Bearer $SHADOW_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "auto",
    "input": "Summarize the Shadow gateway in one sentence",
    "stream": false
  }'`,
  },
  {
    id: "models",
    method: "GET",
    path: "/v1/models",
    title: "Model Provider",
    icon: Boxes,
    wire: "OpenAI /v1/models format",
    auth: "Authorization: Bearer",
    scope: "read",
    note: "Lists the live OpenProxy model catalog + compiled runtime skills; single-model detail at /v1/models/{id}.",
    snippet: `curl {BASE}/v1/models \\
  -H "Authorization: Bearer $SHADOW_API_KEY"`,
  },
] as const;

/** Copy-to-clipboard with toast feedback. */
function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback(async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      toast({ title: "Copied to clipboard" });
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1600);
    } catch {
      toast({ title: "Clipboard blocked by the browser", variant: "destructive" });
    }
  }, []);
  return { copied, copy };
}

export function AccessView() {
  const [keys, setKeys] = useState<ApiKeyDTO[]>([]);
  const [envKeyRequired, setEnvKeyRequired] = useState(false);
  const [totalUsage, setTotalUsage] = useState<KeyUsage>({ requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyDTO | null>(null);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [baseUrl, setBaseUrl] = useState("");
  const { copied, copy } = useCopy();

  const loadKeys = useCallback(() => {
    fetch("/api/keys")
      .then((r) => r.json())
      .then((d) => {
        setKeys(d.keys ?? []);
        setEnvKeyRequired(Boolean(d.envKeyRequired));
        if (d.totalUsage) {
          setTotalUsage({
            requests: d.totalUsage.requests ?? 0,
            promptTokens: d.totalUsage.promptTokens ?? 0,
            completionTokens: d.totalUsage.completionTokens ?? 0,
            totalTokens: d.totalUsage.totalTokens ?? 0,
          });
        }
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadKeys();
    // Defer browser-only base URL hydration (react-hooks/set-state-in-effect).
    const t = setTimeout(() => setBaseUrl(window.location.origin), 0);
    return () => clearTimeout(t);
  }, [loadKeys]);

  const activeKeys = keys.filter((k) => k.active);
  const totalCalls = keys.reduce((acc, k) => acc + k.callCount, 0);
  const revokedCount = keys.length - activeKeys.length;

  function onCreated(key: ApiKeyDTO) {
    setKeys((prev) => [key, ...prev]);
  }

  async function revoke(key: ApiKeyDTO) {
    const res = await fetch(`/api/keys/${key.id}`, { method: "DELETE" });
    if (res.ok) {
      const d = await res.json();
      setKeys((prev) => prev.map((k) => (k.id === key.id ? d.key : k)));
      toast({ title: "API key revoked", description: `${key.prefix}… can no longer authenticate gateway requests.` });
    } else {
      toast({ title: "Revoke failed", variant: "destructive" });
    }
    setRevokeTarget(null);
  }

  function formatTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">Access &amp; Keys</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Gateway authentication credentials, <span className="text-zinc-300">server-side scope enforcement</span> and the BYOK AI gateway — keys
            work across OpenAI, Anthropic and Responses wire formats.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} className="bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
          <Plus className="mr-1.5 h-4 w-4" /> Issue new key
        </Button>
      </header>

      {/* stat cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <StatCard label="active keys" value={loading ? "…" : activeKeys.length} sub="recognized by the gateway" icon={KeyRound} accent="emerald" />
        <StatCard label="authenticated calls" value={loading ? "…" : totalCalls} sub="lifetime, all keys" icon={Activity} accent="cyan" />
        <StatCard label="ai requests" value={loading ? "…" : totalUsage.requests} sub="/v1/* inference + listings" icon={Sparkles} accent="violet" />
        <StatCard
          label="tokens served"
          value={loading ? "…" : formatTokens(totalUsage.totalTokens)}
          sub={`${formatTokens(totalUsage.promptTokens)} in · ${formatTokens(totalUsage.completionTokens)} out`}
          icon={Bot}
          accent="amber"
        />
        <StatCard label="revoked" value={loading ? "…" : revokedCount} sub="immediately denied" icon={ShieldOff} accent="red" />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_330px]">
        {/* keys table */}
        <div className="min-w-0 overflow-hidden rounded-lg border bg-card/60">
          <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/60 px-4 py-2.5">
            <h2 className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-400">
              <KeySquare className="h-3.5 w-3.5 text-emerald-400" /> gateway api keys
            </h2>
            <span className="font-mono text-[10px] text-zinc-500">
              {envKeyRequired ? "GATEWAY_API_KEY enforced" : "open mode — keys tracked on use"}
            </span>
          </div>
          {loading ? (
            <div className="flex h-40 items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-emerald-400" />
            </div>
          ) : keys.length === 0 ? (
            <div className="flex h-40 flex-col items-center justify-center gap-2 text-center">
              <KeyRound className="h-6 w-6 text-zinc-600" />
              <p className="text-sm text-muted-foreground">No API keys issued yet.</p>
              <p className="max-w-xs text-xs text-zinc-600">
                Issue a key to let external clients call <code className="font-mono text-emerald-500/80">/v1/chat/completions</code>,{" "}
                <code className="font-mono text-emerald-500/80">/v1/messages</code>, <code className="font-mono text-emerald-500/80">/v1/responses</code> and{" "}
                <code className="font-mono text-emerald-500/80">/execute</code> with an <code className="font-mono text-emerald-500/80">X-Api-Key</code> or{" "}
                <code className="font-mono text-emerald-500/80">Bearer</code> header.
              </p>
            </div>
          ) : (
            <div className="shadow-scroll overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-800 font-mono text-[10px] uppercase tracking-widest text-zinc-500">
                    <th className="px-4 py-2.5 font-medium">Name</th>
                    <th className="px-3 py-2.5 font-medium">Key</th>
                    <th className="hidden px-3 py-2.5 font-medium md:table-cell">Scopes</th>
                    <th className="hidden px-3 py-2.5 font-medium lg:table-cell">Last used</th>
                    <th className="hidden px-3 py-2.5 font-medium lg:table-cell">Calls</th>
                    <th className="hidden px-3 py-2.5 font-medium xl:table-cell">AI tokens</th>
                    <th className="px-3 py-2.5 font-medium">Status</th>
                    <th className="px-3 py-2.5" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.id} className={cn("border-b border-zinc-800/50 transition-colors last:border-0 hover:bg-emerald-500/4", !k.active && "opacity-55")}>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-zinc-100">{k.name}</div>
                        <div className="font-mono text-[10px] text-zinc-500">created {timeAgo(k.createdAt)}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <button
                          onClick={() => {
                            setRevealed((prev) => ({ ...prev, [k.id]: !prev[k.id] }));
                          }}
                          className="group inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-black/40 px-2 py-1 font-mono text-[11px] text-zinc-300 transition-colors hover:border-emerald-500/40 hover:text-emerald-300"
                          title={k.active ? "Toggle prefix reveal" : "Key revoked"}
                          disabled={!k.active}
                        >
                          {revealed[k.id] ? <EyeOff className="h-3 w-3 text-zinc-500" /> : <Eye className="h-3 w-3 text-zinc-500" />}
                          {k.prefix}
                          <span className="text-zinc-600">…</span>
                        </button>
                      </td>
                      <td className="hidden px-3 py-2.5 md:table-cell">
                        <div className="flex flex-wrap gap-1">
                          {k.scopes.map((s) => (
                            <span key={s} className="rounded border border-violet-500/35 bg-violet-500/8 px-1.5 py-0.5 font-mono text-[10px] text-violet-300">
                              {s}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="hidden px-3 py-2.5 font-mono text-[11px] text-zinc-400 lg:table-cell">{timeAgo(k.lastUsedAt)}</td>
                      <td className="hidden px-3 py-2.5 font-mono text-[11px] tabular-nums text-zinc-300 lg:table-cell">{k.callCount}</td>
                      <td className="hidden px-3 py-2.5 font-mono text-[11px] tabular-nums text-zinc-300 xl:table-cell" title={`${(k.usage?.promptTokens ?? 0).toLocaleString()} prompt in · ${(k.usage?.completionTokens ?? 0).toLocaleString()} completion out`}>
                        {k.usage && k.usage.requests > 0 ? (
                          <span>
                            <span className="text-zinc-200">{formatTokens(k.usage.totalTokens)}</span>
                            <span className="text-zinc-600"> · {k.usage.requests} req</span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        {k.active ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
                            <BadgeCheck className="h-3 w-3" /> active
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-red-400">
                            <ShieldOff className="h-3 w-3" /> revoked
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {k.active && (
                          <button
                            onClick={() => setRevokeTarget(k)}
                            className="rounded p-1.5 text-zinc-500 transition-colors hover:bg-red-500/10 hover:text-red-400"
                            title="Revoke key"
                            aria-label={`Revoke key ${k.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* side info */}
        <div className="min-w-0 space-y-3">
          <div className="rounded-lg border bg-card/60 p-4">
            <h3 className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" /> auth modes
            </h3>
            <div className="space-y-2 text-[11px] leading-relaxed text-muted-foreground">
              <div className="flex items-start gap-2">
                <span className={cn("mt-0.5 h-2 w-2 shrink-0 rounded-full", envKeyRequired ? "bg-emerald-400" : "bg-zinc-600")} />
                <span>
                  <code className="font-mono text-zinc-300">GATEWAY_API_KEY</code> — {envKeyRequired ? "enforced: all execute calls need a key" : "not set: gateway runs open, issued keys still tracked"}.
                </span>
              </div>
              <div className="flex items-start gap-2">
                <span className="mt-0.5 h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                <span>
                  Issued keys — hashed with SHA-256 at rest; the raw secret is shown <span className="text-zinc-300">once</span> at creation.
                </span>
              </div>
              <div className="flex items-start gap-2">
                <span className="mt-0.5 h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                <span>
                  On <code className="font-mono text-zinc-300">/v1/*</code> — <code className="font-mono text-zinc-300">Authorization: Bearer</code> (OpenAI) and{" "}
                  <code className="font-mono text-zinc-300">X-Api-Key</code> (Anthropic) are both accepted; inference needs the{" "}
                  <span className="text-violet-300">execute</span> scope.
                </span>
              </div>
            </div>
          </div>

          <div className="rounded-lg border bg-card/60 p-4">
            <h3 className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" /> scope enforcement matrix
            </h3>
            <div className="shadow-scroll max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {SCOPE_MATRIX_UI.map((row) => (
                <div key={row.route} className="flex items-start gap-2 rounded border border-zinc-800/70 bg-black/25 px-2 py-1.5">
                  <span className="mt-0.5 w-14 shrink-0">
                    <span className="rounded border border-violet-500/35 bg-violet-500/8 px-1 py-0.5 font-mono text-[9px] font-bold uppercase text-violet-300">{row.scope}</span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-[10px] text-zinc-300" title={row.route}>{row.route}</span>
                    <span className="block text-[10px] text-zinc-600">{row.note} · 403 scope_denied without it</span>
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[10px] leading-relaxed text-zinc-500">
              Anonymous console traffic stays open in open mode; a <span className="text-zinc-300">presented</span> key is always scope-checked — a narrow key never widens access, and every denial lands in the audit trail.
            </p>
          </div>

          <div className="rounded-lg border bg-card/60 p-4">
            <h3 className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              <Webhook className="h-3.5 w-3.5 text-emerald-400" /> authenticated request
            </h3>
            <CodeBlock
              maxHeight="11rem"
              code={`curl -X POST localhost:18473/apps/{app_id}/actions/{action_id}/execute \\
  -H "X-Api-Key: sk_live_…" \\
  -H "Content-Type: application/json" \\
  -d '{"params": {"user_id": 42}}'`}
            />
          </div>

          <div className="rounded-lg border bg-card/60 p-4 text-[11px] leading-relaxed text-muted-foreground">
            <h3 className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-400">
              <Gauge className="h-3.5 w-3.5 text-amber-400" /> rate-limit policy
            </h3>
            Console token bucket: capacity <span className="font-mono text-zinc-300">20</span>, refill{" "}
            <span className="font-mono text-zinc-300">2 req/s</span> per client IP. BYOK AI gateway:{" "}
            <span className="font-mono text-zinc-300">60 req/min per key</span> (sliding window, <code className="break-all font-mono">GATEWAY_AI_RATE_LIMIT_PER_MIN</code> overrides). Bursts return{" "}
            <span className="font-mono text-amber-300">429</span> with <code className="font-mono">Retry-After</code>, and every hit lands in the usage ledger.
          </div>
        </div>
      </div>

      {/* ─── BYOK AI gateway ─────────────────────────────────────────── */}
      <section className="rounded-lg border bg-card/60" aria-labelledby="byok-heading">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/60 px-4 py-3">
          <div>
            <h2 id="byok-heading" className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-zinc-300">
              <Sparkles className="h-3.5 w-3.5 text-violet-400" /> byok ai gateway — one key, four provider surfaces
            </h2>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              Model responses flow straight out of the gateway through these endpoints. Point any BYOK-capable tool (Cline, Zcode, open-webui,
              LangChain, Anthropic/OpenAI SDKs …) at the base URL with an issued key — streaming, tool-calling and vision included.
            </p>
          </div>
          {baseUrl && (
            <button
              onClick={() => copy(`${baseUrl}/v1`, "base-url")}
              className="inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-zinc-300 transition-colors hover:border-violet-500/40 hover:text-violet-300"
              title="Copy the /v1 base URL"
            >
              {copied === "base-url" ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3 text-zinc-500" />}
              {baseUrl}/v1
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 p-4 lg:grid-cols-2">
          {AI_ENDPOINTS.map((ep) => (
            <article key={ep.id} className="flex flex-col rounded-lg border border-zinc-800/80 bg-black/30 p-4 transition-colors hover:border-violet-500/30">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 items-center justify-center rounded border border-violet-500/30 bg-violet-500/10">
                    <ep.icon className="h-4 w-4 text-violet-300" />
                  </span>
                  <div>
                    <h3 className="text-sm font-semibold text-zinc-100">{ep.title}</h3>
                    <p className="font-mono text-[10px] text-zinc-500">{ep.wire}</p>
                  </div>
                </div>
                <span
                  className={cn(
                    "rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase",
                    ep.scope === "read" ? "border-cyan-500/40 bg-cyan-500/10 text-cyan-300" : "border-violet-500/40 bg-violet-500/10 text-violet-300",
                  )}
                  title={`Requires the '${ep.scope}' scope`}
                >
                  {ep.method} · {ep.scope}
                </span>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <code className="rounded border border-emerald-500/25 bg-emerald-500/8 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">{ep.path}</code>
                <code className="rounded border border-zinc-800 bg-black/40 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">{ep.auth}</code>
              </div>

              <p className="mt-2 flex-1 text-[11px] leading-relaxed text-muted-foreground">{ep.note}</p>

              <div className="mt-3">
                <CodeBlock maxHeight="10rem" code={ep.snippet.replace("{BASE}", baseUrl || "https://your-shadow-host")} />
              </div>
              <div className="mt-2 flex justify-end">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 border-zinc-800 bg-black/40 px-2 text-[11px] text-zinc-300 hover:border-violet-500/40 hover:bg-white/5 hover:text-violet-300"
                  onClick={() => copy(ep.snippet.replace("{BASE}", baseUrl || "https://your-shadow-host"), ep.id)}
                >
                  {copied === ep.id ? <Check className="mr-1 h-3 w-3 text-emerald-400" /> : <Copy className="mr-1 h-3 w-3" />}
                  Copy example
                </Button>
              </div>
            </article>
          ))}
        </div>

        {/* client configuration presets */}
        <div className="grid grid-cols-1 gap-3 border-t border-zinc-800 p-4 lg:grid-cols-3">
          <div className="min-w-0 rounded-lg border border-zinc-800/80 bg-black/30 p-3.5">
            <h3 className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-widest text-zinc-400">
              <Sparkles className="h-3 w-3 text-violet-400" /> cline / openai-compatible tools
            </h3>
            <p className="mt-1.5 text-[11px] leading-relaxed [overflow-wrap:anywhere] text-muted-foreground">
              Provider: <span className="text-zinc-300">OpenAI Compatible</span> · Base URL: <code className="font-mono text-emerald-300">{baseUrl || "…"}/v1</code> · Model:{" "}
              <code className="font-mono text-emerald-300">auto</code>
            </p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2 h-7 border-zinc-800 bg-black/40 px-2 text-[11px] text-zinc-300 hover:border-violet-500/40 hover:text-violet-300"
              onClick={() =>
                copy(
                  `Provider: OpenAI Compatible\nBase URL: ${baseUrl || "https://your-shadow-host"}/v1\nAPI Key: <your issued sk_live_… key>\nModel ID: auto`,
                  "cfg-openai",
                )
              }
            >
              {copied === "cfg-openai" ? <Check className="mr-1 h-3 w-3 text-emerald-400" /> : <Copy className="mr-1 h-3 w-3" />} Copy config
            </Button>
          </div>
          <div className="min-w-0 rounded-lg border border-zinc-800/80 bg-black/30 p-3.5">
            <h3 className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-widest text-zinc-400">
              <Bot className="h-3 w-3 text-violet-400" /> anthropic-sdk clients
            </h3>
            <p className="mt-1.5 text-[11px] leading-relaxed [overflow-wrap:anywhere] text-muted-foreground">
              Set <code className="font-mono text-zinc-300">ANTHROPIC_BASE_URL={baseUrl || "…"}</code> and{" "}
              <code className="font-mono text-zinc-300">ANTHROPIC_API_KEY=&lt;issued key&gt;</code> — the Messages + count_tokens surfaces are
              wire-compatible.
            </p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2 h-7 border-zinc-800 bg-black/40 px-2 text-[11px] text-zinc-300 hover:border-violet-500/40 hover:text-violet-300"
              onClick={() =>
                copy(`export ANTHROPIC_BASE_URL="${baseUrl || "https://your-shadow-host"}"\nexport ANTHROPIC_API_KEY="<your issued sk_live_… key>"\nexport ANTHROPIC_MODEL="auto"`, "cfg-anthropic")
              }
            >
              {copied === "cfg-anthropic" ? <Check className="mr-1 h-3 w-3 text-emerald-400" /> : <Copy className="mr-1 h-3 w-3" />} Copy env
            </Button>
          </div>
          <div className="min-w-0 rounded-lg border border-zinc-800/80 bg-black/30 p-3.5">
            <h3 className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-widest text-zinc-400">
              <Boxes className="h-3 w-3 text-violet-400" /> openai python / node sdk
            </h3>
            <p className="mt-1.5 text-[11px] leading-relaxed [overflow-wrap:anywhere] text-muted-foreground">
              <code className="font-mono text-zinc-300">OpenAI(base_url=&quot;{baseUrl || "…"}/v1&quot;, api_key=&quot;sk_live_…&quot;)</code> — chat
              completions, responses and model listing all resolve against the gateway catalog.
            </p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2 h-7 border-zinc-800 bg-black/40 px-2 text-[11px] text-zinc-300 hover:border-violet-500/40 hover:text-violet-300"
              onClick={() =>
                copy(`from openai import OpenAI\nclient = OpenAI(\n    base_url="${baseUrl || "https://your-shadow-host"}/v1",\n    api_key="<your issued sk_live_… key>",\n)\nr = client.chat.completions.create(\n    model="auto",\n    messages=[{"role": "user", "content": "Hello"}],\n)`, "cfg-sdk")
              }
            >
              {copied === "cfg-sdk" ? <Check className="mr-1 h-3 w-3 text-emerald-400" /> : <Copy className="mr-1 h-3 w-3" />} Copy snippet
            </Button>
          </div>
        </div>
      </section>

      {/* create dialog */}
      <CreateKeyDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={onCreated} />

      {/* revoke confirm */}
      <AlertDialog open={!!revokeTarget} onOpenChange={(o) => !o && setRevokeTarget(null)}>
        <AlertDialogContent className="border-zinc-800 bg-zinc-950">
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke API key?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-mono text-zinc-300">{revokeTarget?.name}</span> ({revokeTarget?.prefix}…) will be denied immediately — including any
              BYOK client using it on <span className="font-mono text-zinc-300">/v1/*</span>. Existing usage history is kept. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-zinc-700 bg-transparent text-zinc-300 hover:bg-white/5 hover:text-zinc-100">Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => revokeTarget && revoke(revokeTarget)} className="bg-red-500 font-semibold text-white hover:bg-red-400">
              Revoke key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ─── Create key dialog with one-time secret reveal ──────────────────
function CreateKeyDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (k: ApiKeyDTO) => void }) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["execute", "read"]);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  function toggleScope(s: string) {
    setScopes((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  }

  async function create() {
    setBusy(true);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, scopes }),
      });
      if (res.ok) {
        const d = await res.json();
        onCreated(d.key);
        setSecret(d.secret);
        setName("");
        setScopes(["execute", "read"]);
      } else {
        toast({ title: "Key creation failed", variant: "destructive" });
      }
    } finally {
      setBusy(false);
    }
  }

  function close() {
    onOpenChange(false);
    setTimeout(() => setSecret(null), 200);
  }

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
      <DialogContent className="border-zinc-800 bg-zinc-950 sm:max-w-md">
        {secret ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <BadgeCheck className="h-4 w-4 text-emerald-400" /> Key issued
              </DialogTitle>
              <DialogDescription>
                Copy the secret now — it is stored only as a SHA-256 hash and <span className="font-semibold text-amber-400">cannot be shown again</span>.
              </DialogDescription>
            </DialogHeader>
            <div className="rounded-md border border-amber-500/30 bg-amber-500/8 p-3">
              <code className="block break-all font-mono text-xs text-amber-200">{secret}</code>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              This single key authenticates all four BYOK surfaces — <code className="font-mono text-emerald-300">/v1/chat/completions</code>,{" "}
              <code className="font-mono text-emerald-300">/v1/messages</code>, <code className="font-mono text-emerald-300">/v1/responses</code> and{" "}
              <code className="font-mono text-emerald-300">/v1/models</code> — plus every scope it carries on the console API.
            </p>
            <DialogFooter>
              <Button
                onClick={() => {
                  navigator.clipboard.writeText(secret);
                  toast({ title: "Secret copied", description: "Store it in your secret manager." });
                }}
                className="bg-emerald-500 font-semibold text-black hover:bg-emerald-400"
              >
                <Copy className="mr-1.5 h-4 w-4" /> Copy secret
              </Button>
              <Button variant="outline" onClick={close} className="border-zinc-700 bg-transparent hover:bg-white/5">
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Issue new API key</DialogTitle>
              <DialogDescription>
                Keys authenticate gateway clients via X-Api-Key / Bearer headers and are usage-tracked per call — including the BYOK AI surfaces.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-1">
              <div className="space-y-1.5">
                <Label htmlFor="key-name" className="font-mono text-[11px] uppercase tracking-widest text-zinc-400">
                  key name
                </Label>
                <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="cline, zcode, ci-pipeline…" className="border-zinc-800 bg-black/40 font-mono text-xs" autoFocus />
              </div>
              <div className="space-y-2">
                <Label className="font-mono text-[11px] uppercase tracking-widest text-zinc-400">scopes</Label>
                {SCOPES.map((s) => (
                  <label key={s} className="flex cursor-pointer items-start gap-2.5 rounded-md border border-zinc-800/80 bg-black/30 p-2.5 transition-colors hover:border-emerald-500/30">
                    <Checkbox checked={scopes.includes(s)} onCheckedChange={() => toggleScope(s)} className="mt-0.5 border-zinc-600 data-[state=checked]:border-emerald-500 data-[state=checked]:bg-emerald-500" />
                    <span>
                      <span className="block font-mono text-xs font-semibold text-zinc-200">{s}</span>
                      <span className="block text-[11px] text-muted-foreground">{SCOPE_HINTS[s]}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={close} className="border-zinc-700 bg-transparent hover:bg-white/5">
                Cancel
              </Button>
              <Button onClick={create} disabled={busy || scopes.length === 0} className="bg-emerald-500 font-semibold text-black hover:bg-emerald-400">
                {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <KeyRound className="mr-1.5 h-4 w-4" />}
                Issue key
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

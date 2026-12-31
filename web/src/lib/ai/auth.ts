// ─── BYOK AI gateway: authentication, rate limiting, usage metering ────────
// Every /v1/* request is authenticated with an issued gateway key
// (sk_live_…) presented via `Authorization: Bearer <key>` (OpenAI style) or
// `X-Api-Key: <key>` (Anthropic style). Keys live in the Python gateway's
// console store; this module verifies them through /api/keys/verify and
// meters usage through /api/keys/usage. GATEWAY_API_KEY is honored for
// operator parity. Keys must be active and, for inference endpoints, carry
// the `execute` scope (same execution plane as the action executor).

import { gatewayFetch } from "@/lib/gateway";
import type { Scope } from "@/lib/scopes";

export interface V1KeyContext {
  /** Store id of the matched ApiKey row. */
  id: string;
  name: string;
  scopes: Scope[];
  /** True when the operator env key matched (not backed by a store row). */
  isEnvKey: boolean;
}

export type V1AuthOutcome =
  | { ok: true; sourceIp: string; key: V1KeyContext; presentedVia: "bearer" | "x-api-key" }
  | { ok: false; status: number; code: string; message: string; sourceIp: string };

/** Extract the presented credential from the supported header styles. */
export function extractPresentedKey(req: Request): { key: string | null; via: "bearer" | "x-api-key" | "none" } {
  const authz = req.headers.get("authorization");
  if (authz) {
    const m = authz.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim()) return { key: m[1].trim(), via: "bearer" };
  }
  const xKey = req.headers.get("x-api-key");
  if (xKey && xKey.trim()) return { key: xKey.trim(), via: "x-api-key" };
  return { key: null, via: "none" };
}

function sourceIpOf(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}

interface VerifyResponse {
  ok?: boolean;
  error?: string;
  scopes?: string[];
  envMatched?: boolean;
  key?: { id?: string; name?: string; scopes?: string[]; isEnvKey?: boolean };
}

/**
 * Authenticate a /v1/* request against the gateway's key store. Returns
 * `{ok:true, key…}` on success or `{ok:false, status, code, message}` carrying
 * a provider-neutral failure the route reformats into its own wire envelope.
 */
export async function authenticateV1(req: Request): Promise<V1AuthOutcome> {
  const { key: presented, via } = extractPresentedKey(req);
  const sourceIp = sourceIpOf(req);

  if (!presented) {
    return {
      ok: false,
      status: 401,
      code: "missing_api_key",
      message: "No API key presented. Send your issued gateway key via 'Authorization: Bearer sk_live_…' or 'X-Api-Key: sk_live_…'.",
      sourceIp,
    };
  }

  let verified: VerifyResponse;
  try {
    const res = await gatewayFetch("/api/keys/verify", {
      method: "POST",
      body: JSON.stringify({ key: presented }),
      timeoutMs: 8_000,
    });
    verified = (await res.json()) as VerifyResponse;
  } catch {
    return {
      ok: false,
      status: 503,
      code: "auth_unavailable",
      message: "The gateway key store is unreachable — try again shortly.",
      sourceIp,
    };
  }

  if (!verified.ok) {
    return {
      ok: false,
      status: 401,
      code: "invalid_api_key",
      message: "Incorrect API key provided. Issue a key in the Access & Keys view.",
      sourceIp,
    };
  }

  const scopes = (verified.key?.scopes ?? verified.scopes ?? []) as Scope[];
  return {
    ok: true,
    sourceIp,
    key: {
      id: verified.key?.id ?? "env",
      name: verified.key?.name ?? "GATEWAY_API_KEY",
      scopes,
      isEnvKey: Boolean(verified.envMatched ?? verified.key?.isEnvKey),
    },
    presentedVia: via === "none" ? "bearer" : via,
  };
}

// ─── Rate limiting (in-process sliding window per key) ───────────────────────

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 60; // requests / minute / key — overridable via env

interface WindowState {
  hits: number[];
}
const rateWindows = new Map<string, WindowState>();

/** Prune + count hits for `keyId` in the current sliding window. */
export function checkRateLimit(keyId: string): { allowed: boolean; limit: number; remaining: number; retryAfterSec: number } {
  const limit = Number.parseInt(process.env.GATEWAY_AI_RATE_LIMIT_PER_MIN ?? "", 10) || DEFAULT_LIMIT;
  const now = Date.now();
  const state = rateWindows.get(keyId) ?? { hits: [] };
  state.hits = state.hits.filter((t) => now - t < WINDOW_MS);

  if (state.hits.length >= limit) {
    const oldest = state.hits[0];
    rateWindows.set(keyId, state);
    return { allowed: false, limit, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000)) };
  }
  state.hits.push(now);
  rateWindows.set(keyId, state);
  if (rateWindows.size > 500) {
    for (const [k, v] of rateWindows) {
      if (v.hits.every((t) => now - t >= WINDOW_MS)) rateWindows.delete(k);
    }
  }
  return { allowed: true, limit, remaining: limit - state.hits.length, retryAfterSec: 0 };
}

// ─── Usage metering ───────────────────────────────────────────────────────────

export interface UsageRecord {
  endpoint: string;
  model?: string;
  statusCode: number;
  streamed?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  durationMs: number;
  sourceIp: string;
  error?: string | null;
}

/**
 * Persist one usage row and bump the key's callCount in the gateway store.
 * Failures are logged but never propagate — metering must not break the
 * client response path.
 */
export async function meterUsage(key: V1KeyContext, rec: UsageRecord): Promise<void> {
  try {
    if (!key.isEnvKey) {
      await gatewayFetch("/api/keys/usage", {
        method: "POST",
        body: JSON.stringify({
          keyId: key.id,
          usage: {
            endpoint: rec.endpoint,
            model: rec.model ?? "",
            status_code: rec.statusCode,
            streamed: rec.streamed ?? false,
            prompt_tokens: rec.promptTokens ?? 0,
            completion_tokens: rec.completionTokens ?? 0,
            total_tokens: rec.totalTokens ?? 0,
            duration_ms: rec.durationMs,
            source_ip: rec.sourceIp,
            error: rec.error ?? null,
          },
        }),
        timeoutMs: 5_000,
      });
    }
  } catch (err) {
    console.error(`[v1:meter] failed to record usage for key=${key.name}:`, err instanceof Error ? err.message : err);
  }
}

/** Scope guard for the AI surface — inference requires `execute`, reads require `read`. */
export function hasScope(key: V1KeyContext, scope: Scope): boolean {
  return key.scopes.includes(scope);
}

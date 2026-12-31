// ─── Scope enforcement middleware (mirrors gateway console keys) ────────────
// Keys carry scopes: read / review / execute / admin. The Python gateway owns
// the key store and the console API enforces scopes on every write; this
// module keeps the same contract for Next.js-owned routes (device, agent).
//   • GATEWAY_API_KEY env set → all matched requests MUST present a valid key
//     (env key grants every scope; issued keys are scope-checked per route class)
//   • open mode (no env key) → anonymous console traffic allowed; a presented
//     key is still authenticated + usage-tracked, and ITS scopes are enforced.

import { NextResponse } from "next/server";
import { auditGateway, gatewayFetch } from "@/lib/gateway";

export type Scope = "read" | "review" | "execute" | "admin";

export const SCOPE_LABELS: Record<Scope, string> = {
  read: "read",
  review: "review",
  execute: "execute",
  admin: "admin",
};

/** Route classes → required scope (displayed in the Access view matrix). */
export const SCOPE_MATRIX: { route: string; scope: Scope; note: string }[] = [
  { route: "GET  /apps · /actions · /spec · /audit · /diff · /jobs", scope: "read", note: "catalog + telemetry reads" },
  { route: "GET  /apps/{id}/catalog · /apps/{id}/har", scope: "read", note: "exports (review-cli parity)" },
  { route: "POST /apps/{id}/actions/{aid}/execute", scope: "execute", note: "gateway executor" },
  { route: "POST /apps/{id}/actions/{aid}/replay-diff", scope: "execute", note: "HAR replay engine" },
  { route: "POST /apps/{id}/sessions/start · PATCH session", scope: "execute", note: "credential bootstrap" },
  { route: "PATCH /actions/{aid} · POST /review (bulk)", scope: "review", note: "approve / reject workflow" },
  { route: "POST/PATCH/DELETE /scenarios (mock lab)", scope: "review", note: "mock response overrides" },
  { route: "POST /jobs (pipeline submit)", scope: "execute", note: "APK analysis submission" },
  { route: "POST /api/keys · DELETE /api/keys/{id}", scope: "admin", note: "credential management" },
];

export interface AuthContext {
  presented: boolean;
  /** matched issued key (null if none presented / no match) */
  key: { id: string; name: string; scopes: Scope[] } | null;
  /** presented secret equals GATEWAY_API_KEY (grants all scopes) */
  envMatched: boolean;
  sourceIp: string;
}

interface VerifyResponse {
  ok?: boolean;
  error?: string;
  scopes?: string[];
  envMatched?: boolean;
  key?: { id?: string; name?: string; scopes?: string[]; isEnvKey?: boolean };
}

/** Authenticate a request via X-Api-Key against the gateway key store. */
export async function authenticate(req: Request): Promise<AuthContext> {
  const presentedKey = req.headers.get("x-api-key");
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "127.0.0.1";
  if (!presentedKey) return { presented: false, key: null, envMatched: false, sourceIp: ip };

  try {
    const res = await gatewayFetch("/api/keys/verify", {
      method: "POST",
      body: JSON.stringify({ key: presentedKey }),
      timeoutMs: 8_000,
    });
    const verified = (await res.json()) as VerifyResponse;
    if (!verified.ok) return { presented: true, key: null, envMatched: false, sourceIp: ip };
    if (verified.envMatched || verified.key?.isEnvKey) {
      return { presented: true, key: null, envMatched: true, sourceIp: ip };
    }
    return {
      presented: true,
      key: {
        id: verified.key?.id ?? "",
        name: verified.key?.name ?? "",
        scopes: (verified.key?.scopes ?? verified.scopes ?? []) as Scope[],
      },
      envMatched: false,
      sourceIp: ip,
    };
  } catch {
    return { presented: true, key: null, envMatched: false, sourceIp: ip };
  }
}

export function scopeDenied(detail: { scope: Scope; auth: AuthContext; path: string; appId?: string | null; actionName?: string | null; method?: string }) {
  return NextResponse.json(
    {
      error: "scope_denied",
      detail: `Presented API key is missing the '${detail.scope}' scope for this route.`,
      requiredScope: detail.scope,
      keyScopes: detail.auth.key?.scopes ?? [],
    },
    { status: 403, headers: { "x-shadow-scope": detail.scope } },
  );
}

/** Audit a scope denial (event: auth, 403). */
export async function auditScopeDenied(detail: { scope: Scope; auth: AuthContext; path: string; appId?: string | null; actionName?: string | null; method?: string }) {
  auditGateway({
    event: "auth",
    appId: detail.appId ?? null,
    actionName: detail.actionName ?? `key:${detail.auth.key?.name ?? "unknown"}`,
    method: detail.method ?? "GET",
    path: detail.path,
    statusCode: 403,
    durationMs: 0,
    sourceIp: detail.auth.sourceIp,
    paramsMasked: { requiredScope: detail.scope, denied: true },
  });
}

/** Combined guard: returns a 403 NextResponse when the presented key lacks `scope`, else null. */
export async function enforceScope(req: Request, scope: Scope, routePath: string, extra?: { appId?: string | null; actionName?: string | null; method?: string }): Promise<{ auth: AuthContext; denied: NextResponse | null }> {
  const auth = await authenticate(req);
  const envRequired = Boolean(process.env.GATEWAY_API_KEY);

  if (auth.presented && !auth.envMatched && auth.key && !auth.key.scopes.includes(scope)) {
    const denied = scopeDenied({ scope, auth, path: routePath, ...extra });
    await auditScopeDenied({ scope, auth, path: routePath, ...extra });
    return { auth, denied };
  }

  if (envRequired && auth.presented && !auth.envMatched && !auth.key) {
    const denied = NextResponse.json({ error: "unauthorized", detail: "Invalid API key" }, { status: 401 });
    auditGateway({
      event: "auth",
      actionName: "unknown-key",
      method: extra?.method ?? "GET",
      path: routePath,
      statusCode: 401,
      durationMs: 0,
      sourceIp: auth.sourceIp,
      paramsMasked: { requiredScope: scope, invalidKey: true },
    });
    return { auth, denied };
  }

  return { auth, denied: null };
}

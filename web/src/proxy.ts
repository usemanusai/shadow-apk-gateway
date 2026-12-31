import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { authGuardDisabled, authRequired } from "@/lib/auth-mode";

const AUTH_PAGES = ["/login"];
const SESSION_COOKIE = "shadow_session";
const SESSION_CACHE_TTL_MS = 5_000;
const SESSION_CACHE_MAX = 1_000;

type CacheEntry = { valid: boolean; expires: number };
const sessionCache = new Map<string, CacheEntry>();

function gatewayBase(): string {
  return (process.env.GATEWAY_URL ?? "http://127.0.0.1:18473").replace(/\/+$/, "");
}

function cacheSession(token: string, entry: CacheEntry): void {
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const now = Date.now();
    for (const [key, value] of sessionCache) {
      if (value.expires <= now) sessionCache.delete(key);
    }
    while (sessionCache.size >= SESSION_CACHE_MAX) {
      const oldest = sessionCache.keys().next().value;
      if (oldest === undefined) break;
      sessionCache.delete(oldest);
    }
  }
  sessionCache.set(token, entry);
}

async function sessionIsValid(token: string): Promise<boolean> {
  const now = Date.now();
  const cached = sessionCache.get(token);
  if (cached && cached.expires > now) return cached.valid;
  try {
    const response = await fetch(`${gatewayBase()}/api/auth/session`, {
      headers: {
        cookie: `${SESSION_COOKIE}=${token}`,
        authorization: `Bearer ${token}`,
      },
      cache: "no-store",
    });
    if (!response.ok) {
      cacheSession(token, { valid: false, expires: now + SESSION_CACHE_TTL_MS });
      return false;
    }
    const payload = (await response.json()) as { authenticated?: boolean };
    const valid = payload.authenticated === true;
    cacheSession(token, { valid, expires: now + SESSION_CACHE_TTL_MS });
    return valid;
  } catch {
    return false;
  }
}

async function apiKeyIsValid(key: string): Promise<boolean> {
  const cacheKey = `key:${key}`;
  const now = Date.now();
  const cached = sessionCache.get(cacheKey);
  if (cached && cached.expires > now) return cached.valid;
  try {
    const response = await fetch(`${gatewayBase()}/api/auth/verify`, {
      headers: { "x-api-key": key },
      cache: "no-store",
    });
    const valid = response.ok;
    cacheSession(cacheKey, { valid, expires: now + SESSION_CACHE_TTL_MS });
    return valid;
  } catch {
    return false;
  }
}

export async function proxy(request: NextRequest) {
  if (authGuardDisabled() || !authRequired()) {
    return NextResponse.next();
  }

  const { pathname } = request.nextUrl;

  // The OpenAI-compatible /v1 surface authenticates its own issued API keys.
  if (pathname.startsWith("/v1/")) {
    return NextResponse.next();
  }

  // Auth endpoints are public by design; the gateway enforces sessions on the
  // privileged ones (change-password, 2FA rotation).
  if (pathname.startsWith("/api/auth/")) {
    return NextResponse.next();
  }

  const cookieToken = request.cookies.get(SESSION_COOKIE)?.value;
  const authHeader = request.headers.get("authorization") ?? "";
  const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const apiKey = request.headers.get("x-api-key")?.trim() ?? "";
  const token = cookieToken || bearerToken;
  const authenticated = token ? await sessionIsValid(token) : false;
  const apiKeyValid = !authenticated && apiKey ? await apiKeyIsValid(apiKey) : false;

  if (pathname.startsWith("/api/")) {
    if (!authenticated && !apiKeyValid) {
      return NextResponse.json(
        { error: "unauthorized", detail: "Admin login required. Sign in at /login." },
        { status: 401 },
      );
    }
    return NextResponse.next();
  }

  const isAuthPage = AUTH_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  if (!authenticated && !isAuthPage) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    if (pathname !== "/") url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }

  if (authenticated && isAuthPage) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|gif|webp|svg|ico|woff2?|ttf|otf)$).*)",
  ],
};

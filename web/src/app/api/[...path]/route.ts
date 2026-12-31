// ─── Runtime gateway proxy ──────────────────────────────────────────────────
// Every /api/* path that is not a local console route (device, agent,
// templates, runs) is forwarded to the Python gateway at GATEWAY_URL. This is
// a runtime proxy (not a build-time rewrite), so the same image works against
// any gateway host/port and streams SSE responses without buffering.

import { NextRequest } from "next/server";
import { authRequired as authRequiredEnv } from "@/lib/auth-mode";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function gatewayBase(): string {
  return (process.env.GATEWAY_URL ?? "http://127.0.0.1:18473").replace(/\/+$/, "");
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

async function proxy(req: NextRequest, path: string[]): Promise<Response> {
  const search = req.nextUrl.search;
  const target = `${gatewayBase()}/api/${path.map(encodeURIComponent).join("/")}${search}`;
  const isAuthPath = path[0] === "auth";
  const authRequired = authRequiredEnv();
  const hasCookie = Boolean(req.cookies.get("shadow_session")?.value);
  const hasBearer = (req.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer ");
  const hasApiKey = Boolean(req.headers.get("x-api-key")?.trim());
  if (authRequired && !isAuthPath && !hasCookie && !hasBearer && !hasApiKey) {
    return Response.json(
      { error: "unauthorized", detail: "Admin login required. Sign in at /login." },
      { status: 401 },
    );
  }
  const headers = new Headers();
  req.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) headers.set(key, value);
  });
  const operatorKey = process.env.GATEWAY_API_KEY?.trim();
  if (operatorKey && !isAuthPath && !authRequired && !headers.has("x-api-key")) {
    headers.set("x-api-key", operatorKey);
  }
  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: "manual",
    cache: "no-store",
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = await req.arrayBuffer();
  }
  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    return Response.json(
      { error: "gateway_unreachable", detail: err instanceof Error ? err.message : "fetch failed" },
      { status: 502 },
    );
  }
  const outHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase()) && key.toLowerCase() !== "content-encoding") {
      outHeaders.set(key, value);
    }
  });
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

type Ctx = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  return proxy(req, (await ctx.params).path);
}
export async function POST(req: NextRequest, ctx: Ctx) {
  return proxy(req, (await ctx.params).path);
}
export async function PUT(req: NextRequest, ctx: Ctx) {
  return proxy(req, (await ctx.params).path);
}
export async function PATCH(req: NextRequest, ctx: Ctx) {
  return proxy(req, (await ctx.params).path);
}
export async function DELETE(req: NextRequest, ctx: Ctx) {
  return proxy(req, (await ctx.params).path);
}

// ─── Python gateway client (server-side only) ───────────────────────────────
// The Next.js console is the UI + BFF. Catalog, execution, audit, keys,
// sessions, jobs, analytics and stealth-farm state live in the Python gateway
// (`apps/gateway`). Server-side helpers call it with the operator key when
// GATEWAY_API_KEY is configured.

export function gatewayUrl(path: string): string {
  const base = (process.env.GATEWAY_URL ?? "http://127.0.0.1:18473").replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export function gatewayHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(extra ?? {}) };
  const key = process.env.GATEWAY_API_KEY?.trim();
  if (key) headers["x-api-key"] = key;
  return headers;
}

export async function gatewayFetch(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<Response> {
  const { timeoutMs = 15_000, headers, ...rest } = init ?? {};
  return fetch(gatewayUrl(path), {
    ...rest,
    headers: gatewayHeaders(headers as Record<string, string> | undefined),
    signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
}

export async function gatewayJson<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const res = await gatewayFetch(path, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`gateway ${path} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

/** Fire-and-forget audit event into the gateway's unified audit trail. */
export function auditGateway(entry: {
  event?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  durationMs?: number;
  appId?: string | null;
  actionId?: string | null;
  actionName?: string;
  sourceIp?: string;
  paramsMasked?: Record<string, unknown>;
}): void {
  void gatewayFetch("/api/audit", {
    method: "POST",
    body: JSON.stringify(entry),
    timeoutMs: 5_000,
  }).catch(() => undefined);
}

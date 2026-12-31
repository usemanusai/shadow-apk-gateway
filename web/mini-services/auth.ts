const TRUTHY = new Set(["1", "true", "yes", "on"]);
const GATEWAY_URL = (process.env.GATEWAY_URL ?? "http://127.0.0.1:18473").replace(/\/+$/, "");

export function authRequired(): boolean {
  return TRUTHY.has((process.env.GATEWAY_AUTH_REQUIRED ?? "").trim().toLowerCase());
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : (value ?? "");
}

export async function isAuthorizedHeaders(
  headers: Record<string, string | string[] | undefined>,
): Promise<boolean> {
  if (!authRequired()) return true;
  const cookie = headerValue(headers, "cookie");
  const authorization = headerValue(headers, "authorization");
  const apiKey = headerValue(headers, "x-api-key");
  if (!cookie && !authorization && !apiKey) return false;
  try {
    const response = await fetch(`${GATEWAY_URL}/api/auth/verify`, {
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(authorization ? { authorization } : {}),
        ...(apiKey ? { "x-api-key": apiKey } : {}),
      },
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function internalAuthHeaders(): Record<string, string> {
  const key = process.env.GATEWAY_API_KEY?.trim();
  return key ? { "x-api-key": key } : {};
}

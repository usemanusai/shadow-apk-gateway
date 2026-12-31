// ─── BYOK AI gateway: HTTP plumbing (CORS, provider-styled errors) ─────────
// The /v1/* surface is consumed by external BYOK clients (Cline, Zcode,
// OpenAI SDKs, Anthropic SDKs, browser apps). Every route therefore:
//   • answers OPTIONS preflights permissively (key auth happens on the real
//     request — secrets are never sent on preflights)
//   • returns errors in the wire format of the surface being served
//     (OpenAI-shaped for chat/models/responses, Anthropic-shaped for messages)
// so stock SDKs surface clean, typed exceptions instead of parse failures.

/** CORS headers applied to every /v1/* response. */
export const V1_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Api-Key, X-Goog-Api-Key, Anthropic-Version, Anthropic-Beta, API-Key, OpenAI-Organization, OpenAI-Project",
  "Access-Control-Expose-Headers": "X-Shadow-Gateway, X-Request-Id, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining",
  "Access-Control-Max-Age": "86400",
};

/** Prebuilt OPTIONS response for CORS preflights. */
export function v1Options(): Response {
  return new Response(null, { status: 204, headers: V1_CORS });
}

/** Which error wire format a route speaks. */
export type ErrorFormat = "openai" | "anthropic";

/**
 * Build a JSON error response in the provider's error envelope.
 * OpenAI:  { error: { message, type, code, param } }
 * Anthropic: { type: "error", error: { type, message } }
 */
export function v1Error(opts: {
  format: ErrorFormat;
  status: number;
  code: string; // openai-style code, e.g. invalid_api_key
  type: string; // openai-style type, e.g. invalid_request_error
  anthropicType?: string; // anthropic-style type, e.g. authentication_error
  message: string;
  param?: string | null;
}): Response {
  const body =
    opts.format === "anthropic"
      ? { type: "error", error: { type: opts.anthropicType ?? mapToAnthropicErrorType(opts.status), message: opts.message } }
      : { error: { message: opts.message, type: opts.type, param: opts.param ?? null, code: opts.code } };
  return Response.json(body, {
    status: opts.status,
    headers: { ...V1_CORS, "x-shadow-gateway": "error" },
  });
}

/** Map an HTTP status to the canonical Anthropic error `type`. */
export function mapToAnthropicErrorType(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request_error";
    case 401:
      return "authentication_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 413:
      return "request_too_large";
    case 429:
      return "rate_limit_error";
    case 529:
      return "overloaded_error";
    default:
      return status >= 500 ? "api_error" : "invalid_request_error";
  }
}

/** Map an HTTP status to the canonical OpenAI error `type`. */
export function mapToOpenAIErrorType(status: number): string {
  if (status === 401) return "invalid_request_error";
  if (status === 404) return "invalid_request_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

/** Uniform server-side log tag so dev.log correlates /v1 traffic easily. */
export function v1LogTag(endpoint: string, keyName: string | null): string {
  return `[v1:${endpoint}]${keyName ? ` key=${keyName}` : ""}`;
}

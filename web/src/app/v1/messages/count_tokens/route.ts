// ─── POST /v1/messages/count_tokens — Anthropic token counting ─────────────
// Returns the input token count for a messages payload WITHOUT invoking the
// engine. Uses the gateway's deterministic estimator (CJK/word/punctuation
// aware — see src/lib/ai/upstream.ts) over the serialized conversation,
// including tool schemas, exactly like the estimator feeding usage fallbacks.
// Anthropic-SDK clients (Cline, Claude Code proxies) call this before sending
// large prompts; the response shape is {input_tokens: number}.

import { NextResponse } from "next/server";
import { resolveModel } from "@/lib/ai/models";
import { V1_CORS, v1Error, v1Options } from "@/lib/ai/http";
import { authenticateV1, checkRateLimit, hasScope, meterUsage } from "@/lib/ai/auth";
import { parseAnthropicMessages, RequestValidationError } from "@/lib/ai/normalize";
import { estimateConversationTokens } from "@/lib/ai/upstream";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return v1Options();
}

export async function POST(req: Request) {
  const started = Date.now();
  const endpoint = "messages_count_tokens";

  const auth = await authenticateV1(req);
  if (!auth.ok) {
    return v1Error({
      format: "anthropic",
      status: auth.status,
      code: auth.code,
      type: "invalid_request_error",
      anthropicType: auth.status === 401 ? "authentication_error" : "invalid_request_error",
      message: auth.message,
    });
  }

  const limit = checkRateLimit(auth.key.id);
  if (!limit.allowed) {
    await meterUsage(auth.key, { endpoint, statusCode: 429, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "rate_limited" });
    return v1Error({
      format: "anthropic",
      status: 429,
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      anthropicType: "rate_limit_error",
      message: `Rate limit exceeded (${limit.limit} requests/minute for this key). Retry after ${limit.retryAfterSec}s.`,
    });
  }

  if (!hasScope(auth.key, "execute")) {
    await meterUsage(auth.key, { endpoint, statusCode: 403, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "scope_denied:execute" });
    return v1Error({
      format: "anthropic",
      status: 403,
      code: "insufficient_scope",
      type: "invalid_request_error",
      anthropicType: "permission_error",
      message: "This API key is missing the 'execute' scope required for token counting.",
    });
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    await meterUsage(auth.key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_json" });
    return v1Error({ format: "anthropic", status: 400, code: "invalid_json", type: "invalid_request_error", anthropicType: "invalid_request_error", message: "Request body is not valid JSON." });
  }

  const fallbackModel = (await resolveModel(null))!;
  let parsed: Awaited<ReturnType<typeof parseAnthropicMessages>>;
  try {
    // count_tokens payloads omit max_tokens; the parser enforces it — pass a
    // synthetic 1 when absent so validation mirrors Anthropic's leniency here.
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : raw;
    if (body && typeof body === "object" && typeof (body as Record<string, unknown>).max_tokens !== "number") {
      (body as Record<string, unknown>).max_tokens = 1;
    }
    parsed = await parseAnthropicMessages(body, fallbackModel);
  } catch (err) {
    if (err instanceof RequestValidationError) {
      await meterUsage(auth.key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: err.code });
      return v1Error({ format: "anthropic", status: 400, code: err.code, type: "invalid_request_error", anthropicType: "invalid_request_error", message: err.message });
    }
    await meterUsage(auth.key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_request" });
    return v1Error({ format: "anthropic", status: 400, code: "invalid_request", type: "invalid_request_error", anthropicType: "invalid_request_error", message: err instanceof Error ? err.message : "Invalid request." });
  }

  // Image payloads contribute no deterministic token count — estimate text
  // + tool schemas only (documented estimator behavior).
  const inputTokens = estimateConversationTokens(parsed.messages, parsed.tools);

  await meterUsage(auth.key, {
    endpoint,
    model: parsed.requestedModel,
    statusCode: 200,
    promptTokens: inputTokens,
    durationMs: Date.now() - started,
    sourceIp: auth.sourceIp,
  });

  return NextResponse.json(
    { input_tokens: inputTokens },
    {
      headers: {
        ...V1_CORS,
        "X-RateLimit-Limit": String(limit.limit),
        "X-RateLimit-Remaining": String(limit.remaining),
        "X-Shadow-Estimator": "deterministic-bpe-approx",
      },
    },
  );
}

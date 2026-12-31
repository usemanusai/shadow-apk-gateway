// ─── GET /v1/models — OpenAI-compatible model provider listing ─────────────
// Serves the gateway model catalog to BYOK clients. Auth: any active issued
// key with the `read` scope (operator GATEWAY_API_KEY accepted). Usage is
// metered per key under endpoint "models".

import { NextResponse } from "next/server";
import { loadGatewayModels, openAIModelPayload } from "@/lib/ai/models";
import { loadSkillModels } from "@/lib/ai/skills";
import { V1_CORS, v1Error, v1Options } from "@/lib/ai/http";
import { authenticateV1, checkRateLimit, hasScope, meterUsage } from "@/lib/ai/auth";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return v1Options();
}

export async function GET(req: Request) {
  const started = Date.now();
  const auth = await authenticateV1(req);
  if (!auth.ok) {
    return v1Error({
      format: "openai",
      status: auth.status,
      code: auth.code,
      type: auth.status === 401 ? "invalid_request_error" : "invalid_request_error",
      message: auth.message,
    });
  }

  const limit = checkRateLimit(auth.key.id);
  if (!limit.allowed) {
    await meterUsage(auth.key, { endpoint: "models", statusCode: 429, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "rate_limited" });
    return v1Error({
      format: "openai",
      status: 429,
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      message: `Rate limit exceeded (${limit.limit} requests/minute for this key). Retry after ${limit.retryAfterSec}s.`,
    });
  }

  if (!hasScope(auth.key, "read")) {
    await meterUsage(auth.key, { endpoint: "models", statusCode: 403, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "scope_denied:read" });
    return v1Error({
      format: "openai",
      status: 403,
      code: "insufficient_scope",
      type: "invalid_request_error",
      message: "This API key is missing the 'read' scope required for model listing.",
    });
  }

  await meterUsage(auth.key, { endpoint: "models", statusCode: 200, durationMs: Date.now() - started, sourceIp: auth.sourceIp });

  const [models, skills] = await Promise.all([loadGatewayModels(), loadSkillModels()]);
  const skillPayloads = skills.map((s) => ({
    id: s.id,
    object: "model" as const,
    created: 1767225600,
    owned_by: "apk2skill",
    display_name: s.displayName,
    package_name: s.packageName,
    capabilities: s.capabilities,
  }));

  return NextResponse.json(
    {
      object: "list",
      data: [...models.map(openAIModelPayload), ...skillPayloads],
    },
    {
      headers: {
        ...V1_CORS,
        "X-RateLimit-Limit": String(limit.limit),
        "X-RateLimit-Remaining": String(limit.remaining),
      },
    },
  );
}

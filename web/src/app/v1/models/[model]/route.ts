// ─── GET /v1/models/{model} — single model detail (OpenAI-compatible) ──────
// Returns the full model object for a catalog id, or 404 model_not_found
// (both OpenAI- and Anthropic-style clients map this cleanly).

import { NextResponse } from "next/server";
import { openAIModelPayload, resolveModel } from "@/lib/ai/models";
import { loadSkillModels } from "@/lib/ai/skills";
import { V1_CORS, v1Error, v1Options } from "@/lib/ai/http";
import { authenticateV1, checkRateLimit, hasScope, meterUsage } from "@/lib/ai/auth";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return v1Options();
}

export async function GET(req: Request, { params }: { params: Promise<{ model: string }> }) {
  const started = Date.now();
  const { model: rawId } = await params;
  const modelId = decodeURIComponent(rawId);

  const auth = await authenticateV1(req);
  if (!auth.ok) {
    return v1Error({
      format: "openai",
      status: auth.status,
      code: auth.code,
      type: "invalid_request_error",
      message: auth.message,
    });
  }

  const limit = checkRateLimit(auth.key.id);
  if (!limit.allowed) {
    await meterUsage(auth.key, { endpoint: "models_detail", model: modelId, statusCode: 429, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "rate_limited" });
    return v1Error({
      format: "openai",
      status: 429,
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      message: `Rate limit exceeded (${limit.limit} requests/minute for this key). Retry after ${limit.retryAfterSec}s.`,
    });
  }

  if (!hasScope(auth.key, "read")) {
    await meterUsage(auth.key, { endpoint: "models_detail", model: modelId, statusCode: 403, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "scope_denied:read" });
    return v1Error({
      format: "openai",
      status: 403,
      code: "insufficient_scope",
      type: "invalid_request_error",
      message: "This API key is missing the 'read' scope required for model listing.",
    });
  }

  const model = await resolveModel(modelId);
  if (!model) {
    const skills = await loadSkillModels();
    const skill = skills.find((s) => s.id === modelId);
    if (skill) {
      await meterUsage(auth.key, { endpoint: "models_detail", model: skill.id, statusCode: 200, durationMs: Date.now() - started, sourceIp: auth.sourceIp });
      return NextResponse.json(
        {
          id: skill.id,
          object: "model",
          created: 1767225600,
          owned_by: "apk2skill",
          display_name: skill.displayName,
          package_name: skill.packageName,
          capabilities: skill.capabilities,
        },
        { headers: { ...V1_CORS, "X-RateLimit-Limit": String(limit.limit), "X-RateLimit-Remaining": String(limit.remaining) } },
      );
    }
    await meterUsage(auth.key, { endpoint: "models_detail", model: modelId, statusCode: 404, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "model_not_found" });
    return v1Error({
      format: "openai",
      status: 404,
      code: "model_not_found",
      type: "invalid_request_error",
      message: `The model '${modelId}' does not exist. GET /v1/models lists the available gateway models.`,
      param: "model",
    });
  }

  await meterUsage(auth.key, { endpoint: "models_detail", model: model.id, statusCode: 200, durationMs: Date.now() - started, sourceIp: auth.sourceIp });

  return NextResponse.json(openAIModelPayload(model), {
    headers: {
      ...V1_CORS,
      "X-RateLimit-Limit": String(limit.limit),
      "X-RateLimit-Remaining": String(limit.remaining),
    },
  });
}

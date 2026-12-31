// ─── POST /v1/chat/completions — OpenAI chat-completions surface ───────────
// Full wire compatibility for BYOK consumers (OpenAI SDKs, Cline, Zcode,
// open-webui, LangChain …):
//   • stream:false → chat.completion object with usage + tool_calls
//   • stream:true  → SSE of chat.completion.chunk frames (role → content
//     deltas → tool_call deltas → finish_reason → usage) + `data: [DONE]`
// Auth: active key with `execute` scope (Bearer or X-Api-Key). Client
// disconnects cancel the upstream stream and are metered as status 499.

import { NextResponse } from "next/server";
import { resolveModel } from "@/lib/ai/models";
import { isSkillModel, proxySkillChat } from "@/lib/ai/skills";
import { V1_CORS, v1Error, v1Options } from "@/lib/ai/http";
import { authenticateV1, checkRateLimit, hasScope, meterUsage, type V1KeyContext } from "@/lib/ai/auth";
import { parseChatCompletions, RequestValidationError } from "@/lib/ai/normalize";
import { estimateTokens, upstreamComplete, upstreamStream, type InternalToolCall, type UpstreamUsage } from "@/lib/ai/upstream";
import { sseHeaders, SseWriter } from "@/lib/ai/sse";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export function OPTIONS() {
  return v1Options();
}

export async function POST(req: Request) {
  const started = Date.now();
  const endpoint = "chat_completions";

  // ── 1. Authentication ──────────────────────────────────────────────────
  const auth = await authenticateV1(req);
  if (!auth.ok) {
    return v1Error({ format: "openai", status: auth.status, code: auth.code, type: "invalid_request_error", message: auth.message });
  }
  const key: V1KeyContext = auth.key;

  // ── 2. Rate limiting ───────────────────────────────────────────────────
  const limit = checkRateLimit(key.id);
  if (!limit.allowed) {
    await meterUsage(key, { endpoint, statusCode: 429, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "rate_limited" });
    return v1Error({
      format: "openai",
      status: 429,
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      message: `Rate limit exceeded (${limit.limit} requests/minute for this key). Retry after ${limit.retryAfterSec}s.`,
    });
  }
  const rateHeaders = { "X-RateLimit-Limit": String(limit.limit), "X-RateLimit-Remaining": String(limit.remaining) };

  // ── 3. Scope ───────────────────────────────────────────────────────────
  if (!hasScope(key, "execute")) {
    await meterUsage(key, { endpoint, statusCode: 403, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "scope_denied:execute" });
    return v1Error({
      format: "openai",
      status: 403,
      code: "insufficient_scope",
      type: "invalid_request_error",
      message: "This API key is missing the 'execute' scope required for chat completions. Issue a key with the execute scope in the Access & Keys view.",
    });
  }

  // ── 4. Body parse + validation ─────────────────────────────────────────
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_json" });
    return v1Error({ format: "openai", status: 400, code: "invalid_json", type: "invalid_request_error", message: "Request body is not valid JSON." });
  }

  const model = (await resolveModel(null))!; // catalog default for validation defaults
  let parsed: Awaited<ReturnType<typeof parseChatCompletions>>;
  try {
    parsed = await parseChatCompletions(raw, model);
  } catch (err) {
    if (err instanceof RequestValidationError) {
      await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: err.code });
      return v1Error({ format: "openai", status: 400, code: err.code, type: "invalid_request_error", message: err.message, param: err.param });
    }
    await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_request" });
    return v1Error({ format: "openai", status: 400, code: "invalid_request", type: "invalid_request_error", message: err instanceof Error ? err.message : "Invalid request." });
  }

  // Compiled runtime skills (apk2skill) share the /v1 surface.
  if (parsed.requestedModel && (await isSkillModel(parsed.requestedModel))) {
    const proxied = await proxySkillChat(raw);
    await meterUsage(key, {
      endpoint,
      model: parsed.requestedModel,
      statusCode: proxied.status,
      streamed: parsed.stream,
      durationMs: Date.now() - started,
      sourceIp: auth.sourceIp,
    });
    return proxied;
  }

  // Unknown model id → OpenAI-style 404.
  const catalogModel = await resolveModel(parsed.requestedModel);
  if (!catalogModel) {
    await meterUsage(key, { endpoint, model: parsed.requestedModel, statusCode: 404, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "model_not_found" });
    return v1Error({
      format: "openai",
      status: 404,
      code: "model_not_found",
      type: "invalid_request_error",
      message: `The model '${parsed.requestedModel}' does not exist. GET /v1/models lists the available gateway models.`,
      param: "model",
    });
  }

  // ── 5. Dispatch ────────────────────────────────────────────────────────
  const createdSec = Math.floor(Date.now() / 1000);
  const requestedModelName = parsed.requestedModel || catalogModel.id;
  parsed.model = catalogModel.id;

  if (!parsed.stream) {
    try {
      const done = await upstreamComplete(parsed);
      const promptTokens = done.usage.promptTokens;
      const completionTokens = done.usage.completionTokens;
      await meterUsage(key, {
        endpoint,
        model: requestedModelName,
        statusCode: 200,
        streamed: false,
        promptTokens,
        completionTokens,
        totalTokens: done.usage.totalTokens,
        durationMs: Date.now() - started,
        sourceIp: auth.sourceIp,
      });

      const message: Record<string, unknown> = { role: "assistant", content: done.content };
      if (done.toolCalls && done.toolCalls.length > 0) {
        message.tool_calls = done.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        }));
      }
      if (done.finishReason === "tool_calls") message.refusal = null;

      return NextResponse.json(
        {
          id: `chatcmpl-${done.id}`,
          object: "chat.completion",
          created: createdSec,
          model: requestedModelName,
          system_fingerprint: `shadow_${done.engineModel}`,
          choices: [{ index: 0, message, logprobs: null, finish_reason: done.finishReason }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: done.usage.totalTokens,
          },
        },
        { headers: { ...V1_CORS, ...rateHeaders, "X-Shadow-Gateway": `engine=${done.engineModel}` } },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upstream inference failed";
      await meterUsage(key, { endpoint, model: requestedModelName, statusCode: 502, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "upstream_error" });
      return v1Error({ format: "openai", status: 502, code: "upstream_error", type: "server_error", message: `Upstream inference failed: ${message}` });
    }
  }

  // ── 6. Streaming path ──────────────────────────────────────────────────
  const completionId = `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const writer = new SseWriter(req.signal);
  const startedAt = Date.now();

  let upstreamReader: ReadableStream<unknown> | null = null;
  writer.onAbort = () => {
    if (upstreamReader) {
      try {
        (upstreamReader as ReadableStream).cancel();
      } catch {
        // already closed
      }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      writer.bind(controller);
      // Emit the OpenAI role chunk first (clients key on delta.role).
      writer.write(null, {
        id: completionId,
        object: "chat.completion.chunk",
        created: createdSec,
        model: requestedModelName,
        system_fingerprint: `shadow_${catalogModel.id}`,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, logprobs: null, finish_reason: null }],
      });

      let usage: UpstreamUsage | null = null;
      let finishReason = "stop";
      let engineModel = "";
      let textLen = 0;
      const toolAccum = new Map<number, InternalToolCall>();

      try {
        const events = await upstreamStream(parsed);
        upstreamReader = events;
        const reader = events.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || writer.aborted) break;
          if (value.type === "delta") {
            textLen += value.text.length;
            writer.write(null, {
              id: completionId,
              object: "chat.completion.chunk",
              created: createdSec,
              model: requestedModelName,
              choices: [{ index: 0, delta: { content: value.text }, logprobs: null, finish_reason: null }],
            });
          } else if (value.type === "tool_delta") {
            // Re-emit engine tool fragments in OpenAI streaming shape.
            let acc = toolAccum.get(value.index);
            if (!acc) {
              acc = { id: value.id ?? `call_${value.index}`, name: "", arguments: "" };
              toolAccum.set(value.index, acc);
            }
            if (value.id) acc.id = value.id;
            if (value.name) acc.name = value.name;
            acc.arguments += value.argsFragment;
            writer.write(null, {
              id: completionId,
              object: "chat.completion.chunk",
              created: createdSec,
              model: requestedModelName,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: value.index,
                        ...(value.id ? { id: value.id, type: "function" } : {}),
                        ...(value.name ? { function: { name: value.name, arguments: value.argsFragment } } : { function: { arguments: value.argsFragment } }),
                      },
                    ],
                  },
                  logprobs: null,
                  finish_reason: null,
                },
              ],
            });
          } else if (value.type === "done") {
            usage = value.usage;
            finishReason = value.finishReason || (toolAccum.size > 0 ? "tool_calls" : "stop");
            engineModel = value.engineModel;
          }
        }
      } catch (err) {
        // Mid-stream failure: surface an OpenAI-style error frame, then stop.
        const message = err instanceof Error ? err.message : "Upstream inference failed";
        writer.write(null, { error: { message: `Upstream inference failed: ${message}`, type: "server_error", param: null, code: "upstream_error" } });
      }

      if (writer.aborted) {
        // Client disconnected: meter as 499 (client closed request).
        await meterUsage(key, {
          endpoint,
          model: requestedModelName,
          statusCode: 499,
          streamed: true,
          promptTokens: usage?.promptTokens ?? 0,
          completionTokens: usage?.completionTokens ?? estimateTokens("x".repeat(textLen)),
          totalTokens: usage?.totalTokens ?? 0,
          durationMs: Date.now() - startedAt,
          sourceIp: auth.sourceIp,
          error: "client_disconnected",
        });
        return;
      }

      // Terminal chunk with finish_reason + usage (OpenAI stream_options.include_usage parity).
      writer.write(null, {
        id: completionId,
        object: "chat.completion.chunk",
        created: createdSec,
        model: requestedModelName,
        system_fingerprint: engineModel ? `shadow_${engineModel}` : undefined,
        choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: finishReason }],
        usage: {
          prompt_tokens: usage?.promptTokens ?? 0,
          completion_tokens: usage?.completionTokens ?? estimateTokens("x".repeat(textLen)),
          total_tokens: usage?.totalTokens ?? 0,
        },
      });
      writer.write(null, "[DONE]");
      writer.close();

      await meterUsage(key, {
        endpoint,
        model: requestedModelName,
        statusCode: 200,
        streamed: true,
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? estimateTokens("x".repeat(textLen)),
        totalTokens: usage?.totalTokens ?? 0,
        durationMs: Date.now() - startedAt,
        sourceIp: auth.sourceIp,
      });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...V1_CORS,
      ...sseHeaders(),
      ...rateHeaders,
      "X-Shadow-Gateway": "stream=true",
    },
  });
}

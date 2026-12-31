// ─── POST /v1/messages — Anthropic Messages surface ────────────────────────
// Full wire compatibility for Anthropic-SDK BYOK consumers:
//   • stream:false → {type:"message", content:[text|tool_use blocks],
//     stop_reason, usage:{input_tokens, output_tokens}}
//   • stream:true  → canonical SSE event flow:
//       message_start → (content_block_start → content_block_delta*
//       → content_block_stop)* → message_delta(stop_reason, usage)
//       → message_stop
//   • tool_use blocks are synthesized from engine tool_calls; streaming tool
//     arguments flow as input_json_delta fragments.
//   • x-api-key (Anthropic) and Bearer both accepted; anthropic-version is
//     tolerated and not required.
//   • POST /v1/messages/count_tokens shares the request parser.

import { NextResponse } from "next/server";
import { resolveModel } from "@/lib/ai/models";
import { V1_CORS, v1Error, v1Options, mapToAnthropicErrorType } from "@/lib/ai/http";
import { authenticateV1, checkRateLimit, hasScope, meterUsage, type V1KeyContext } from "@/lib/ai/auth";
import { parseAnthropicMessages, RequestValidationError } from "@/lib/ai/normalize";
import { estimateTokens, estimateConversationTokens, upstreamComplete, upstreamStream, type UpstreamUsage } from "@/lib/ai/upstream";
import { sseHeaders, SseWriter } from "@/lib/ai/sse";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export function OPTIONS() {
  return v1Options();
}

/** Anthropic stop_reason from the engine's OpenAI finish_reason. */
function anthropicStopReason(finishReason: string, hadToolCalls: boolean): string {
  if (hadToolCalls) return "tool_use";
  switch (finishReason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

export async function POST(req: Request) {
  const started = Date.now();
  const endpoint = "messages";

  // ── 1. Authentication ──────────────────────────────────────────────────
  const auth = await authenticateV1(req);
  if (!auth.ok) {
    return v1Error({
      format: "anthropic",
      status: auth.status,
      code: auth.code,
      type: "invalid_request_error",
      anthropicType: auth.status === 401 ? "authentication_error" : mapToAnthropicErrorType(auth.status),
      message: auth.message,
    });
  }
  const key: V1KeyContext = auth.key;

  // ── 2. Rate limiting ───────────────────────────────────────────────────
  const limit = checkRateLimit(key.id);
  if (!limit.allowed) {
    await meterUsage(key, { endpoint, statusCode: 429, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "rate_limited" });
    return v1Error({
      format: "anthropic",
      status: 429,
      code: "rate_limit_exceeded",
      type: "rate_limit_error",
      anthropicType: "rate_limit_error",
      message: `Rate limit exceeded (${limit.limit} requests/minute for this key). Retry after ${limit.retryAfterSec}s.`,
    });
  }
  const rateHeaders = { "X-RateLimit-Limit": String(limit.limit), "X-RateLimit-Remaining": String(limit.remaining) };

  // ── 3. Scope ───────────────────────────────────────────────────────────
  if (!hasScope(key, "execute")) {
    await meterUsage(key, { endpoint, statusCode: 403, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "scope_denied:execute" });
    return v1Error({
      format: "anthropic",
      status: 403,
      code: "insufficient_scope",
      type: "invalid_request_error",
      anthropicType: "permission_error",
      message: "This API key is missing the 'execute' scope required for messages inference.",
    });
  }

  // ── 4. Body parse + validation ─────────────────────────────────────────
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_json" });
    return v1Error({ format: "anthropic", status: 400, code: "invalid_json", type: "invalid_request_error", anthropicType: "invalid_request_error", message: "Request body is not valid JSON." });
  }

  const fallbackModel = (await resolveModel(null))!;
  let parsed: Awaited<ReturnType<typeof parseAnthropicMessages>>;
  try {
    parsed = await parseAnthropicMessages(raw, fallbackModel);
  } catch (err) {
    if (err instanceof RequestValidationError) {
      await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: err.code });
      return v1Error({ format: "anthropic", status: 400, code: err.code, type: "invalid_request_error", anthropicType: "invalid_request_error", message: err.message });
    }
    await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_request" });
    return v1Error({ format: "anthropic", status: 400, code: "invalid_request", type: "invalid_request_error", anthropicType: "invalid_request_error", message: err instanceof Error ? err.message : "Invalid request." });
  }

  const catalogModel = await resolveModel(parsed.requestedModel);
  if (!catalogModel) {
    await meterUsage(key, { endpoint, model: parsed.requestedModel, statusCode: 404, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "model_not_found" });
    return v1Error({
      format: "anthropic",
      status: 404,
      code: "model_not_found",
      type: "invalid_request_error",
      anthropicType: "not_found_error",
      message: `model: ${parsed.requestedModel} does not exist on this gateway. GET /v1/models lists available models.`,
    });
  }

  const requestedModelName = parsed.requestedModel || catalogModel.id;
  parsed.model = catalogModel.id;
  const messageId = `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  // ── 5. Non-streaming path ──────────────────────────────────────────────
  if (!parsed.stream) {
    try {
      const done = await upstreamComplete(parsed);
      const hadToolCalls = Boolean(done.toolCalls && done.toolCalls.length > 0);

      // Content blocks: text block first (when non-empty), then tool_use blocks.
      const content: Array<Record<string, unknown>> = [];
      if (done.content) content.push({ type: "text", text: done.content });
      for (const tc of done.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(tc.arguments || "{}");
        } catch {
          input = { _raw: tc.arguments };
        }
        content.push({ type: "tool_use", id: tc.id, name: tc.name, input });
      }

      const inputTokens = done.usage.promptTokens;
      const outputTokens = done.usage.completionTokens;
      await meterUsage(key, {
        endpoint,
        model: requestedModelName,
        statusCode: 200,
        streamed: false,
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens: done.usage.totalTokens,
        durationMs: Date.now() - started,
        sourceIp: auth.sourceIp,
      });

      return NextResponse.json(
        {
          id: messageId,
          type: "message",
          role: "assistant",
          model: requestedModelName,
          content,
          stop_reason: anthropicStopReason(done.finishReason, hadToolCalls),
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        },
        {
          status: 200,
          headers: {
            ...V1_CORS,
            ...rateHeaders,
            "X-Shadow-Gateway": `engine=${done.engineModel}`,
            "request-id": messageId,
          },
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upstream inference failed";
      await meterUsage(key, { endpoint, model: requestedModelName, statusCode: 502, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "upstream_error" });
      return v1Error({ format: "anthropic", status: 502, code: "upstream_error", type: "server_error", anthropicType: "api_error", message: `Upstream inference failed: ${message}` });
    }
  }

  // ── 6. Streaming path (canonical Anthropic event flow) ─────────────────
  const writer = new SseWriter(req.signal);
  const startedAt = Date.now();

  let upstreamStreamRef: ReadableStream<unknown> | null = null;
  writer.onAbort = () => {
    if (upstreamStreamRef) {
      try {
        (upstreamStreamRef as ReadableStream).cancel();
      } catch {
        // already closed
      }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      writer.bind(controller);

      let usage: UpstreamUsage | null = null;
      let finishReason = "stop";
      let textLen = 0;

      // Buffer tool fragments into complete tool_use blocks streamed as
      // input_json_delta — mirrors how real Anthropic streams tool inputs.
      const toolAccum = new Map<number, { id: string; name: string; args: string }>();
      const toolOrder: number[] = [];

      let textBlockOpen = false;
      let textBlockClosed = false;
      let toolBlocksOpen = new Set<number>();

      try {
        const events = await upstreamStream(parsed);
        upstreamStreamRef = events;
        const reader = events.getReader();

        // message_start — input_tokens use the deterministic estimator here;
        // the engine-reported input count is delivered in message_delta usage.
        writer.write("message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: requestedModelName,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: estimateConversationTokens(parsed.messages, parsed.tools), output_tokens: 0 },
          },
        });

        for (;;) {
          const { done, value } = await reader.read();
          if (done || writer.aborted) break;

          if (value.type === "delta") {
            if (!textBlockOpen && !textBlockClosed) {
              writer.write("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
              textBlockOpen = true;
            }
            textLen += value.text.length;
            writer.write("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value.text } });
          } else if (value.type === "tool_delta") {
            // Close the text block before the first tool block opens.
            if (textBlockOpen && !textBlockClosed) {
              writer.write("content_block_stop", { type: "content_block_stop", index: 0 });
              textBlockClosed = true;
              textBlockOpen = false;
            }
            let acc = toolAccum.get(value.index);
            const blockIndex = 1 + (toolOrder.includes(value.index) ? toolOrder.indexOf(value.index) : toolOrder.length);
            if (!acc) {
              acc = { id: value.id ?? `toolu_${value.index}`, name: "", args: "" };
              toolAccum.set(value.index, acc);
              toolOrder.push(value.index);
              writer.write("content_block_start", {
                type: "content_block_start",
                index: blockIndex,
                content_block: { type: "tool_use", id: acc.id, name: value.name ?? "", input: {} },
              });
              toolBlocksOpen.add(value.index);
            }
            if (value.name && !acc.name) acc.name = value.name;
            acc.args += value.argsFragment;
            writer.write("content_block_delta", {
              type: "content_block_delta",
              index: blockIndex,
              delta: { type: "input_json_delta", partial_json: value.argsFragment },
            });
          } else if (value.type === "done") {
            usage = value.usage;
            finishReason = value.finishReason;
          }
        }

        if (writer.aborted) {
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

        // Close any still-open blocks.
        if (textBlockOpen && !textBlockClosed) {
          writer.write("content_block_stop", { type: "content_block_stop", index: 0 });
        }
        for (const idx of toolOrder) {
          if (toolBlocksOpen.has(idx)) {
            writer.write("content_block_stop", { type: "content_block_stop", index: 1 + toolOrder.indexOf(idx) });
          }
        }

        const hadToolCalls = toolOrder.length > 0;
        const outputTokens = usage?.completionTokens ?? estimateTokens("x".repeat(textLen));
        const inputTokens = usage?.promptTokens ?? estimateConversationTokens(parsed.messages, parsed.tools);

        // message_delta carries the authoritative stop_reason + usage.
        writer.write("message_delta", {
          type: "message_delta",
          delta: { stop_reason: anthropicStopReason(finishReason || (hadToolCalls ? "tool_calls" : "stop"), hadToolCalls), stop_sequence: null },
          usage: { output_tokens: outputTokens },
        });
        writer.write("message_stop", { type: "message_stop" });
        writer.close();

        await meterUsage(key, {
          endpoint,
          model: requestedModelName,
          statusCode: 200,
          streamed: true,
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens: inputTokens + outputTokens,
          durationMs: Date.now() - startedAt,
          sourceIp: auth.sourceIp,
        });
      } catch (err) {
        // Anthropic streams signal failures with an `error` event.
        const message = err instanceof Error ? err.message : "Upstream inference failed";
        writer.write("error", { type: "error", error: { type: "api_error", message: `Upstream inference failed: ${message}` } });
        try {
          writer.close();
        } catch {
          // already closed
        }
        await meterUsage(key, {
          endpoint,
          model: requestedModelName,
          statusCode: 502,
          streamed: true,
          durationMs: Date.now() - startedAt,
          sourceIp: auth.sourceIp,
          error: "upstream_error",
        });
      }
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

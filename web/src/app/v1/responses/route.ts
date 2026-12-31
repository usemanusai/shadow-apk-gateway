// ─── POST /v1/responses — OpenAI Responses API surface ─────────────────────
// Wire compatibility for Responses-API BYOK consumers (Codex CLI, newer
// OpenAI SDKs, agent frameworks):
//   • stream:false → a full `response` object: output[] items (message with
//     output_text parts, function_call items when the engine calls tools),
//     status "completed", usage with input/output token details.
//   • stream:true  → typed SSE event sequence:
//       response.created → response.in_progress → response.output_item.added
//       → response.content_part.added → response.output_text.delta*
//       → response.output_text.done → response.content_part.done
//       → response.output_item.done → [function_call events…]
//       → response.completed
// Auth: active key with `execute` scope. Client disconnects meter as 499.

import { NextResponse } from "next/server";
import { resolveModel } from "@/lib/ai/models";
import { V1_CORS, v1Error, v1Options } from "@/lib/ai/http";
import { authenticateV1, checkRateLimit, hasScope, meterUsage, type V1KeyContext } from "@/lib/ai/auth";
import { parseResponsesBody, RequestValidationError } from "@/lib/ai/normalize";
import { estimateTokens, upstreamComplete, upstreamStream, type UpstreamToolCall, type UpstreamUsage } from "@/lib/ai/upstream";
import { sseHeaders, SseWriter } from "@/lib/ai/sse";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export function OPTIONS() {
  return v1Options();
}

/** OpenAI finish_reason → Responses `status` + `incomplete_details`. */
function responseStatus(finishReason: string): { status: "completed" | "incomplete"; incompleteDetails: { reason: string } | null } {
  if (finishReason === "length") return { status: "incomplete", incompleteDetails: { reason: "max_output_tokens" } };
  return { status: "completed", incompleteDetails: null };
}

/** Build the message output item for a completed (non-streaming) response. */
function messageOutputItem(msgId: string, text: string) {
  return {
    id: msgId,
    type: "message" as const,
    status: "completed" as const,
    role: "assistant" as const,
    content: [{ type: "output_text" as const, text, annotations: [] as unknown[] }],
  };
}

/** Build a function_call output item from an engine tool call. */
function functionCallItem(callId: string, name: string, args: string) {
  return {
    id: `fc_${callId}`,
    type: "function_call" as const,
    status: "completed" as const,
    call_id: callId,
    name,
    arguments: args,
  };
}

export async function POST(req: Request) {
  const started = Date.now();
  const endpoint = "responses";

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
      message: "This API key is missing the 'execute' scope required for the responses surface.",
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

  const fallbackModel = (await resolveModel(null))!;
  let parsed: Awaited<ReturnType<typeof parseResponsesBody>>;
  try {
    parsed = await parseResponsesBody(raw, fallbackModel);
  } catch (err) {
    if (err instanceof RequestValidationError) {
      await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: err.code });
      return v1Error({ format: "openai", status: 400, code: err.code, type: "invalid_request_error", message: err.message, param: err.param });
    }
    await meterUsage(key, { endpoint, statusCode: 400, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "invalid_request" });
    return v1Error({ format: "openai", status: 400, code: "invalid_request", type: "invalid_request_error", message: err instanceof Error ? err.message : "Invalid request." });
  }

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

  const requestedModelName = parsed.requestedModel || catalogModel.id;
  parsed.model = catalogModel.id;
  const responseId = `resp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const createdSec = Math.floor(Date.now() / 1000);

  // ── 5. Non-streaming path ──────────────────────────────────────────────
  if (!parsed.stream) {
    try {
      const done = await upstreamComplete(parsed);
      const hadToolCalls = Boolean(done.toolCalls && done.toolCalls.length > 0);
      const { status, incompleteDetails } = responseStatus(done.finishReason);

      const output: Array<Record<string, unknown>> = [];
      if (done.content) output.push(messageOutputItem(`msg_${done.id}`, done.content));
      for (const tc of done.toolCalls ?? []) output.push(functionCallItem(tc.id, tc.name, tc.arguments));

      await meterUsage(key, {
        endpoint,
        model: requestedModelName,
        statusCode: 200,
        streamed: false,
        promptTokens: done.usage.promptTokens,
        completionTokens: done.usage.completionTokens,
        totalTokens: done.usage.totalTokens,
        durationMs: Date.now() - started,
        sourceIp: auth.sourceIp,
      });

      return NextResponse.json(
        {
          id: responseId,
          object: "response",
          created_at: createdSec,
          status,
          model: requestedModelName,
          output,
          error: null,
          incomplete_details: incompleteDetails,
          usage: {
            input_tokens: done.usage.promptTokens,
            output_tokens: done.usage.completionTokens,
            total_tokens: done.usage.totalTokens,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
          metadata: {},
          instructions: parsed.instructions || null,
          tools: parsed.tools ?? [],
          tool_choice: parsed.toolChoice ?? "auto",
          parallel_tool_calls: true,
          previous_response_id: null,
          temperature: parsed.temperature ?? 1,
          top_p: parsed.topP ?? 1,
          text: { format: { type: "text" } },
          reasoning: { effort: null, summary: null },
        },
        { headers: { ...V1_CORS, ...rateHeaders, "X-Shadow-Gateway": `engine=${done.engineModel}` } },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upstream inference failed";
      await meterUsage(key, { endpoint, model: requestedModelName, statusCode: 502, durationMs: Date.now() - started, sourceIp: auth.sourceIp, error: "upstream_error" });
      return v1Error({ format: "openai", status: 502, code: "upstream_error", type: "server_error", message: `Upstream inference failed: ${message}` });
    }
  }

  // ── 6. Streaming path (typed Responses events) ─────────────────────────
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
      let fullText = "";
      const toolAccum = new Map<number, { id: string; name: string; args: string }>();
      const toolOrder: number[] = [];

      /** Build the full response object for terminal events. */
      const finalResponse = (status: "completed" | "incomplete", incompleteDetails: { reason: string } | null, output: Array<Record<string, unknown>>, usedUsage: UpstreamUsage) => ({
        id: responseId,
        object: "response",
        created_at: createdSec,
        status,
        model: requestedModelName,
        output,
        error: null,
        incomplete_details: incompleteDetails,
        usage: {
          input_tokens: usedUsage.promptTokens,
          output_tokens: usedUsage.completionTokens,
          total_tokens: usedUsage.totalTokens,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
        metadata: {},
        instructions: parsed.instructions || null,
        tools: parsed.tools ?? [],
        tool_choice: parsed.toolChoice ?? "auto",
        parallel_tool_calls: true,
        previous_response_id: null,
        temperature: parsed.temperature ?? 1,
        top_p: parsed.topP ?? 1,
        text: { format: { type: "text" } },
        reasoning: { effort: null, summary: null },
      });

      try {
        const events = await upstreamStream(parsed);
        upstreamStreamRef = events;
        const reader = events.getReader();
        const msgItemId = `msg_${responseId.slice(5)}`;

        // Base (pre-usage) response for the opening events.
        const baseResponse = finalResponse("completed", null, [], { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
        writer.write("response.created", { type: "response.created", response: { ...baseResponse, status: "in_progress" } });
        writer.write("response.in_progress", { type: "response.in_progress", response: { ...baseResponse, status: "in_progress" } });

        let itemOpened = false;

        for (;;) {
          const { done, value } = await reader.read();
          if (done || writer.aborted) break;

          if (value.type === "delta") {
            if (!itemOpened) {
              writer.write("response.output_item.added", {
                type: "response.output_item.added",
                output_index: 0,
                item: { id: msgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
              });
              writer.write("response.content_part.added", {
                type: "response.content_part.added",
                item_id: msgItemId,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              });
              itemOpened = true;
            }
            textLen += value.text.length;
            fullText += value.text;
            writer.write("response.output_text.delta", {
              type: "response.output_text.delta",
              item_id: msgItemId,
              output_index: 0,
              content_index: 0,
              delta: value.text,
            });
          } else if (value.type === "tool_delta") {
            let acc = toolAccum.get(value.index);
            const outputIndex = 1 + (toolOrder.includes(value.index) ? toolOrder.indexOf(value.index) : toolOrder.length);
            if (!acc) {
              acc = { id: value.id ?? `call_${value.index}`, name: "", args: "" };
              toolAccum.set(value.index, acc);
              toolOrder.push(value.index);
              writer.write("response.output_item.added", {
                type: "response.output_item.added",
                output_index: outputIndex,
                item: { id: `fc_${acc.id}`, type: "function_call", status: "in_progress", call_id: acc.id, name: value.name ?? "", arguments: "" },
              });
            }
            if (value.name && !acc.name) acc.name = value.name;
            acc.args += value.argsFragment;
            writer.write("response.function_call_arguments.delta", {
              type: "response.function_call_arguments.delta",
              item_id: `fc_${acc.id}`,
              output_index: outputIndex,
              delta: value.argsFragment,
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

        // Finalize text item events (only when text streamed).
        const hadToolCalls = toolOrder.length > 0;
        const usedUsage: UpstreamUsage = {
          promptTokens: usage?.promptTokens ?? 0,
          completionTokens: usage?.completionTokens ?? estimateTokens(fullText || "x".repeat(textLen)),
          totalTokens: usage?.totalTokens ?? 0,
        };
        if (usedUsage.totalTokens === 0) usedUsage.totalTokens = usedUsage.promptTokens + usedUsage.completionTokens;
        const { status, incompleteDetails } = responseStatus(finishReason || (hadToolCalls ? "tool_calls" : "stop"));

        const output: Array<Record<string, unknown>> = [];
        if (itemOpened) {
          writer.write("response.output_text.done", {
            type: "response.output_text.done",
            item_id: msgItemId,
            output_index: 0,
            content_index: 0,
            text: fullText,
          });
          writer.write("response.content_part.done", {
            type: "response.content_part.done",
            item_id: msgItemId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: fullText, annotations: [] },
          });
          writer.write("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item: { id: msgItemId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: fullText, annotations: [] }] },
          });
          output.push(messageOutputItem(msgItemId, fullText));
        }
        for (const idx of toolOrder) {
          const acc = toolAccum.get(idx)!;
          const outputIndex = 1 + toolOrder.indexOf(idx);
          writer.write("response.function_call_arguments.done", {
            type: "response.function_call_arguments.done",
            item_id: `fc_${acc.id}`,
            output_index: outputIndex,
            arguments: acc.args,
          });
          writer.write("response.output_item.done", {
            type: "response.output_item.done",
            output_index: outputIndex,
            item: { id: `fc_${acc.id}`, type: "function_call", status: "completed", call_id: acc.id, name: acc.name, arguments: acc.args },
          });
          output.push(functionCallItem(acc.id, acc.name, acc.args));
        }

        writer.write("response.completed", { type: "response.completed", response: finalResponse(status, incompleteDetails, output, usedUsage) });
        writer.close();

        await meterUsage(key, {
          endpoint,
          model: requestedModelName,
          statusCode: 200,
          streamed: true,
          promptTokens: usedUsage.promptTokens,
          completionTokens: usedUsage.completionTokens,
          totalTokens: usedUsage.totalTokens,
          durationMs: Date.now() - startedAt,
          sourceIp: auth.sourceIp,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Upstream inference failed";
        writer.write("response.failed", {
          type: "response.failed",
          response: {
            id: responseId,
            object: "response",
            created_at: createdSec,
            status: "failed",
            model: requestedModelName,
            output: [],
            error: { code: "upstream_error", message: `Upstream inference failed: ${message}` },
            incomplete_details: null,
            usage: null,
          },
        });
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

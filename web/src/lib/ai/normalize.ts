// ─── BYOK AI gateway: request normalization across provider surfaces ───────
// Converts the three accepted wire formats into the shared InternalMessage
// transcript consumed by the upstream engine:
//   • OpenAI chat-completions  — messages[] with text/image_url/tool flows
//   • Anthropic messages       — system + messages[] with text/image blocks,
//                                tool_use / tool_result blocks
//   • OpenAI Responses         — instructions + input[] items (message,
//                                function_call, function_call_output)
// Also resolves image sources: data-URIs pass through; http(s) URLs are
// fetched server-side and inlined as base64 (the vision engine requires it).

import type { CompletionParams, InternalMessage, InternalTool, InternalToolCall } from "./upstream";
import { resolveModel, type GatewayModel } from "./models";

// ─── Shared validation helpers ───────────────────────────────────────────────

export class RequestValidationError extends Error {
  code: string;
  param: string | null;
  constructor(code: string, message: string, param: string | null = null) {
    super(message);
    this.code = code;
    this.param = param;
  }
}

function asRecord(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new RequestValidationError("invalid_request", `${what} must be an object.`, what);
  }
  return v as Record<string, unknown>;
}

function clampNumber(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.min(max, Math.max(min, v));
}

/** Resolve an image source into a data-URI the vision engine accepts. */
async function resolveImageSource(src: unknown, surface: string): Promise<string> {
  if (typeof src !== "string" || !src.trim()) {
    throw new RequestValidationError("invalid_request", `${surface}: image source must be a URL or base64 data-URI string.`, surface);
  }
  const uri = src.trim();
  if (uri.startsWith("data:")) return uri;
  if (uri.startsWith("http://") || uri.startsWith("https://")) {
    // Fetch + inline as base64 — the upstream vision path rejects remote URLs.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(uri, { signal: controller.signal, redirect: "follow" });
      if (!res.ok) {
        throw new RequestValidationError("image_fetch_failed", `${surface}: failed to download image (${res.status}) from ${uri.slice(0, 200)}.`, surface);
      }
      const mime = res.headers.get("content-type")?.split(";")[0] ?? "image/png";
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > 10 * 1024 * 1024) {
        throw new RequestValidationError("image_too_large", `${surface}: image exceeds the 10 MB gateway limit.`, surface);
      }
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch (err) {
      if (err instanceof RequestValidationError) throw err;
      throw new RequestValidationError("image_fetch_failed", `${surface}: failed to download image from ${uri.slice(0, 200)}.`, surface);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new RequestValidationError("invalid_request", `${surface}: unsupported image source — use a data-URI or an http(s) URL.`, surface);
}

/** Apply the shared sampling controls onto a params object. */
function applyCommonSampling(params: CompletionParams, body: Record<string, unknown>) {
  params.temperature = clampNumber(body.temperature, 0, 2);
  params.topP = clampNumber(body.top_p, 0.0001, 1);
  if (typeof body.max_tokens === "number") params.maxTokens = clampNumber(body.max_tokens, 1, 32_768);
  if (typeof body.max_completion_tokens === "number" && params.maxTokens === undefined) {
    params.maxTokens = clampNumber(body.max_completion_tokens, 1, 32_768);
  }
  if (typeof body.stop === "string" && body.stop) params.stop = [body.stop];
  else if (Array.isArray(body.stop)) params.stop = body.stop.filter((s): s is string => typeof s === "string");
}

/** Parse + normalize OpenAI tool schemas (shared by chat/completions + responses). */
function parseTools(v: unknown): InternalTool[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new RequestValidationError("invalid_request", "tools must be an array of function-tool objects.", "tools");
  const tools: InternalTool[] = [];
  for (const t of v) {
    const rec = asRecord(t, "tools[]");
    const fn = asRecord(rec.function, "tools[].function");
    const name = typeof fn.name === "string" ? fn.name : "";
    if (!name) throw new RequestValidationError("invalid_request", "tools[].function.name is required.", "tools");
    tools.push({
      type: "function",
      function: {
        name,
        description: typeof fn.description === "string" ? fn.description : undefined,
        parameters: (fn.parameters && typeof fn.parameters === "object" ? fn.parameters : undefined) as Record<string, unknown> | undefined,
      },
    });
  }
  return tools.length > 0 ? tools : undefined;
}

// ─── OpenAI chat-completions surface ─────────────────────────────────────────

/**
 * Parse a POST /v1/chat/completions body into engine params.
 * Supports text parts, image_url parts (vision dispatch), assistant
 * tool_calls and tool-role results — i.e. complete multi-turn tool loops.
 */
export async function parseChatCompletions(body: unknown, model: GatewayModel): Promise<CompletionParams & { stream: boolean; requestedModel: string }> {
  const b = asRecord(body, "body");
  const requestedModel = typeof b.model === "string" ? b.model : model.id;

  if (!Array.isArray(b.messages) || b.messages.length === 0) {
    throw new RequestValidationError("invalid_request", "'messages' must be a non-empty array.", "messages");
  }

  const messages: InternalMessage[] = [];
  for (const [i, m] of b.messages.entries()) {
    const rec = asRecord(m, `messages[${i}]`);
    const role = rec.role;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool" && role !== "developer") {
      throw new RequestValidationError("invalid_request", `messages[${i}].role must be system|user|assistant|tool|developer.`, `messages[${i}].role`);
    }
    const internalRole = role === "developer" ? "system" : role;
    const msg: InternalMessage = { role: internalRole, content: "" };

    // Content: string OR content-parts array.
    if (typeof rec.content === "string") {
      msg.content = rec.content;
    } else if (Array.isArray(rec.content)) {
      const texts: string[] = [];
      for (const [j, part] of rec.content.entries()) {
        const p = asRecord(part, `messages[${i}].content[${j}]`);
        if (p.type === "text" && typeof p.text === "string") {
          texts.push(p.text);
        } else if (p.type === "image_url") {
          const imgRec = asRecord(p.image_url, `messages[${i}].content[${j}].image_url`);
          msg.images = msg.images ?? [];
          msg.images.push(await resolveImageSource(imgRec.url, `messages[${i}].content[${j}].image_url.url`));
        } else if (p.type === "image_url" && typeof p.image_url === "string") {
          // lenient: some clients send image_url as a bare string
          msg.images = msg.images ?? [];
          msg.images.push(await resolveImageSource(p.image_url, `messages[${i}].content[${j}].image_url`));
        }
        // Refusal parts and unknown part types are ignored (OpenAI-tolerant).
      }
      msg.content = texts.join("\n");
    } else if (rec.content === null || rec.content === undefined) {
      if (internalRole !== "assistant") {
        throw new RequestValidationError("invalid_request", `messages[${i}].content is required for role ${internalRole}.`, `messages[${i}].content`);
      }
    } else {
      throw new RequestValidationError("invalid_request", `messages[${i}].content must be a string or content-part array.`, `messages[${i}].content`);
    }

    // Assistant tool_calls (multi-turn tool loop continuation).
    if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) {
      const calls: InternalToolCall[] = [];
      for (const [j, tc] of rec.tool_calls.entries()) {
        const t = asRecord(tc, `messages[${i}].tool_calls[${j}]`);
        const fn = asRecord(t.function, `messages[${i}].tool_calls[${j}].function`);
        calls.push({
          id: typeof t.id === "string" && t.id ? t.id : `call_${i}_${j}`,
          name: typeof fn.name === "string" ? fn.name : "",
          arguments: typeof fn.arguments === "string" ? fn.arguments : "{}",
        });
      }
      msg.toolCalls = calls;
    }

    // Tool result message.
    if (internalRole === "tool") {
      msg.toolCallId = typeof rec.tool_call_id === "string" ? rec.tool_call_id : "";
      if (!msg.content && typeof rec.content !== "string") {
        msg.content = typeof rec.content === "object" ? JSON.stringify(rec.content) : "";
      }
    }

    messages.push(msg);
  }

  const params: CompletionParams = { messages };
  applyCommonSampling(params, b);
  const tools = parseTools(b.tools);
  if (tools) params.tools = tools;
  if (b.tool_choice !== undefined) {
    if (b.tool_choice === "auto" || b.tool_choice === "required" || b.tool_choice === "none") params.toolChoice = b.tool_choice;
    else if (b.tool_choice && typeof b.tool_choice === "object") params.toolChoice = b.tool_choice;
  }

  return { ...params, stream: b.stream === true, requestedModel };
}

// ─── Anthropic messages surface ──────────────────────────────────────────────

/**
 * Parse a POST /v1/messages body into engine params. max_tokens is required
 * per the Anthropic spec. tool_use/tool_result blocks are converted into the
 * OpenAI tool protocol so multi-turn agentic loops (Cline-style clients on
 * the Anthropic SDK) keep working end-to-end.
 */
export async function parseAnthropicMessages(body: unknown, model: GatewayModel): Promise<CompletionParams & { stream: boolean; requestedModel: string; system: string }> {
  const b = asRecord(body, "body");
  const requestedModel = typeof b.model === "string" ? b.model : model.id;

  if (typeof b.max_tokens !== "number" || !Number.isFinite(b.max_tokens) || b.max_tokens <= 0) {
    throw new RequestValidationError("invalid_request", "max_tokens: field required (Anthropic spec) — must be a positive integer.", "max_tokens");
  }

  // System: string OR [{type:"text",text}] blocks.
  let system = "";
  if (typeof b.system === "string") system = b.system;
  else if (Array.isArray(b.system)) {
    system = b.system
      .map((s) => (s && typeof s === "object" && typeof (s as { text?: unknown }).text === "string" ? (s as { text: string }).text : ""))
      .join("\n");
  }

  if (!Array.isArray(b.messages) || b.messages.length === 0) {
    throw new RequestValidationError("invalid_request", "'messages' must be a non-empty array.", "messages");
  }

  const messages: InternalMessage[] = [];
  if (system.trim()) messages.push({ role: "system", content: system });

  for (const [i, m] of b.messages.entries()) {
    const rec = asRecord(m, `messages[${i}]`);
    const role = rec.role;
    if (role !== "user" && role !== "assistant") {
      throw new RequestValidationError("invalid_request", `messages[${i}].role must be 'user' or 'assistant' (Anthropic spec).`, `messages[${i}].role`);
    }

    // Content: string OR typed blocks.
    if (typeof rec.content === "string") {
      messages.push({ role, content: rec.content });
      continue;
    }
    if (!Array.isArray(rec.content)) {
      throw new RequestValidationError("invalid_request", `messages[${i}].content must be a string or block array.`, `messages[${i}].content`);
    }

    const texts: string[] = [];
    const toolCalls: InternalToolCall[] = [];
    interface PendingToolResult { toolCallId: string; content: string }
    const toolResults: PendingToolResult[] = [];
    const images: string[] = [];

    for (const [j, blockRaw] of rec.content.entries()) {
      const block = asRecord(blockRaw, `messages[${i}].content[${j}]`);
      switch (block.type) {
        case "text":
          if (typeof block.text === "string") texts.push(block.text);
          break;
        case "image": {
          const source = asRecord(block.source, `messages[${i}].content[${j}].source`);
          if (source.type === "base64") {
            const media = typeof source.media_type === "string" ? source.media_type : "image/png";
            const data = typeof source.data === "string" ? source.data : "";
            images.push(`data:${media};base64,${data}`);
          } else if (source.type === "url") {
            images.push(await resolveImageSource(source.url, `messages[${i}].content[${j}].source.url`));
          } else {
            throw new RequestValidationError("invalid_request", `messages[${i}].content[${j}].source.type must be 'base64' or 'url'.`, `messages[${i}].content[${j}].source.type`);
          }
          break;
        }
        case "tool_use":
          toolCalls.push({
            id: typeof block.id === "string" && block.id ? block.id : `toolu_${i}_${j}`,
            name: typeof block.name === "string" ? block.name : "",
            arguments: block.input && typeof block.input === "object" ? JSON.stringify(block.input) : "{}",
          });
          break;
        case "tool_result": {
          const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          let content = "";
          if (typeof block.content === "string") content = block.content;
          else if (Array.isArray(block.content)) {
            content = block.content
              .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
              .join("\n");
          }
          toolResults.push({ toolCallId: id, content });
          break;
        }
        case "document":
        case "thinking":
          // Not representable on the text engine — tolerated and skipped.
          break;
        default:
          throw new RequestValidationError("invalid_request", `messages[${i}].content[${j}] has unsupported block type '${String(block.type)}'.`, `messages[${i}].content[${j}].type`);
      }
    }

    // Emit the blocks in protocol order: assistant tool_use first…
    if (role === "assistant" && (texts.length > 0 || toolCalls.length > 0 || images.length > 0)) {
      messages.push({ role, content: texts.join("\n"), toolCalls: toolCalls.length > 0 ? toolCalls : undefined, images: images.length > 0 ? images : undefined });
    } else if (role === "assistant") {
      messages.push({ role, content: "" });
    }
    // …then user tool_results as tool-role messages (OpenAI protocol).
    for (const tr of toolResults) {
      messages.push({ role: "tool", toolCallId: tr.toolCallId, content: tr.content });
    }
    if (role === "user" && texts.length === 0 && toolResults.length === 0 && images.length === 0) {
      throw new RequestValidationError("invalid_request", `messages[${i}] (user) contains no content blocks.`, `messages[${i}].content`);
    }
    if (role === "user" && (texts.length > 0 || images.length > 0)) {
      // Merge trailing text/image after tool results into one user message.
      messages.push({ role: "user", content: texts.join("\n"), images: images.length > 0 ? images : undefined });
    }
  }

  const params: CompletionParams = { messages, maxTokens: clampNumber(b.max_tokens, 1, 32_768) };
  params.temperature = clampNumber(b.temperature, 0, 1);
  params.topP = clampNumber(b.top_p, 0.0001, 1);
  if (Array.isArray(b.stop_sequences)) params.stop = b.stop_sequences.filter((s): s is string => typeof s === "string");

  const tools = parseAnthropicTools(b.tools);
  if (tools) params.tools = tools;
  if (b.tool_choice && typeof b.tool_choice === "object") {
    const tc = asRecord(b.tool_choice, "tool_choice");
    if (tc.type === "auto") params.toolChoice = "auto";
    else if (tc.type === "any") params.toolChoice = "required";
    else if (tc.type === "tool" && typeof tc.name === "string") {
      params.toolChoice = { type: "function", function: { name: tc.name } };
    }
  }

  return { ...params, stream: b.stream === true, requestedModel, system };
}

/** Anthropic tool schema ({name, description, input_schema}) → OpenAI format. */
function parseAnthropicTools(v: unknown): InternalTool[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new RequestValidationError("invalid_request", "tools must be an array.", "tools");
  const tools: InternalTool[] = [];
  for (const t of v) {
    const rec = asRecord(t, "tools[]");
    const name = typeof rec.name === "string" ? rec.name : "";
    if (!name) throw new RequestValidationError("invalid_request", "tools[].name is required.", "tools");
    tools.push({
      type: "function",
      function: {
        name,
        description: typeof rec.description === "string" ? rec.description : undefined,
        parameters: (rec.input_schema && typeof rec.input_schema === "object" ? rec.input_schema : undefined) as Record<string, unknown> | undefined,
      },
    });
  }
  return tools.length > 0 ? tools : undefined;
}

// ─── OpenAI Responses surface ────────────────────────────────────────────────

/**
 * Parse a POST /v1/responses body into engine params. `input` accepts a bare
 * string or an item list (message items with input_text/output_text parts,
 * function_call items → assistant tool_calls, function_call_output items →
 * tool results). `instructions` becomes the system prompt.
 */
export async function parseResponsesBody(body: unknown, model: GatewayModel): Promise<CompletionParams & { stream: boolean; requestedModel: string; instructions: string }> {
  const b = asRecord(body, "body");
  const requestedModel = typeof b.model === "string" ? b.model : model.id;
  const instructions = typeof b.instructions === "string" ? b.instructions : "";

  const messages: InternalMessage[] = [];
  if (instructions.trim()) messages.push({ role: "system", content: instructions });

  if (typeof b.input === "string") {
    messages.push({ role: "user", content: b.input });
  } else if (Array.isArray(b.input)) {
    for (const [i, itemRaw] of b.input.entries()) {
      // Item may be {type:"message", role, content} — type is optional in practice.
      const item = asRecord(itemRaw, `input[${i}]`);
      const itemType = typeof item.type === "string" ? item.type : "message";

      if (itemType === "message") {
        const role = item.role;
        if (role !== "user" && role !== "assistant" && role !== "system" && role !== "developer") {
          throw new RequestValidationError("invalid_request", `input[${i}].role must be user|assistant|system|developer.`, `input[${i}].role`);
        }
        const internalRole = role === "developer" ? "system" : role;
        const texts: string[] = [];
        const images: string[] = [];
        if (typeof item.content === "string") {
          texts.push(item.content);
        } else if (Array.isArray(item.content)) {
          for (const [j, partRaw] of item.content.entries()) {
            const part = asRecord(partRaw, `input[${i}].content[${j}]`);
            if (part.type === "input_text" && typeof part.text === "string") texts.push(part.text);
            else if (part.type === "output_text" && typeof part.text === "string") texts.push(part.text);
            else if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
            else if (part.type === "input_image") {
              const url = typeof part.image_url === "string" ? part.image_url : (part.image_url as { url?: unknown } | undefined)?.url;
              images.push(await resolveImageSource(url, `input[${i}].content[${j}].image_url`));
            } else if (part.type === "input_file" || part.type === "input_audio") {
              throw new RequestValidationError("invalid_request", `input[${i}].content[${j}]: ${String(part.type)} parts are not supported by this engine.`, `input[${i}].content[${j}].type`);
            }
          }
        }
        messages.push({ role: internalRole, content: texts.join("\n"), images: images.length > 0 ? images : undefined });
      } else if (itemType === "function_call") {
        // Assistant tool call item.
        messages.push({
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: typeof item.call_id === "string" && item.call_id ? item.call_id : typeof item.id === "string" ? item.id : `call_${i}`,
              name: typeof item.name === "string" ? item.name : "",
              arguments: typeof item.arguments === "string" ? item.arguments : "{}",
            },
          ],
        });
      } else if (itemType === "function_call_output") {
        messages.push({
          role: "tool",
          toolCallId: typeof item.call_id === "string" ? item.call_id : "",
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
        });
      } else if (itemType === "item_reference") {
        throw new RequestValidationError("invalid_request", "input[]: item_reference requires server-side conversation state; send full items instead.", `input[${i}].type`);
      } else {
        throw new RequestValidationError("invalid_request", `input[${i}] has unsupported item type '${itemType}'.`, `input[${i}].type`);
      }
    }
  } else if (b.input !== undefined) {
    throw new RequestValidationError("invalid_request", "input must be a string or an item array.", "input");
  }

  if (messages.length === 0) {
    throw new RequestValidationError("invalid_request", "input: field required — provide a string or a non-empty item array.", "input");
  }

  const params: CompletionParams = { messages };
  applyCommonSampling(params, b);
  if (typeof b.max_output_tokens === "number") params.maxTokens = clampNumber(b.max_output_tokens, 1, 32_768);
  const tools = parseTools(b.tools);
  if (tools) params.tools = tools;
  if (b.tool_choice !== undefined && (b.tool_choice === "auto" || b.tool_choice === "required" || b.tool_choice === "none")) {
    params.toolChoice = b.tool_choice;
  }

  return { ...params, stream: b.stream === true, requestedModel, instructions };
}

// ─── BYOK AI gateway: upstream inference engine ────────────────────────────
// Wraps the OpenProxy OpenAI-compatible HTTP API behind a normalized interface
// used by every /v1/* provider surface and the console's workflow engine:
//   • non-streaming completions — OpenAI chat.completion shape with usage
//   • streaming completions — SSE of chat.completion.chunk + `data: [DONE]`
//   • native OpenAI function-calling — `tools`/`tool_choice` in, `tool_calls`
//     out (finish_reason "tool_calls"), streamed as delta.tool_calls fragments
//   • vision via image_url data-URI parts routed to OPENPROXY_VISION_MODEL
// Each provider route re-emits engine output in its own wire format
// (OpenAI chat / Anthropic messages / OpenAI Responses).

/** Role set of the normalized transcript (tool roles included for loops). */
export type InternalRole = "system" | "user" | "assistant" | "tool";

export interface InternalToolCall {
  id: string;
  name: string;
  arguments: string; // JSON object string
}

export interface InternalMessage {
  role: InternalRole;
  /** Text content ("" when a pure tool_call message). */
  content: string;
  /** Assistant-issued tool calls (OpenAI protocol). */
  toolCalls?: InternalToolCall[];
  /** For role:"tool" — the assistant tool_call id this result answers. */
  toolCallId?: string;
  /** Image data-URIs attached to this message (routes vision dispatch). */
  images?: string[];
}

export interface UpstreamUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface UpstreamToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface UpstreamCompletion {
  /** Raw upstream completion id (echoed into provider-specific response ids). */
  id: string;
  /** Engine-reported model id (e.g. "auto" / "fast"). */
  engineModel: string;
  /** Assistant text content (may be "" when the turn is pure tool-calls). */
  content: string;
  /** OpenAI finish_reason ("stop" | "length" | "tool_calls" | …). */
  finishReason: string;
  usage: UpstreamUsage;
  /** Issued tool calls when the engine decided to call tools. */
  toolCalls: UpstreamToolCall[] | null;
}

export type UpstreamStreamEvent =
  | { type: "delta"; text: string }
  | { type: "tool_delta"; index: number; id?: string; name?: string; argsFragment: string }
  | { type: "done"; id: string; engineModel: string; finishReason: string; usage: UpstreamUsage | null };

/** Tool schema as accepted by the engine (OpenAI function-tool format). */
export interface InternalTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface CompletionParams {
  /** Normalized transcript; the last turn must be user/tool (validated by routes). */
  messages: InternalMessage[];
  /** Resolved OpenProxy model id; defaults to OPENPROXY_MODEL / "auto". */
  model?: string;
  /** When present → tool-calling path. */
  tools?: InternalTool[];
  /** OpenAI tool_choice: "auto" | "required" | {type:"function",function:{name}}. */
  toolChoice?: unknown;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
}

/** Bounded retry policy for transient upstream failures. */
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 700;

function openProxyBase(): string {
  return (process.env.OPENPROXY_BASE_URL ?? "https://free.zero-api.dev/v1").replace(/\/+$/, "");
}

function textModel(): string {
  return process.env.OPENPROXY_MODEL?.trim() || "auto";
}

function visionModel(): string {
  return process.env.OPENPROXY_VISION_MODEL?.trim() || "auto";
}

function upstreamHeaders(): Record<string, string> {
  const apiKey = process.env.OPENPROXY_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENPROXY_API_KEY is not configured — set it in the environment before using AI features");
  }
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
}

// ─── Body building ───────────────────────────────────────────────────────────

/** True when any message carries images → the whole call must use vision dispatch. */
export function needsVision(messages: InternalMessage[]): boolean {
  return messages.some((m) => Array.isArray(m.images) && m.images.length > 0);
}

/**
 * Convert the normalized transcript into OpenAI multimodal messages.
 * Tool plumbing has no vision representation, so tool results are flattened
 * into user text (documented conversion, only relevant when a tool result
 * carries an image — rare and best-effort by design).
 */
function toVisionMessages(messages: InternalMessage[]) {
  const out: Array<{
    role: "system" | "user" | "assistant";
    content: string | Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    >;
  }> = [];
  for (const m of messages) {
    const role: "system" | "user" | "assistant" = m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user";
    let text = m.content;
    if (m.role === "tool" && m.toolCallId) {
      text = `[tool result for ${m.toolCallId}] ${m.content}`;
    }
    if (m.toolCalls && m.toolCalls.length > 0) {
      text += (text ? "\n" : "") + `[issued tool calls: ${m.toolCalls.map((t) => `${t.name}(${t.arguments})`).join("; ")}]`;
    }
    const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
    if (text.trim()) parts.push({ type: "text", text });
    for (const img of m.images ?? []) parts.push({ type: "image_url", image_url: { url: img } });
    if (parts.length === 0) continue;
    out.push({ role, content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts });
  }
  return out;
}

/** Build the OpenAI-compatible request body for the text path. */
function buildTextBody(params: CompletionParams, stream: boolean) {
  const body: Record<string, unknown> = {
    model: params.model?.trim() || textModel(),
    messages: params.messages.map((m) => {
      const wire: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        wire.tool_calls = m.toolCalls.map((t) => ({
          id: t.id,
          type: "function",
          function: { name: t.name, arguments: t.arguments },
        }));
        if (!wire.content) wire.content = null;
      }
      if (m.role === "tool") {
        wire.tool_call_id = m.toolCallId ?? "";
      }
      return wire;
    }),
    stream,
  };
  if (params.tools && params.tools.length > 0) body.tools = params.tools;
  if (params.toolChoice !== undefined && params.tools && params.tools.length > 0) body.tool_choice = params.toolChoice;
  applySampling(body, params);
  return body;
}

/** Build the OpenAI-compatible request body for the vision path. */
function buildVisionBody(params: CompletionParams, stream: boolean) {
  const body: Record<string, unknown> = {
    model: visionModel(),
    messages: toVisionMessages(params.messages),
    stream,
  };
  applySampling(body, params);
  return body;
}

/** Clamp + apply sampling controls onto a request body. */
function applySampling(body: Record<string, unknown>, params: CompletionParams) {
  if (typeof params.temperature === "number" && Number.isFinite(params.temperature)) {
    body.temperature = Math.min(2, Math.max(0, params.temperature));
  }
  if (typeof params.topP === "number" && Number.isFinite(params.topP)) {
    body.top_p = Math.min(1, Math.max(0.0001, params.topP));
  }
  if (typeof params.maxTokens === "number" && Number.isFinite(params.maxTokens) && params.maxTokens > 0) {
    body.max_tokens = Math.floor(params.maxTokens);
  }
  if (Array.isArray(params.stop) && params.stop.length > 0) {
    body.stop = params.stop.filter((s) => typeof s === "string" && s.length > 0).slice(0, 4);
  }
}

// ─── Raw payload extraction ──────────────────────────────────────────────────

interface RawToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}
interface RawCompletionChoice {
  message?: { content?: unknown; role?: string; tool_calls?: RawToolCall[] };
  finish_reason?: string | null;
}
interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}
interface RawCompletion {
  id?: string;
  model?: string;
  choices?: RawCompletionChoice[];
  usage?: RawUsage | null;
}

/** Defensive extraction of assistant text from an unknown-but-OpenAI-ish payload. */
function extractContent(raw: RawCompletion): string {
  const c = raw?.choices?.[0]?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (typeof p === "string" ? p : typeof (p as { text?: unknown })?.text === "string" ? (p as { text: string }).text : ""))
      .join("");
  }
  return "";
}

/** Defensive extraction of tool_calls from a completion payload. */
function extractToolCalls(raw: RawCompletion): UpstreamToolCall[] | null {
  const tcs = raw?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(tcs) || tcs.length === 0) return null;
  return tcs.map((tc, i) => ({
    id: typeof tc?.id === "string" && tc.id ? tc.id : `call_${i}_${Date.now().toString(36)}`,
    name: typeof tc?.function?.name === "string" ? tc.function.name : "",
    arguments: typeof tc?.function?.arguments === "string" ? tc.function.arguments : "{}",
  }));
}

function normalizeUsage(raw: RawCompletion, params: CompletionParams, content: string): UpstreamUsage {
  const usage: UpstreamUsage = {
    promptTokens: raw?.usage?.prompt_tokens ?? 0,
    completionTokens: raw?.usage?.completion_tokens ?? 0,
    totalTokens: raw?.usage?.total_tokens ?? 0,
  };
  if (usage.totalTokens === 0) {
    usage.promptTokens = estimateTokens(params.messages.map((m) => m.content).join("\n"));
    usage.completionTokens = estimateTokens(content);
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
  }
  return usage;
}

class UpstreamHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "UpstreamHttpError";
    this.status = status;
  }
}

async function postChat(body: Record<string, unknown>, stream: boolean, timeoutMs: number): Promise<Response> {
  const res = await fetch(`${openProxyBase()}/chat/completions`, {
    method: "POST",
    headers: upstreamHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new UpstreamHttpError(res.status, `OpenProxy ${res.status}: ${text.slice(0, 400)}`);
  }
  return res;
}

function isRetryable(err: unknown): boolean {
  if (err instanceof UpstreamHttpError) return err.status === 429 || err.status >= 500;
  return true;
}

// ─── Non-streaming completion ────────────────────────────────────────────────

/**
 * Run a non-streaming completion (vision path selected automatically when any
 * message carries images). Bounded retries cover transport/5xx-style
 * failures; provider-level validation is the route's responsibility.
 */
export async function upstreamComplete(params: CompletionParams): Promise<UpstreamCompletion> {
  const vision = needsVision(params.messages);
  const body = vision ? buildVisionBody(params, false) : buildTextBody(params, false);
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await postChat(body, false, 120_000);
      const raw = (await res.json()) as RawCompletion;
      const content = extractContent(raw);
      return {
        id: typeof raw?.id === "string" && raw.id ? raw.id : `up-${Date.now().toString(36)}`,
        engineModel: typeof raw?.model === "string" && raw.model ? raw.model : String(body.model ?? "auto"),
        content,
        finishReason: raw?.choices?.[0]?.finish_reason ?? (content ? "stop" : "length"),
        usage: normalizeUsage(raw, params, content),
        toolCalls: extractToolCalls(raw),
      };
    } catch (err) {
      lastError = err;
      if (attempt < MAX_ATTEMPTS && isRetryable(err)) {
        await new Promise((r) => setTimeout(r, RETRY_BASE_DELAY_MS * attempt));
        continue;
      }
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Upstream completion failed");
}

// ─── Streaming completion ────────────────────────────────────────────────────

/**
 * Start a streaming completion. Returns a `ReadableStream` of normalized
 * events: `delta` for text fragments, `tool_delta` for streamed function-call
 * fragments, and exactly one terminal `done` carrying id/model/finish_reason
 * and engine usage when reported. Upstream SSE framing is fully consumed here.
 */
export async function upstreamStream(params: CompletionParams): Promise<ReadableStream<UpstreamStreamEvent>> {
  const vision = needsVision(params.messages);
  const body = vision ? buildVisionBody(params, true) : buildTextBody(params, true);
  const res = await postChat(body, true, 180_000);
  const upstream = res.body;

  if (!upstream) {
    throw new Error("OpenProxy returned an empty streaming body");
  }

  let buffer = "";
  const result: { id: string; engineModel: string; finishReason: string; usage: UpstreamUsage | null } = {
    id: "",
    engineModel: String(body.model ?? "auto"),
    finishReason: "",
    usage: null,
  };
  type TSCtl = TransformStreamDefaultController<UpstreamStreamEvent>;

  return upstream.pipeThrough(
    new TransformStream<Uint8Array, UpstreamStreamEvent>({
      transform(chunk, controller: TSCtl) {
        buffer += new TextDecoder().decode(chunk, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          handleSseLine(line, controller, result);
        }
      },
      flush(controller: TSCtl) {
        if (buffer.length > 0) handleSseLine(buffer.replace(/\r$/, ""), controller, result);
        if (!result.id) result.id = `up-${Date.now().toString(36)}`;
        if (!result.engineModel) result.engineModel = String(body.model ?? "auto");
        if (!result.finishReason) result.finishReason = "stop";
        controller.enqueue({ type: "done", ...result });
      },
    }),
  );
}

/**
 * Parse one SSE line and route its payload into the normalized stream.
 * `result` is the per-request accumulator owned by the upstreamStream closure.
 */
function handleSseLine(
  line: string,
  controller: TransformStreamDefaultController<UpstreamStreamEvent>,
  result: { id: string; engineModel: string; finishReason: string; usage: UpstreamUsage | null },
) {
  if (!line.startsWith("data:")) return;
  const payload = line.slice(5).trim();
  if (!payload) return;
  if (payload === "[DONE]") return;
  try {
    const chunk = JSON.parse(payload) as {
      id?: string;
      model?: string;
      choices?: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: RawUsage | null;
    };
    if (typeof chunk.id === "string" && chunk.id) result.id = chunk.id;
    if (typeof chunk.model === "string" && chunk.model) result.engineModel = chunk.model;
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (delta) {
      if (typeof delta.content === "string" && delta.content.length > 0) {
        controller.enqueue({ type: "delta", text: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === "number" ? tc.index : 0;
          const name = typeof tc.function?.name === "string" ? tc.function.name : undefined;
          const args = typeof tc.function?.arguments === "string" ? tc.function.arguments : "";
          const id = typeof tc.id === "string" ? tc.id : undefined;
          if (id || name || args) {
            controller.enqueue({ type: "tool_delta", index, id, name, argsFragment: args });
          }
        }
      }
    }
    const fr = choice?.finish_reason;
    if (typeof fr === "string" && fr) result.finishReason = fr;
    if (chunk.usage) {
      result.usage = {
        promptTokens: chunk.usage.prompt_tokens ?? 0,
        completionTokens: chunk.usage.completion_tokens ?? 0,
        totalTokens: chunk.usage.total_tokens ?? 0,
      };
    }
  } catch {
    // A malformed keep-alive fragment must never kill the stream — skip it.
  }
}

// ─── Deterministic token estimation ─────────────────────────────────────────

/**
 * Estimate the token count of a text the way modern BPE tokenizers behave
 * statistically, using a fully deterministic algorithm:
 *   • CJK ideographs ≈ 1 token per character
 *   • digit runs chunked every 3 characters
 *   • words ≈ ceil(wordChars / 4) tokens
 *   • punctuation/symbols ≈ 1 token each
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  const cjkMatches = text.match(/[\u3000-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/g);
  tokens += cjkMatches ? cjkMatches.length : 0;

  const rest = text.replace(/[\u3000-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/g, " ");
  const pieces = rest.match(/[A-Za-z0-9]+|[^\sA-Za-z0-9]/g);
  if (pieces) {
    for (const piece of pieces) {
      if (/^[A-Za-z0-9]+$/.test(piece)) {
        if (/^[0-9]+$/.test(piece)) {
          tokens += Math.max(1, Math.ceil(piece.length / 3));
        } else {
          tokens += Math.max(1, Math.ceil(piece.length / 4));
        }
      } else {
        tokens += 1;
      }
    }
  }
  return tokens;
}

/** Serialize a full conversation (messages + tool schemas) for token counting. */
export function estimateConversationTokens(messages: InternalMessage[], tools?: InternalTool[]): number {
  let text = messages
    .map((m) => {
      let s = `${m.role}: ${m.content}`;
      for (const tc of m.toolCalls ?? []) s += `\n[tool_call ${tc.id}] ${tc.name}(${tc.arguments})`;
      if (m.toolCallId) s += `\n[answers ${m.toolCallId}]`;
      return s;
    })
    .join("\n");
  if (tools && tools.length > 0) text += `\ntools: ${JSON.stringify(tools)}`;
  return estimateTokens(text);
}

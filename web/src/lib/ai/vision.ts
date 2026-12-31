// ─── OpenProxy vision completion (OpenAI-compatible multimodal) ─────────────
// Used by the AI Device Pilot: one screenshot + strict JSON contract in, one
// assistant reply out. Routed through OPENPROXY_VISION_MODEL (default "auto").

export interface VisionCompletionOptions {
  system: string;
  userText: string;
  imageDataUri: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxTokens?: number;
  temperature?: number;
}

function openProxyBase(): string {
  return (process.env.OPENPROXY_BASE_URL ?? "https://free.zero-api.dev/v1").replace(/\/+$/, "");
}

/** Run one multimodal completion and return the assistant text. */
export async function visionComplete(opts: VisionCompletionOptions): Promise<string> {
  const apiKey = process.env.OPENPROXY_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENPROXY_API_KEY is not configured — set it in the environment");
  const model = process.env.OPENPROXY_VISION_MODEL?.trim() || "auto";
  const res = await fetch(`${openProxyBase()}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: opts.system },
        {
          role: "user",
          content: [
            { type: "text", text: opts.userText },
            { type: "image_url", image_url: { url: opts.imageDataUri } },
          ],
        },
      ],
      max_tokens: opts.maxTokens ?? 1024,
      temperature: opts.temperature ?? 0.1,
    }),
    signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 90_000),
    cache: "no-store",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OpenProxy vision ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => p.text ?? "").join("");
  return "";
}

// POST /api/templates/[templateId]/chat — AI-chat template customization.
// The user describes changes in natural language; the model returns a
// structured patch over the template DSL which is validated server-side and
// persisted. This is one of the two customization surfaces (the other being
// the visual editor). All inference is genuine — the reply takes as long as
// the model takes.

import { NextRequest, NextResponse } from "next/server";
import { upstreamComplete } from "@/lib/ai/upstream";
import type { InternalMessage } from "@/lib/ai/upstream";
import { applyTemplatePatch, getTemplate } from "@/lib/templates/store";
import { CAPABILITY_META, STEP_KIND_META } from "@/lib/templates/types";

interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

const SYSTEM_PROMPT = `You customize workflow templates for the Shadow APK Gateway console.

A template = { name, description, paramsSchema, defaultParams, steps, capabilities }.
steps is an ordered array; each step: { key, name, kind, description?, config, retry?, fallback?, timeoutMs?, humanize?, enabled? }.

Valid step kinds:
${Object.entries(STEP_KIND_META).map(([k, v]) => `- ${k}: ${v.summary} (default timeout ${Math.round(v.defaultTimeoutMs / 1000)}s)`).join("\n")}

Common step config keys (interpolate {paramKey} placeholders where useful):
- open_app: { appParam, readyProbe }
- navigate: { target, modeParam?, scope?, symbolParam?, routeParam?, dateWindowParam?, queryParam? }
- login: { method:"credentials", cacheKey }
- type_text: { textParam } or { textFromStep: "ai.draft_text" } or { mode:"form_fill", dataParam } or { mode:"checkout_details", expressParam }
- attach_file: { pathParam, optional:true }
- send: { probe } or { action:"add_to_cart"|"place_order"|"regenerate", probe }
- screenshot: { as }
- wait_ai_response: { promptParam, stallTimeoutParam, timeoutParamMin, contextTurns? }
- ai_generate: { system, contextFields: string[], jsonMode:true, topicParam?/toneParam?/maxCharsParam?/goalParam?/focusParam? }
- extract_response: { source:"device_probe", probe, fields?, as } or { source:"last_ai_response", schema, as }
- monitor: { probe, pollEveryParam, budgetMinParam, minIntervalMs, maxIntervalMs, check:{kind:"expr",expression,nearMissSignal?}|{kind:"hybrid",quickMatch:{senderParam,subjectContainsParam},confirm}, onTick? }
- shell: { commandParam } or { command, timeoutParamSec }
- wait: { secondsParam } or { seconds }
- condition: { expr, onTrue:"continue"|"skip_next"|"llm_review_then_fix"|"run_shell_and_reanalyze"|"goto", onFalse: same, gotoStep?, waitBeforeGotoParam? }
- alarm: { label, delayParamSec?|delaySec?, severity }
- emit_api: { payload, urlParam, retries }

Valid capability keys: ${CAPABILITY_META.map((c) => c.key).join(", ")} (booleans).
paramsSchema entries: { key, label, type: "string"|"text"|"number"|"boolean"|"select"|"secret", default?, help?, options?, required?, placeholder? }.

RULES:
1. Reply with STRICT JSON only: {"reply": string, "patch": {...} | null}.
   The patch may contain any of: name, description, paramsSchema, defaultParams, steps, capabilities.
   When steps is patched you must return the COMPLETE new steps array (all steps, with your edits applied).
2. Preserve step keys unless the user asks to add/remove steps. Keep steps valid per the kind reference above.
3. Never invent step kinds or capability keys. Never remove emit/alarm safety steps unless asked.
4. "reply" is a friendly 1-4 sentence explanation of exactly what you changed (or why you refused).
5. If the request is unclear or unsafe, return patch: null and explain in "reply".`;

export async function POST(req: NextRequest, { params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  try {
    const body = (await req.json()) as { message?: string; history?: ChatTurn[] };
    const message = String(body.message ?? "").trim();
    if (!message) return NextResponse.json({ error: "message_required" }, { status: 400 });
    if (message.length > 4000) return NextResponse.json({ error: "message_too_long" }, { status: 413 });

    const template = await getTemplate(templateId);
    if (!template) return NextResponse.json({ error: "template_not_found" }, { status: 404 });

    const history = (Array.isArray(body.history) ? body.history : [])
      .filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.content === "string")
      .slice(-8)
      .map((t) => ({ role: t.role, content: t.content.slice(0, 2000) }) as InternalMessage);

    const messages: InternalMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "system", content: `CURRENT TEMPLATE STATE:\n${JSON.stringify({ name: template.name, description: template.description, paramsSchema: template.paramsSchema, defaultParams: template.defaultParams, steps: template.steps, capabilities: template.capabilities })}` },
      ...history,
      { role: "user", content: message },
    ];

    const completion = await upstreamComplete({ messages, temperature: 0.3, maxTokens: 4096 });
    const parsed = extractJson(completion.content) as { reply?: string; patch?: Record<string, unknown> | null } | null;

    if (!parsed || typeof parsed.reply !== "string") {
      // Model answered off-protocol: return its text as the reply with no patch.
      return NextResponse.json({ ok: true, reply: completion.content.slice(0, 2000), applied: false, errors: ["model reply was not structured JSON; nothing changed"], template });
    }

    let applied = false;
    let errors: string[] = [];
    if (parsed.patch && typeof parsed.patch === "object") {
      const result = await applyTemplatePatch(template.id, {
        name: parsed.patch.name !== undefined ? String(parsed.patch.name) : undefined,
        description: parsed.patch.description !== undefined ? String(parsed.patch.description) : undefined,
        paramsSchema: parsed.patch.paramsSchema,
        defaultParams: parsed.patch.defaultParams,
        steps: parsed.patch.steps,
        capabilities: parsed.patch.capabilities,
      });
      applied = result.ok;
      errors = result.errors;
    }

    const updated = await getTemplate(template.id);
    return NextResponse.json({ ok: true, reply: parsed.reply, applied, errors, template: updated });
  } catch (err) {
    return NextResponse.json({ error: "chat_failed", detail: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

/** Pull the first JSON object out of a (possibly fenced) model reply. */
function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

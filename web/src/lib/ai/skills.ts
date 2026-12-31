// ─── Compiled runtime skills on the /v1 surface ─────────────────────────────
// The Python gateway compiles apk2skill runtime skills (SKILL.md + skill.json).
// They are exposed alongside the OpenProxy LLM models on /v1/models and routed
// through /v1/chat/completions when the requested model id matches a skill.

import { gatewayFetch } from "@/lib/gateway";

export interface SkillModel {
  id: string;
  displayName: string;
  packageName: string;
  capabilities: string[];
}

interface RawSkill {
  skill_id?: string;
  display_name?: string;
  package_name?: string;
  capabilities?: string[];
}

/** Fetch compiled runtime skills from the Python gateway (best-effort). */
export async function loadSkillModels(): Promise<SkillModel[]> {
  try {
    const res = await gatewayFetch("/skills", { timeoutMs: 5_000 });
    if (!res.ok) return [];
    const list = (await res.json()) as RawSkill[];
    if (!Array.isArray(list)) return [];
    return list
      .filter((s) => typeof s.skill_id === "string" && s.skill_id.length > 0)
      .map((s) => ({
        id: s.skill_id as string,
        displayName: s.display_name || (s.skill_id as string),
        packageName: s.package_name || "",
        capabilities: Array.isArray(s.capabilities) ? s.capabilities : [],
      }));
  } catch {
    return [];
  }
}

/** True when the requested model id (or its `skill:submodel` prefix) is a skill. */
export async function isSkillModel(modelId: string): Promise<boolean> {
  const base = modelId.split(":")[0];
  const skills = await loadSkillModels();
  return skills.some((s) => s.id === modelId || s.id === base);
}

/** Forward a chat-completions request to the Python skill runtime. */
export async function proxySkillChat(body: unknown): Promise<Response> {
  const res = await gatewayFetch("/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify(body),
    timeoutMs: 180_000,
  });
  const headers = new Headers();
  const contentType = res.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  headers.set("cache-control", "no-store");
  return new Response(res.body, { status: res.status, headers });
}

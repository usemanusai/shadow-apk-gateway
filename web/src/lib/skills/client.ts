// ─── Runtime skills client (browser) ────────────────────────────────────────
// Reads compiled apk2skill runtime skills from the console API, downloads the
// SKILL.md / skill.json artifacts, runs static or dynamic verification and
// fetches the apk2skill MCP server setup payload.

import type { SkillDTO, SkillMcpDTO, SkillVerificationDTO } from "@/lib/types";

export function skillMarkdownUrl(skillId: string): string {
  return `/api/skills/${encodeURIComponent(skillId)}/skill.md`;
}

export function skillJsonUrl(skillId: string): string {
  return `/api/skills/${encodeURIComponent(skillId)}`;
}

export function skillMcpUrl(skillId: string, deviceSerial?: string): string {
  const base = `/api/skills/${encodeURIComponent(skillId)}/mcp`;
  return deviceSerial?.trim() ? `${base}?device_serial=${encodeURIComponent(deviceSerial.trim())}` : base;
}

export function appSkillMarkdownUrl(appId: string): string {
  return `/api/apps/${encodeURIComponent(appId)}/skill.md`;
}

async function readError(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const detail = body.detail ?? body.error ?? fallback;
  return typeof detail === "string" ? detail : JSON.stringify(detail);
}

export async function fetchSkills(): Promise<SkillDTO[]> {
  const res = await fetch("/api/skills", { cache: "no-store" });
  if (!res.ok) throw new Error(await readError(res, `Skills request failed (${res.status})`));
  const body = (await res.json()) as SkillDTO[];
  return Array.isArray(body) ? body : [];
}

export async function fetchSkill(skillId: string): Promise<Record<string, unknown>> {
  const res = await fetch(skillJsonUrl(skillId), { cache: "no-store" });
  if (!res.ok) throw new Error(await readError(res, `Skill request failed (${res.status})`));
  return (await res.json()) as Record<string, unknown>;
}

export async function fetchSkillMarkdown(skillId: string): Promise<string> {
  const res = await fetch(skillMarkdownUrl(skillId), { cache: "no-store" });
  if (!res.ok) throw new Error(await readError(res, `SKILL.md request failed (${res.status})`));
  return res.text();
}

export async function fetchSkillMcp(skillId: string, deviceSerial?: string): Promise<SkillMcpDTO> {
  const res = await fetch(skillMcpUrl(skillId, deviceSerial), { cache: "no-store" });
  if (!res.ok) throw new Error(await readError(res, `MCP setup request failed (${res.status})`));
  return (await res.json()) as SkillMcpDTO;
}

export async function verifySkill(
  skillId: string,
  options: { staticOnly?: boolean; deviceSerial?: string } = {},
): Promise<SkillVerificationDTO> {
  const res = await fetch(`/api/skills/${encodeURIComponent(skillId)}/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      static_only: options.staticOnly ?? true,
      device_serial: options.deviceSerial?.trim() || undefined,
    }),
  });
  if (!res.ok) throw new Error(await readError(res, `Skill verification failed (${res.status})`));
  return (await res.json()) as SkillVerificationDTO;
}

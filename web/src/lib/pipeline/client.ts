// ─── Pipeline client (browser) ──────────────────────────────────────────────
// Talks to the console API's /api/jobs surface, which forwards to the Python
// gateway's real JobManager. Uploads the APK as multipart form data, exposes
// the browser-compatible result payload, the captured log, the ZIP artifact
// and the per-job Server-Sent Events stream.

import type { JobDTO } from "@/lib/types";

export type PipelineProfile = "api" | "uichat" | "both";

export interface PipelineSubmitOptions {
  profile: PipelineProfile;
  skipDynamic: boolean;
  skipReview: boolean;
  deviceSerial?: string;
  visionModel?: string;
  webhookUrl?: string;
}

export interface JobResultDTO extends Omit<JobDTO, "status"> {
  status: "queued" | "processing" | "completed" | "failed";
  error_code?: string | null;
  error_message?: string | null;
  output_kind?: string | null;
  output_name?: string | null;
  verification?: {
    skillPath?: string | null;
    catalogPath?: string | null;
    openapiPath?: string | null;
    verifiedDynamically?: boolean;
  };
}

export interface JobEvent {
  event: string;
  data: unknown;
}

export function jobResultUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/result`;
}

export function jobLogUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/log`;
}

export function jobArtifactUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/artifact`;
}

export function jobArtifactFileUrl(jobId: string, relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, "");
  const encoded = clean.split("/").map(encodeURIComponent).join("/");
  return `/api/jobs/${encodeURIComponent(jobId)}/artifact/${encoded}`;
}

export function jobEventsUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/events`;
}

export async function submitPipelineJob(file: File, options: PipelineSubmitOptions): Promise<JobDTO> {
  const form = new FormData();
  form.append("apk", file);
  form.append("profile", options.profile);
  form.append("skip_dynamic", options.skipDynamic ? "true" : "false");
  form.append("skip_review", options.skipReview ? "true" : "false");
  if (options.deviceSerial?.trim()) form.append("device_serial", options.deviceSerial.trim());
  if (options.visionModel?.trim()) form.append("vision_model", options.visionModel.trim());
  if (options.webhookUrl?.trim()) form.append("webhook_url", options.webhookUrl.trim());

  const res = await fetch("/api/jobs", { method: "POST", body: form });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const detail = body.detail ?? body.error ?? `Pipeline submit failed (${res.status})`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return body as unknown as JobDTO;
}

export async function fetchJobResult(jobId: string): Promise<JobResultDTO> {
  const res = await fetch(jobResultUrl(jobId), { cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const detail = body.detail ?? body.error ?? `Job result failed (${res.status})`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return body as unknown as JobResultDTO;
}

export async function fetchJobLog(jobId: string): Promise<string> {
  const res = await fetch(jobLogUrl(jobId), { cache: "no-store" });
  if (!res.ok) throw new Error(`Job log failed (${res.status})`);
  return res.text();
}

export function parseSseEvents(text: string): JobEvent[] {
  const events: JobEvent[] = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n");
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      /* keep raw text */
    }
    events.push({ event: eventName, data });
  }
  return events;
}

/**
 * Subscribe to a job's SSE stream. Returns an abort function. The callback is
 * invoked for every parsed frame; the stream ends on the gateway's done event.
 */
export function subscribeJobEvents(jobId: string, onEvent: (event: JobEvent) => void): () => void {
  const controller = new AbortController();
  void (async () => {
    try {
      const res = await fetch(jobEventsUrl(jobId), {
        signal: controller.signal,
        cache: "no-store",
        headers: { accept: "text/event-stream" },
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        for (const event of parseSseEvents(text)) onEvent(event);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          for (const event of parseSseEvents(part)) onEvent(event);
        }
      }
      if (buffer.trim()) {
        for (const event of parseSseEvents(buffer)) onEvent(event);
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        /* stream ended or network dropped — callers fall back to polling */
      }
    }
  })();
  return () => controller.abort();
}

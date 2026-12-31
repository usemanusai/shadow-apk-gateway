// ─── BYOK AI gateway: dynamic model catalog ────────────────────────────────
// The gateway exposes the live OpenProxy model catalog on the /v1/* surface.
// Nothing is hardcoded: GET /v1/models, GET /v1/models/{id} and model
// validation on every inference endpoint resolve against the upstream
// OpenProxy /models listing (60s cache). When the catalog cannot be reached
// the gateway still exposes OpenProxy's `auto` router so inference keeps
// working without pinning a stale model id.

export interface GatewayModel {
  /** Public model id clients put in the request body. */
  id: string;
  /** Human-readable display name. */
  displayName: string;
  /** Owner shown in /v1/models payloads (`owned_by` OpenAI convention). */
  ownedBy: string;
  /** Longer markdown-free description surfaced in the Access view + docs. */
  description: string;
  /** Context window in tokens (advisory metadata, reported as-is). */
  contextWindow: number;
  /** Maximum output tokens the gateway allows per request. */
  maxOutputTokens: number;
  /** Whether the engine accepts image_url / video_url multimodal content. */
  supportsVision: boolean;
  /** Numeric creation timestamp for the /v1/models `created` field (Unix s). */
  created: number;
}

/** Fixed epoch for catalog stability (2026-01-01T00:00:00Z). */
const CATALOG_EPOCH = 1767225600;
const CACHE_TTL_MS = 60_000;

function openProxyBase(): string {
  return (process.env.OPENPROXY_BASE_URL ?? "https://free.zero-api.dev/v1").replace(/\/+$/, "");
}

interface RawOpenProxyModel {
  id?: string;
  owned_by?: string;
  created?: number;
  health?: string;
  tier?: string;
  priority?: number;
  live_targets?: number;
  served_by?: string[];
}

function mapModel(raw: RawOpenProxyModel): GatewayModel | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const servedBy = Array.isArray(raw.served_by) ? raw.served_by.filter((s) => typeof s === "string") : [];
  const visionHint = /vl|vision|gemini|gpt-4o|gpt-5|claude|nemotron-3\.5-super-vl/i.test(servedBy.join(" "));
  const details = [
    raw.tier ? `tier ${raw.tier}` : null,
    raw.health ? `health ${raw.health}` : null,
    typeof raw.live_targets === "number" ? `${raw.live_targets} live targets` : null,
  ].filter(Boolean);
  return {
    id,
    displayName: id,
    ownedBy: raw.owned_by ?? "openproxy",
    description: `OpenProxy route${details.length ? ` · ${details.join(" · ")}` : ""}. Resolved live from the upstream model catalog.`,
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsVision: visionHint || id === "auto" || id === "best" || id === "smart",
    created: typeof raw.created === "number" && raw.created > 0 ? raw.created : CATALOG_EPOCH,
  };
}

let cache: { at: number; models: GatewayModel[] } | null = null;
let inflight: Promise<GatewayModel[]> | null = null;

function fallbackCatalog(): GatewayModel[] {
  return [
    {
      id: "auto",
      displayName: "auto",
      ownedBy: "openproxy",
      description:
        "OpenProxy autonomous router. The live catalog could not be fetched; this route resolves to the healthiest available upstream.",
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      supportsVision: true,
      created: CATALOG_EPOCH,
    },
  ];
}

/** Fetch the live OpenProxy model catalog (60s cache). */
export async function loadGatewayModels(force = false): Promise<GatewayModel[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.models;
  if (!inflight) {
    inflight = (async () => {
      try {
        const apiKey = process.env.OPENPROXY_API_KEY;
        const res = await fetch(`${openProxyBase()}/models`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          signal: AbortSignal.timeout(10_000),
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`OpenProxy /models failed (${res.status})`);
        const payload = (await res.json()) as { data?: RawOpenProxyModel[] };
        const models = (payload.data ?? []).map(mapModel).filter((m): m is GatewayModel => m !== null);
        if (models.length === 0) throw new Error("OpenProxy returned an empty model catalog");
        cache = { at: Date.now(), models };
        return models;
      } catch {
        const models = fallbackCatalog();
        cache = { at: Date.now(), models };
        return models;
      }
    })().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** Resolve a requested model id (case-insensitive); null when unknown. */
export async function resolveModel(requested: string | undefined | null): Promise<GatewayModel | null> {
  const models = await loadGatewayModels();
  if (!requested || !requested.trim()) {
    return models.find((m) => m.id === "auto") ?? models[0] ?? null;
  }
  const needle = requested.trim().toLowerCase();
  return models.find((m) => m.id.toLowerCase() === needle) ?? null;
}

/** OpenAI-style /v1/models payload object. */
export function openAIModelPayload(m: GatewayModel) {
  return {
    id: m.id,
    object: "model" as const,
    created: m.created,
    owned_by: m.ownedBy,
    display_name: m.displayName,
    description: m.description,
    context_window: m.contextWindow,
    max_output_tokens: m.maxOutputTokens,
    supports_vision: m.supportsVision,
    permission: [
      {
        id: `modelperm-${m.id}`,
        object: "model_permission" as const,
        created: m.created,
        allow_create_engine: false,
        allow_sampling: true,
        allow_logprobs: false,
        allow_search_indices: false,
        allow_view: true,
        allow_fine_tuning: false,
        organization: "*",
        group: null as string | null,
        is_blocking: false,
      },
    ],
    root: m.id,
    parent: null as string | null,
  };
}

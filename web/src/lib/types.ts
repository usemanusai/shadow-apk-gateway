// ─── Shared domain types (mirrors packages/core_schema) ─────────────

export type ConfidenceBand = "high" | "medium" | "low";

export interface AppDTO {
  id: string;
  name: string;
  packageName: string;
  version: string;
  versionCode: string;
  sizeBytes: number;
  sha256: string;
  minSdk: string;
  targetSdk: string;
  status: string;
  analysisMode: string;
  analyzers: string[];
  createdAt: string;
  analyzedAt: string | null;
  stats?: AppStats;
}

export interface AppStats {
  actions: number;
  approved: number;
  pending: number;
  rejected: number;
  dynamicVerified: number;
  avgConfidence: number;
  highConfidence: number;
  riskActions: number;
  sources: Record<string, number>;
}

export interface PathParam {
  name: string;
  type: string;
  required: boolean;
  example: unknown;
  description?: string;
}

export interface ActionDTO {
  id: string;
  appId: string;
  key: string;
  name: string;
  summary: string;
  method: string;
  urlTemplate: string;
  host: string;
  path: string;
  confidence: number;
  confidenceBand: ConfidenceBand;
  status: "pending" | "approved" | "rejected";
  riskTags: string[];
  authRequired: boolean;
  authSchemes: string[];
  sources: string[];
  requestHeaders: Record<string, string>;
  pathParams: PathParam[];
  queryParams: PathParam[];
  bodySchema: Record<string, unknown>;
  sampleBody: Record<string, unknown>;
  responseBody: Record<string, unknown>;
  responseStatus: number;
  notes: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  dynamicVerified: boolean;
  callCount: number;
  createdAt: string;
}

export interface EvidenceDTO {
  id: string;
  source: string;
  location: string;
  snippet: string;
  confidence: number;
  createdAt: string;
}

export interface TraceDTO {
  id: string;
  requestUrl: string;
  requestHeaders: Record<string, string>;
  responseStatus: number;
  responseTimeMs: number;
  responseBodySample: string;
  harEntryId: string;
  capturedAt: string;
}

export interface JobLog {
  ts: string;
  layer: string;
  level: string;
  msg: string;
}

export interface JobDTO {
  id: string;
  jobId?: string;
  job_id?: string;
  appId: string | null;
  appName: string;
  fileName: string;
  sizeBytes: number;
  mode: "static" | "dynamic" | "full";
  profile?: "api" | "uichat" | "both";
  skipDynamic?: boolean;
  status: "queued" | "running" | "done" | "failed";
  resultStatus?: "queued" | "processing" | "completed" | "failed";
  stage: string;
  progress: number;
  layerLogs: JobLog[];
  actionsFound: number;
  createdAt: string;
  finishedAt: string | null;
  elapsedSeconds?: number;
  skillId?: string | null;
  skillPath?: string | null;
  skillVerified?: boolean;
  verified?: boolean;
  verifiedDynamically?: boolean;
  needsHuman?: boolean;
  warnings?: string[];
  error?: string | null;
  outputKind?: "skill" | "catalog" | null;
  outputName?: string | null;
  verification?: {
    skillPath?: string | null;
    catalogPath?: string | null;
    openapiPath?: string | null;
    verifiedDynamically?: boolean;
    aetherCapturePath?: string | null;
    aetherCaptureOk?: boolean;
  };
  uiFramework?: string | null;
  launcherActivity?: string | null;
  deviceSerial?: string | null;
  catalogPath?: string | null;
  openapiPath?: string | null;
  harPath?: string | null;
  replayReportPath?: string | null;
  aetherCapturePath?: string | null;
  aetherCaptureOk?: boolean;
  aetherCapture?: {
    ok?: boolean;
    device_serial?: string;
    package_name?: string;
    foreground?: string;
    artifacts?: Record<string, string>;
    artifact_relpaths?: Record<string, string>;
    steps?: Array<{ stage: string; ok: boolean; ms: number; error?: string }>;
    warnings?: string[];
    ui_xml_chars?: number;
    screenshot_path?: string;
    logcat_chars?: number;
    static_analysis?: Record<string, unknown>;
    frida_message_count?: number;
    proxy_flow_count?: number;
    duration_ms?: number;
  } | null;
}

export interface SkillDTO {
  skillId: string;
  displayName: string;
  packageName: string;
  launcherActivity?: string | null;
  appVersion?: string | null;
  uiFramework: string;
  verifiedDynamically: boolean;
  generatedAt?: string;
  capabilities: string[];
  path: string;
}

export interface SkillMcpDTO {
  skillId: string;
  displayName: string;
  packageName: string;
  skillsDir: string;
  config: {
    mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
    skillId: string;
  };
  instructions: string;
  tools: Array<{ name: string; description: string; inputs: string[] }>;
}

export interface SkillVerificationDTO {
  ok: boolean;
  issues: string[];
  rolesResolved: Record<string, string>;
  rolesMissing: string[];
  verifiedDynamically: boolean;
}

export interface AuditDTO {
  id: string;
  appId: string | null;
  actionName: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  sourceIp: string;
  paramsMasked: string;
  event: string;
  createdAt: string;
}

export interface SessionDTO {
  id: string;
  appId: string;
  label: string;
  encryptedToken: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

export interface ExecuteResult {
  ok: boolean;
  status: number;
  statusText: string;
  durationMs: number;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  rateLimit: { limit: number; remaining: number; resetInMs: number };
  meta: { simulated: boolean; authInjected: string | null; sessionId: string | null; scenario?: string | null };
}

// ─── Mock Lab: scenario overrides for the replay engine ─────────────
export interface ScenarioDTO {
  id: string;
  actionId: string;
  name: string;
  status: number;
  delayMs: number;
  body: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

export interface StatsDTO {
  apps: number;
  actions: number;
  approved: number;
  pending: number;
  rejected: number;
  dynamicVerified: number;
  avgConfidence: number;
  riskActions: number;
  executions24h: number;
  jobsRunning: number;
  confidenceHistogram: { band: string; count: number }[];
  sourceBreakdown: { source: string; count: number }[];
  methodBreakdown: { method: string; count: number }[];
  executionsByDay: { day: string; count: number }[];
  riskBreakdown: { tag: string; count: number }[];
  topActions: { actionId: string | null; name: string; method: string; path: string; appName: string | null; count: number; avgLatencyMs: number; lastCalledAt: string | null }[];
  errorRates: { code: string; count: number }[];
}

// ─── M9: Multi-APK diffing ──────────────────────────────────────────
export interface DiffSide {
  id: string;
  name: string;
  packageName: string;
  version: string;
  actionCount: number;
  avgConfidence: number;
}

export interface DiffMatchedEntry {
  signature: string;
  method: string;
  left: { id: string; name: string; path: string; confidence: number; status: string; dynamicVerified: boolean; riskTags: string[] };
  right: { id: string; name: string; path: string; confidence: number; status: string; dynamicVerified: boolean; riskTags: string[] };
  confidenceDelta: number;
}

export interface DiffDTO {
  left: DiffSide;
  right: DiffSide;
  summary: {
    leftCount: number;
    rightCount: number;
    matched: number;
    onlyLeft: number;
    onlyRight: number;
    similarityPct: number;
    riskDelta: { added: string[]; removed: string[] };
  };
  matched: DiffMatchedEntry[];
  onlyLeft: ActionDTO[];
  onlyRight: ActionDTO[];
}

// ─── M6: HAR replay + response diffing ──────────────────────────────
export interface ReplayDiffDTO {
  trace: {
    requestUrl: string;
    responseStatus: number;
    responseTimeMs: number;
    responseBodySample: string;
    harEntryId: string;
    capturedAt: string;
  };
  replay: {
    status: number;
    durationMs: number;
    body: unknown;
  };
  diff: {
    statusMatch: boolean;
    statusFrom: number;
    statusTo: number;
    jaccard: number;
    capturedKeys: string[];
    replayedKeys: string[];
    missingKeys: string[]; // in captured, gone in replay (schema regression)
    newKeys: string[]; // added in replay
    latencyDeltaMs: number;
    verdict: "identical" | "equivalent" | "drift" | "regression";
    parsed: boolean;
  };
}

// ─── Analytics view (execution & gateway insights) ──────────────────
export interface AnalyticsDTO {
  window: string;
  from: string;
  summary: {
    executions: number;
    errorRate: number;
    avgLatencyMs: number;
    p90LatencyMs: number;
    uniquePaths: number;
    executionsPrev: number;
    trendPct: number | null;
    busiestHour: string | null;
  };
  compare: {
    label: string; // e.g. "previous 24h"
    executions: number;
    errorRate: number;
    avgLatencyMs: number;
    p90LatencyMs: number;
    uniquePaths: number;
  } | null; // null for "all" — no meaningful previous period
  hourly: { bucket: string; label: string; count: number; errors: number }[];
  latencyByAction: {
    actionId: string | null;
    name: string;
    method: string;
    path: string;
    appName: string | null;
    count: number;
    p50: number;
    p90: number;
    max: number;
    avg: number;
    errors: number;
  }[];
  statusBreakdown: { code: string; count: number }[];
  appShare: { appId: string; name: string; executions: number; sharePct: number; avgLatencyMs: number; errorRate: number }[];
  heatmap: { day: string; weekday: string; hours: number[] }[];
  pipeline: { mode: string; jobs: number; successRate: number; avgDurationSec: number; avgActionsFound: number }[];
  keyUsage: { name: string; prefix: string; callCount: number; active: boolean }[];
  insights: { kind: "good" | "warn" | "info"; icon: string; text: string }[];
}

// ─── Damru Stealth Farm (android-native stealth replay plane) ───────
export interface DeviceProfileDTO {
  key: string;
  brand: string;
  model: string;
  androidVersion: string;
  screenW: number;
  screenH: number;
  dpi: number;
  ramGB: number;
  cores: number;
  gpu: string;
  tier: string;
}

export interface DamruWorkerDTO {
  serial: string;
  name: string;
  containerName: string;
  profileKey: string;
  proxy: string | null;
  chromeVersion: string | null;
  status: "stopped" | "booting" | "idle" | "busy" | "error";
  bootedAt: string | null;
  lastUsedAt: string | null;
  sessionsTotal: number;
  lastError?: string | null;
}

export interface DamruLogLine {
  ts: string;
  layer: string;
  level: string;
  msg: string;
}

export interface DamruSessionDTO {
  id: string;
  workerSerial: string;
  kind: "replay" | "benchmark" | "browse";
  appId: string | null;
  actionId: string | null;
  actionName?: string | null;
  url: string | null;
  deviceKey: string;
  proxy: string | null;
  status: "running" | "success" | "failed" | "blocked";
  httpStatus: number | null;
  durationMs: number | null;
  logs?: DamruLogLine[];
  scores: Record<string, number | string | boolean> | null;
  harEntryId: string | null;
  screenshot: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface DamruSnapshotDTO {
  mode: "live" | "simulated" | "offline";
  connected: boolean;
  workers: DamruWorkerDTO[];
  running: DamruSessionDTO[];
  sessions: DamruSessionDTO[];
}

// ─── Real-device bridge: typed client for the Android device-service ────────
// Every physical phone interaction in the web console funnels through here to
// the mini-service that owns the REAL Android emulator (adb-backed): taps,
// swipes, keystrokes, hardware keys, APK installs, guarded shell, screen
// captures and uiautomator element probes. Nothing in this module simulates —
// if the device is offline the calls FAIL and callers surface the real error.

const BASE = (process.env.DEVICE_SERVICE_URL ?? "http://127.0.0.1:17313").replace(/\/+$/, "");
const TIMEOUT_MS = 35_000;

export interface BridgeHealth {
  ok: boolean;
  mode: string;
  state: "absent" | "kernel" | "adbd" | "booting" | "online" | "crashed";
  serial: string | null;
  booted: boolean;
}

export interface BridgeStatus {
  state: BridgeHealth["state"];
  serial: string | null;
  bootedAt: number;
  info: { androidVersion: string; sdk: string; model: string; screenW: number; screenH: number; density: number; batteryPct: number };
  foreground: { pkg: string; activity: string } | null;
  packageCount: number;
  packages: Array<{ pkg: string; path: string }>;
  events?: Array<{ id: string; ts: number; type: string; source: string; label: string; detail?: Record<string, unknown> }>;
  stream: {
    seq: number;
    framesSent: number;
    lastFrameAt: number;
    liveActive: boolean;
    liveState?: "idle" | "starting" | "running" | "stopping";
    mode?: "scrcpy-h264" | "mjpeg";
    fps?: number;
    width?: number;
    height?: number;
    packets?: number;
    keyframes?: number;
    uptimeSec?: number;
  };
  uptimeSec: number;
}

export interface ControlBody {
  type: "tap" | "swipe" | "text" | "key" | "launch" | "close" | "settings";
  source?: "user" | "agent";
  label?: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  durMs?: number;
  text?: string;
  key?: string;
  pkg?: string;
  ns?: string;
  setting?: string;
  value?: string;
}

export interface BridgeError extends Error {
  status?: number;
}

async function call<T>(path: string, init?: RequestInit, timeoutMs = TIMEOUT_MS): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    const err = new Error(body.error ?? `device-service ${path} failed (${res.status})`) as BridgeError;
    err.status = res.status;
    throw err;
  }
  return body as T;
}

/** Result of a /control call — launch carries foreground facts. */
export interface ControlResult {
  ok: boolean;
  launched?: boolean;
  foreground?: string | null;
}

export const deviceBridge = {
  async health(): Promise<BridgeHealth> {
    return call<BridgeHealth>("/health", undefined, 5_000);
  },
  async status(): Promise<BridgeStatus> {
    return call<BridgeStatus>("/status", undefined, 12_000);
  },
  async control(body: ControlBody): Promise<ControlResult> {
    return call("/control", { method: "POST", body: JSON.stringify(body) }, 40_000);
  },
  async install(apkPath: string, source: "user" | "agent"): Promise<{ ok: boolean; pkg: string | null; output: string }> {
    return call("/install", { method: "POST", body: JSON.stringify({ apkPath, source }) }, 320_000);
  },
  async uninstall(pkg: string, source: "user" | "agent"): Promise<{ ok: boolean; output: string }> {
    return call("/uninstall", { method: "POST", body: JSON.stringify({ pkg, source }) }, 70_000);
  },
  async shell(command: string, timeoutSec = 20): Promise<{ code: number; stdout: string; stderr: string; durationMs: number }> {
    return call("/shell", { method: "POST", body: JSON.stringify({ command, timeoutSec }) }, (Math.min(60, Math.max(1, timeoutSec)) + 12) * 1_000);
  },
  async screencap(): Promise<Buffer> {
    const res = await fetch(`${BASE}/screencap`, { signal: AbortSignal.timeout(35_000) });
    if (!res.ok) throw new Error(`screencap failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  },
  async uiDump(fresh = false): Promise<string> {
    const body = await call<{ xml: string }>(fresh ? "/ui-dump?fresh=1" : "/ui-dump", undefined, 60_000);
    return body.xml;
  },
  async find(q: { text?: string; desc?: string; id?: string; contains?: boolean }): Promise<{ found: boolean; matches: Array<{ node: { text: string; desc: string; res: string; cls: string; bounds: number[] }; cx: number; cy: number }> }> {
    return call("/find", { method: "POST", body: JSON.stringify(q) }, 70_000);
  },
  async apkCatalog(): Promise<Array<{ file: string; bytes: number; mtime: number }>> {
    const body = await call<{ apks: Array<{ file: string; bytes: number; mtime: number }> }>("/apk-catalog", undefined, 8_000);
    return body.apks;
  },
  async boot(): Promise<{ ok: boolean; note: string }> {
    return call("/boot", { method: "POST", body: "{}" }, 6_000);
  },
  async pushFile(localPath: string, remoteName?: string): Promise<{ ok: boolean; remotePath: string; output: string }> {
    return call("/push", { method: "POST", body: JSON.stringify({ localPath, remoteName }) }, 130_000);
  },
};

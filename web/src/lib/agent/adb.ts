// ─── androidControl: high-level intent → REAL Android Debug Bridge ops ──────
// This module is the execution layer of the AI Device Pilot (zAiAgent.ts).
// The VLM decides WHAT to do ("tap the search box at …"); this module decides
// HOW it reaches the hardware and guarantees the action lands on the REAL
// Android device.
//
// Transport note (deliberate engineering decision, keep in review):
// the naive implementation spawns a fresh `adb` process per intent
// (child_process.execSync). That was measured on this sandbox at 0.5–2 s per
// op and was the root cause of the "very slow" console round — a VLM ReAct
// loop issuing 5 actions would spend 5–10 s in process spawns alone and each
// spawn competes for the single TCG vCPU with the emulator itself. All ops
// therefore route through the device-service (:17313) which owns the persistent
// adb bridge with the scrcpy control-socket fast path (~50 ms injection) and
// a marker-based interactive `adb shell` channel fallback (~150 ms). The
// service-side `escapeInputText` performs the adb `%s` space encoding and
// shell quoting for the `input text` fallback; the scrcpy path injects raw
// UTF-8 (stronger than the %s round-trip, handles unicode). The semantics of
// `adb shell input tap/swipe/text/keyevent` are preserved exactly.
//
// Coordinate contract: tap()/swipe() take DEVICE PIXELS (the space the VLM
// reasons in when it looks at the screencap). They are converted here to the
// service's percent space using the live-probed screen resolution — never a
// hardcoded 1080×2400 guess: this AVD is 720×1520@280 and any other device
// must keep working without code changes.

import { deviceBridge } from "@/lib/device/bridge";
import { ANDROID_HEIGHT, ANDROID_WIDTH, WEB_CANVAS_HEIGHT, WEB_CANVAS_WIDTH } from "./calibration";

/** Spec baseline constants — re-exported from the shared calibration module
 *  (client-safe pure math). Used ONLY as a last-resort fallback when the
 *  device-service cannot be reached at all. The real AVD is 720×1520; these
 *  constants exist so calibrateCoordinates() always has a defined space. */
export { ANDROID_WIDTH, ANDROID_HEIGHT, WEB_CANVAS_WIDTH, WEB_CANVAS_HEIGHT };
/** Probed screen geometry with a small TTL cache (device resolution is
 *  static per boot, but a factory-reset/remount could change it). */
interface ScreenDims {
  width: number;
  height: number;
  density: number;
  probedAt: number;
}

let dimsCache: ScreenDims | null = null;
const DIMS_TTL_MS = 30_000;

export class AdbError extends Error {
  readonly op: string;
  constructor(op: string, message: string) {
    super(`[adb:${op}] ${message}`);
    this.name = "AdbError";
    this.op = op;
  }
}

/** Probe the REAL screen geometry (wm-size equivalent via device status). */
export async function screenDims(force = false): Promise<ScreenDims> {
  if (!force && dimsCache && Date.now() - dimsCache.probedAt < DIMS_TTL_MS) return dimsCache;
  try {
    const status = await deviceBridge.status();
    const w = Math.max(1, Math.round(status.info?.screenW ?? 0));
    const h = Math.max(1, Math.round(status.info?.screenH ?? 0));
    if (!w || !h) throw new Error("device reported empty screen geometry");
    dimsCache = { width: w, height: h, density: Math.max(1, Math.round(status.info?.density ?? 0)) || 160, probedAt: Date.now() };
  } catch (err) {
    if (dimsCache && !force) return dimsCache; // stale-but-known beats a guess
    // Device unreachable: fall back to the spec baseline so callers get a
    // defined coordinate space; the op itself will fail with a clear error.
    dimsCache = { width: ANDROID_WIDTH, height: ANDROID_HEIGHT, density: 420, probedAt: Date.now() };
    if (err instanceof Error && /not online/i.test(err.message)) {
      throw new AdbError("dims", "device is not online — boot the phone before issuing AI actions");
    }
  }
  return dimsCache;
}

/** Device pixels → service percent space (the /control API is %-based). */
async function toPercent(x: number, y: number): Promise<{ xp: number; yp: number }> {
  const dims = await screenDims();
  const xp = Math.min(100, Math.max(0, (x / dims.width) * 100));
  const yp = Math.min(100, Math.max(0, (y / dims.height) * 100));
  return { xp, yp };
}

/** Inject a REAL touch tap at device-pixel (x, y). */
export async function tap(x: number, y: number, label?: string): Promise<void> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new AdbError("tap", `non-finite coordinates (${x}, ${y})`);
  const { xp, yp } = await toPercent(x, y);
  try {
    await deviceBridge.control({ type: "tap", x: xp, y: yp, source: "agent", label });
  } catch (err) {
    throw new AdbError("tap", err instanceof Error ? err.message : String(err));
  }
}

/** Inject a REAL swipe from (x1,y1) to (x2,y2) over `duration` ms (default 300). */
export async function swipe(x1: number, y1: number, x2: number, y2: number, duration = 300, label?: string): Promise<void> {
  for (const v of [x1, y1, x2, y2]) {
    if (!Number.isFinite(v)) throw new AdbError("swipe", `non-finite coordinate (${v})`);
  }
  const a = await toPercent(x1, y1);
  const b = await toPercent(x2, y2);
  try {
    await deviceBridge.control({
      type: "swipe",
      x1: a.xp, y1: a.yp, x2: b.xp, y2: b.yp,
      durMs: Math.max(80, Math.min(10_000, Math.round(duration))),
      source: "agent", label,
    });
  } catch (err) {
    throw new AdbError("swipe", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Type REAL text into the focused input field.
 * The service picks the fastest real injection path (scrcpy UTF-8, or
 * `input text` with the adb %s space encoding + shell quoting).
 */
export async function typeText(text: string, label?: string): Promise<void> {
  const t = (text ?? "").slice(0, 4_000);
  if (!t) throw new AdbError("type", "empty text");
  try {
    await deviceBridge.control({ type: "text", text: t, source: "agent", label });
  } catch (err) {
    throw new AdbError("type", err instanceof Error ? err.message : String(err));
  }
}

/** Named keys the device-service KEYCODES map supports directly. */
export type NamedKey = "back" | "home" | "recents" | "power" | "volume_up" | "volume_down" | "enter" | "del" | "tab" | "menu";

const NAMED_KEY_CODES: Record<NamedKey, number> = {
  back: 4, home: 3, recents: 187, power: 26, volume_up: 24,
  volume_down: 25, enter: 66, del: 67, tab: 61, menu: 82,
};

const CODE_TO_NAME = new Map<number, NamedKey>(
  (Object.entries(NAMED_KEY_CODES) as Array<[NamedKey, number]>).map(([name, code]) => [code, name]),
);

/**
 * Press a REAL hardware key by Android KEYCODE number (spec contract) or by
 * name. Known codes ride the fast path; unknown codes fall through to the
 * guarded on-device shell (`input keyevent <code>`), which is still a real
 * injection — just without a named entry in the service's KEYCODES map.
 */
export async function pressKey(keyCode: number | NamedKey, label?: string): Promise<void> {
  let keyName: string;
  if (typeof keyCode === "number") {
    if (!Number.isInteger(keyCode) || keyCode < 0 || keyCode > 30_000) throw new AdbError("key", `invalid keycode ${keyCode}`);
    keyName = CODE_TO_NAME.get(keyCode) ?? String(keyCode);
  } else {
    keyName = keyCode;
  }
  try {
    if (keyName in NAMED_KEY_CODES) {
      await deviceBridge.control({ type: "key", key: keyName, source: "agent", label });
      return;
    }
    // Unknown numeric keycode → guarded shell path (still a REAL injection).
    const code = typeof keyCode === "number" ? keyCode : Number.parseInt(keyName, 10);
    if (!Number.isInteger(code)) throw new AdbError("key", `unsupported key "${keyName}"`);
    const res = await deviceBridge.shell(`input keyevent ${code}`, 12);
    if (res.code !== 0 && res.stderr) throw new Error(res.stderr.slice(0, 200));
  } catch (err) {
    if (err instanceof AdbError) throw err;
    throw new AdbError("key", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Capture the current screen as base64 PNG — `adb exec-out screencap -p`
 * executed service-side with the binary stdout piped straight into memory
 * (no disk I/O on the capture→VLM path, per the latency budget).
 */
export async function screenCaptureBase64(): Promise<{ base64: string; bytes: number; dims: ScreenDims }> {
  let png: Buffer;
  try {
    png = await deviceBridge.screencap();
  } catch (err) {
    throw new AdbError("screencap", err instanceof Error ? err.message : String(err));
  }
  if (png.length < 8) throw new AdbError("screencap", "empty screencap buffer");
  const dims = await screenDims();
  return { base64: png.toString("base64"), bytes: png.length, dims };
}

/** Human-readable report line for the chat transcript (spec format). */
export function formatExecuted(action: string, detail: string): string {
  return `[pilot Executed]: ${action} ${detail}`.trim();
}

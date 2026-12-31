// ─── zAiAgent: the Vision-Language pilot that drives the REAL phone ─────────
// Loop: screencap (memory) → VLM (strict single-JSON contract) → parse →
// calibrate → androidControl (REAL adb injection) → settle → fresh screencap…
// until the model answers {"action":"done"} or the step budget is exhausted.
// Every step is grounded in a FRESH capture of the actual framebuffer — the
// pilot can never "finish in 2 seconds" because finishing requires the model
// to LOOK at the real screen and explicitly answer `done`.
//
// Vision notes (OpenProxy OpenAI-compatible API):
//  • Every turn is a fresh `POST {OPENPROXY_BASE_URL}/chat/completions` with
//    `image_url` parts carrying `data:image/png;base64,…` payloads, routed to
//    OPENPROXY_VISION_MODEL (default "auto").
//  • The system prompt is sent with role "system" (OpenAI convention).
//  • No SDK singleton is needed — the runtime pools the HTTP client.

import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { visionComplete } from "@/lib/ai/vision";
import {
  AdbError,
  formatExecuted,
  pressKey,
  screenCaptureBase64,
  screenDims,
  swipe,
  tap,
  typeText,
} from "./adb";
import { deviceBridge } from "@/lib/device/bridge";
import { ANDROID_HEIGHT, ANDROID_WIDTH, WEB_CANVAS_HEIGHT, WEB_CANVAS_WIDTH, calibrateCanvasToDeviceSync, scaleToDevice } from "./calibration";

export { ANDROID_WIDTH, ANDROID_HEIGHT, WEB_CANVAS_WIDTH, WEB_CANVAS_HEIGHT };

// ── Types ────────────────────────────────────────────────────────────────────

export type PilotActionName = "tap" | "type" | "swipe" | "key" | "wait" | "done";

/** One executed step of a pilot turn (persisted into ChatMessage.meta). */
export interface PilotStep {
  index: number;
  action: PilotActionName;
  reason: string;
  /** Calibrated device-pixel coordinates (tap center / swipe endpoints). */
  coords?: { x: number; y: number } | { x1: number; y1: number; x2: number; y2: number };
  key?: string;
  text?: string;
  /** wait-action duration (not an adb op — a render-settle pause). */
  ms?: number;
  ok: boolean;
  error?: string;
  durationMs: number;
  /** Evidence: URL of the pre-action screenshot archived under /shots. */
  screenshot?: string;
}

export interface PilotResult {
  ok: boolean;
  /** Final assistant chat text (includes the [pilot Executed] lines). */
  message: string;
  steps: PilotStep[];
  summary: string;
}

export type PilotEmit = (event: PilotEvent) => void;

export type PilotEvent =
  | { type: "status"; status: string }
  | { type: "step"; step: PilotStep }
  | { type: "error"; message: string };

export class PilotBusyError extends Error {
  constructor() {
    super("the device pilot is already executing an instruction — wait for it to finish");
    this.name = "PilotBusyError";
  }
}

// ── Tuning ───────────────────────────────────────────────────────────────────

const MAX_STEPS_DEFAULT = 8;
const MAX_STEPS_HARD = 12;
const VLM_TIMEOUT_MS = 120_000;
const INSTRUCTION_MAX = 2_000;
/** Humanized settle windows (ms) after each action kind — the phone needs a
 *  beat to render the result before the next capture, and a human pace keeps
 *  the automation from looking robotic. */
const SETTLE_MS: Record<Exclude<PilotActionName, "done" | "wait">, [number, number]> = {
  tap: [650, 1_250],
  type: [500, 1_000],
  swipe: [800, 1_500],
  key: [500, 1_000],
};

const SHOTS_DIR = join(process.cwd(), "public", "shots");

// ── Vision client ────────────────────────────────────────────────────────────
// Every pilot turn is a fresh OpenProxy multimodal completion (see
// src/lib/ai/vision.ts). No SDK singleton is needed — the HTTP client is
// pooled by the runtime.

// ── Concurrency guard: one pilot owns the one real device ────────────────────

let inFlight: Promise<PilotResult> | null = null;

export function isPilotBusy(): boolean {
  return inFlight !== null;
}

// ── Calibration ──────────────────────────────────────────────────────────────

/**
 * The mathematical scaling matrix between the web dashboard canvas and the
 * physical Android screen. The spec's constants (360×740 canvas, 1080×2400
 * device) are the documented fallback; the AUTHORITATIVE device geometry is
 * the live-probed resolution (this AVD: 720×1520@280). Mapping:
 *   deviceX = round(canvasX * deviceW / canvasW), same for Y.
 * Used by the UI debugging hook to validate the click→device mapping.
 */
export async function calibrateCanvasToDevice(canvasX: number, canvasY: number): Promise<{ deviceX: number; deviceY: number; canvasW: number; canvasH: number; deviceW: number; deviceH: number }> {
  const dims = await screenDims();
  return calibrateCanvasToDeviceSync(canvasX, canvasY, dims.width, dims.height);
}

/**
 * Calibrate a coordinate pair into DEVICE PIXELS. Per spec this applies the
 * Android/Web scaling before handing points to androidControl; here the
 * source space is the screenshot the VLM just saw (announced as WxH in the
 * prompt), so when the model obeys the contract the scale is 1:1 — but if a
 * model ever answers in another announced space, the same matrix remaps it
 * correctly. Output is clamped to the real screen bounds.
 */
export async function calibrateCoordinates(targetX: number, targetY: number, sourceW = ANDROID_WIDTH, sourceH = ANDROID_HEIGHT): Promise<{ x: number; y: number }> {
  const dims = await screenDims();
  return scaleToDevice(targetX, targetY, sourceW, sourceH, dims.width, dims.height);
}

// ── Screen capture (memory-only fast path) ───────────────────────────────────

/**
 * Capture the Android screen buffer in memory and return it as base64 —
 * `adb exec-out screencap -p` executed by the device-service with the binary
 * stdout piped directly to this process (no disk I/O on the hot path).
 * A copy is optionally archived under /public/shots as chat evidence.
 */
export async function captureDeviceScreenBase64(archive = true): Promise<{ base64: string; width: number; height: number; evidenceUrl?: string }> {
  const shot = await screenCaptureBase64();
  const dims = await screenDims();
  let evidenceUrl: string | undefined;
  if (archive) {
    try {
      if (!existsSync(SHOTS_DIR)) mkdirSync(SHOTS_DIR, { recursive: true });
      const name = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
      writeFileSync(join(SHOTS_DIR, name), Buffer.from(shot.base64, "base64"));
      evidenceUrl = `/shots/${name}`;
      // Retention: keep the newest 40 evidence shots (bounded disk use).
      const prune = readdirSync(SHOTS_DIR)
        .filter((f) => f.startsWith("agent-") && f.endsWith(".png"))
        .sort()
        .reverse();
      for (const old of prune.slice(40)) {
        try {
          unlinkSync(join(SHOTS_DIR, old));
        } catch {
          /* best-effort retention */
        }
      }
    } catch {
      // Evidence archiving must never break the control loop.
    }
  }
  return { base64: shot.base64, width: dims.width, height: dims.height, evidenceUrl };
}

// ── Strict JSON contract ─────────────────────────────────────────────────────

interface PilotCommand {
  action: PilotActionName;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  ms?: number;
  text?: string;
  key?: string;
  reason?: string;
  summary?: string;
}

/** Strip fences/prose and parse the first balanced JSON object.
 *  Three passes: direct parse → balanced-brace extraction → regex salvage
 *  (vision models occasionally emit near-JSON like {"action":"tap","x":924,"904,}
 *  — the salvage pass recovers the action and its numeric fields instead of
 *  burning a whole extra VLM round-trip). */
export function parsePilotJson(raw: string): PilotCommand | null {
  if (!raw) return null;
  let s = raw.trim();
  // Drop markdown fences if a model added them despite the contract.
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  // Fast path.
  try {
    const direct = JSON.parse(s) as unknown;
    if (isValidCommand(direct)) return direct;
  } catch {
    /* fall through to balanced-brace extraction */
  }
  const start = s.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            const cand = JSON.parse(s.slice(start, i + 1)) as unknown;
            if (isValidCommand(cand)) return cand;
          } catch {
            /* try the salvage pass */
          }
          break;
        }
      }
    }
  }
  return salvagePilotJson(s);
}

/** Last-chance recovery: pull the action verb and its fields out of broken
 *  JSON with regexes. Conservative — only succeeds when every required
 *  field for the detected action parses as a clean number/string. */
function salvagePilotJson(s: string): PilotCommand | null {
  const actionMatch = s.match(/"action"\s*:\s*"(tap|type|swipe|key|wait|done)"/);
  if (!actionMatch) return null;
  const action = actionMatch[1] as PilotActionName;
  const num = (field: string): number | undefined => {
    const m = s.match(new RegExp(`"${field}"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)`));
    return m ? Number(m[1]) : undefined;
  };
  const str = (field: string): string | undefined => {
    const m = s.match(new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    return m ? m[1] : undefined;
  };
  const reason = str("reason");
  if (action === "tap") {
    const x = num("x");
    const y = num("y");
    if (x === undefined || y === undefined) return null;
    return { action, x, y, reason };
  }
  if (action === "swipe") {
    const x1 = num("x1");
    const y1 = num("y1");
    const x2 = num("x2");
    const y2 = num("y2");
    if ([x1, y1, x2, y2].some((v) => v === undefined)) return null;
    return { action, x1, y1, x2, y2, durationMs: num("durationMs"), reason };
  }
  if (action === "type") {
    const text = str("text");
    if (text === undefined) return null;
    return { action, text, reason };
  }
  if (action === "key") {
    const key = str("key");
    if (!key) return null;
    return { action, key, reason };
  }
  return { action, reason, summary: str("summary") };
}

/**
 * Coordinate-space defense. Vision models sometimes answer in a normalized
 * 0–1000 space instead of image pixels (observed live: x=924 on a 720-px
 * wide screen). When a coordinate exceeds the image bounds while fitting
 * the normalized range, rescale from that space; otherwise trust pixels.
 */
function rescaleSpace(value: number, imageDim: number): number {
  const v = Number(value);
  if (imageDim <= 0) return Math.round(v);
  if (v <= imageDim) return Math.round(v); // already pixel space
  if (v <= 1000) return Math.round((v / 1000) * imageDim); // normalized-1000 space
  return Math.round(imageDim - 1); // far out of range — clamp to edge
}

function isValidCommand(v: unknown): v is PilotCommand {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  const action = c.action;
  if (typeof action !== "string") return false;
  if (!"tap type swipe key wait done".split(" ").includes(action)) return false;
  if (action === "tap" && (!Number.isFinite(Number(c.x)) || !Number.isFinite(Number(c.y)))) return false;
  if (action === "swipe" && [c.x1, c.y1, c.x2, c.y2].some((n) => !Number.isFinite(Number(n)))) return false;
  if (action === "type" && typeof c.text !== "string") return false;
  if (action === "key" && typeof c.key !== "string") return false;
  if (action === "wait" && c.ms !== undefined && !Number.isFinite(Number(c.ms))) return false;
  return true;
}

const SYSTEM_PROMPT = `You are the Shadow Gateway Device Pilot: an AI that controls a REAL Android phone through ADB by looking at screenshots of its screen.

STRICT OUTPUT CONTRACT — respond with ONE raw JSON object and NOTHING else. No markdown, no code fences, no prose outside the JSON. Supported formats:
{"action":"tap","x":<integer X>,"y":<integer Y>,"reason":"<short why>"}
{"action":"type","text":"<value to type>","reason":"<short why>"}
{"action":"swipe","x1":<int>,"y1":<int>,"x2":<int>,"y2":<int>,"durationMs":<int 200-800>,"reason":"<short why>"}
{"action":"key","key":"back|home|enter|del|recents","reason":"<short why>"}
{"action":"wait","ms":<int 500-4000>,"reason":"<why — e.g. the app is still rendering a black frame>"}
{"action":"done","summary":"<what was accomplished, or why it is impossible>"}

COORDINATES: x/y are PIXELS of the screenshot image you are shown. The image width W and height H are announced in each message; valid ranges are 0 ≤ x ≤ W-1 and 0 ≤ y ≤ H-1. Aim at the CENTER of the target button/icon/text field. NEVER use a 0-1000 scale — use real pixel values within the image.

ELEMENT HINTS: each step also lists TAPPABLE UI ELEMENTS from the device accessibility tree with their EXACT center coordinates. When an element there matches your target, use ITS coordinates — they are ground truth (a gear icon in the search bar, for example, is the search-widget SETUP button, not the system Settings app). Use raw pixel estimates from the image only for targets that are missing from the element list.

PILOT RULES:
1. Output exactly ONE action per response. After each action you will receive a FRESH screenshot and decide the next step.
2. To enter text: first tap the target text field (action tap), then on the NEXT screenshot send the type action.
3. Verify progress on every new screenshot. If the goal is already achieved, respond {"action":"done",...} immediately.
4. If the goal is impossible from what you can see (app not installed, screen shows an error, no way forward), respond done with the reason in summary.
5. If the target is not visible, swipe to scroll (list content scrolls vertically).
6. Standard Android conventions: back closes dialogs/keyboards, home exits to the launcher, the bottom strip is the navigation bar.
7. VERIFICATION IS GROUND-TRUTHED: the message reports the real foreground app package each step. Your claim "the app is open" is only true if the foreground package matches the target app. If the screenshot is BLACK or half-rendered, the app is still loading — use {"action":"wait","ms":2000} and decide on the NEXT screenshot. NEVER claim an app is open when the foreground package contradicts you.
8. LOOP GUARD: if the screen looks the SAME as before your last action, that action had no effect — NEVER repeat the same action on the same coordinates. Pick a DIFFERENT element or a different route (scroll, back, another app icon). If a launch/tap did not change the foreground, it missed or hit an inert element.
9. On the Android HOME screen most apps are NOT visible as icons: they live in the APP DRAWER. Open the drawer by tapping the element whose desc is "Apps list" (res …all_apps_handle) or swiping UP from the middle. All installed apps (including Settings, Calculator, Clock) are inside the drawer. Match drawer icons by their desc/text in the element list, not by pixel guessing.`;

/** Humanized settle: uniform sample in [lo,hi] — enough render beat without
 *  robotic instant looping, small enough to stay responsive. `wait` steps
 *  ARE the sleep, so they add no extra settle. */
function settleFor(action: PilotActionName): number {
  if (action === "wait" || action === "done") return 0;
  const [lo, hi] = SETTLE_MS[action as Exclude<PilotActionName, "done" | "wait">] ?? [600, 1_100];
  return Math.round(lo + Math.random() * (hi - lo));
}

/** Deterministic identity of an executed action — used to detect and break
 *  model loops (same target tapped over and over while nothing changes). */
function actionSignature(cmd: PilotCommand): string {
  const bucket = (v: number | undefined): string => (v === undefined ? "?" : String(Math.round(Number(v) / 16)));
  switch (cmd.action) {
    case "tap":
      return `tap:${bucket(cmd.x)}:${bucket(cmd.y)}`;
    case "swipe":
      return `swipe:${bucket(cmd.x1)}:${bucket(cmd.y1)}:${bucket(cmd.x2)}:${bucket(cmd.y2)}`;
    case "type":
      return `type:${(cmd.text ?? "").slice(0, 64)}`;
    case "key":
      return `key:${(cmd.key ?? "").toLowerCase()}`;
    case "wait":
      return `wait:${Math.round(Number(cmd.ms ?? 1500) / 500)}`;
    default:
      return "done";
  }
}

/** Current foreground package for grounding ("did my tap do anything?"). */
async function foregroundPkg(): Promise<string> {
  try {
    const s = await deviceBridge.status();
    return s.foreground?.pkg || "launcher/home";
  } catch {
    return "unknown";
  }
}

// ── Deterministic done-verification (ground truth vs model claim) ───────────

/** Common AOSP app aliases: goal phrase word → system package name. */
const APP_ALIASES: Record<string, string> = {
  settings: "com.android.settings",
  calculator: "com.android.calculator2",
  clock: "com.android.deskclock",
  alarm: "com.android.deskclock",
  calendar: "com.android.calendar",
  contacts: "com.android.contacts",
  dialer: "com.android.dialer",
  phone: "com.android.dialer",
  messaging: "com.android.messaging",
  email: "com.android.email",
  camera: "com.android.camera2",
  gallery: "com.android.gallery3d",
  photos: "com.android.gallery3d",
  termux: "com.termux",
};

/**
 * When the pilot declares done on an "open/launch X" style goal, verify the
 * claim against the REAL foreground package. Returns a contradiction or null
 * when the claim is plausible/unverifiable (non-open goals, unknown target,
 * device status unavailable). Never guesses — only contradicts.
 */
async function doneContradiction(instruction: string): Promise<{ targetPkg: string; fg: string } | null> {
  const m = instruction.match(/\b(?:open|launch|start|run|go to|switch to)\s+(?:the\s+)?([a-z0-9][a-z0-9 ._'-]{0,40}?)(?:\s+app(?:lication)?)?\s*[.!]?\s*$/i);
  if (!m) return null;
  const phrase = m[1].toLowerCase().trim();
  if (!phrase) return null;
  // Resolve the target package: alias map first, then scan installed packages
  // for a name fragment match (e.g. "termux" → com.termux).
  let target = "";
  for (const [word, pkg] of Object.entries(APP_ALIASES)) {
    if (phrase.includes(word)) {
      target = pkg;
      break;
    }
  }
  if (!target) {
    const frag = phrase.split(/\s+/).pop() ?? "";
    if (frag.length >= 3) {
      try {
        const s = await deviceBridge.status();
        const hit = s.packages?.find((p) => p.pkg.toLowerCase().includes(frag));
        if (hit) target = hit.pkg;
      } catch {
        /* device status unavailable — cannot contradict */
      }
    }
  }
  if (!target) return null;
  const fg = await foregroundPkg();
  if (fg === target || fg === "unknown" || fg === "launcher/home") return null;
  return { targetPkg: target, fg };
}

/**
 * Extract the launch-target word from "open/launch X" style instructions
 * ("open the settings app" → "settings"). Used by the deterministic
 * a11y-tree fast path — when the tree NAMES the target icon, tapping is an
 * exact lookup, not a vision problem.
 */
export function launchTargetWord(instruction: string): string | null {
  const m = instruction.match(/\b(?:open|launch|start|run|go to|switch to)\s+(?:the\s+)?([a-z0-9][a-z0-9 ._'-]{0,40}?)(?:\s+app(?:lication)?)?\s*[.!]?\s*$/i);
  if (!m) return null;
  const phrase = m[1].toLowerCase().trim();
  if (!phrase) return null;
  // Prefer a known alias word contained in the phrase, else the last word.
  for (const word of Object.keys(APP_ALIASES)) {
    if (phrase.includes(word)) return word;
  }
  const last = phrase.split(/\s+/).pop() ?? "";
  return last.length >= 3 ? last : null;
}

interface UiHint {
  cx: number;
  cy: number;
  text: string;
  desc: string;
  res: string;
}

/**
 * Parse the uiautomator dump into compact tappable-element hints. Only
 * clickable nodes with a usable identity (text / content-desc / resource-id)
 * are listed, fullscreen containers are skipped, output capped — the goal is
 * a precise, short targeting list the VLM can align with the screenshot.
 */
export function parseUiHints(xml: string, max = 40): UiHint[] {
  const out: UiHint[] = [];
  if (!xml || xml.length < 32) return out;
  const get = (tag: string, k: string): string => {
    const m = tag.match(new RegExp(`${k}="([^"]*)"`));
    return m ? m[1] : "";
  };
  const re = /<node\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null && out.length < max) {
    const tag = m[0];
    if (get(tag, "clickable") !== "true") continue;
    const bm = get(tag, "bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!bm) continue;
    const x1 = Number(bm[1]);
    const y1 = Number(bm[2]);
    const x2 = Number(bm[3]);
    const y2 = Number(bm[4]);
    if (x2 - x1 > 700 && y2 - y1 > 1400) continue; // fullscreen container
    const text = get(tag, "text");
    const desc = get(tag, "content-desc");
    const res = get(tag, "resource-id");
    if (!text && !desc && !res) continue;
    out.push({
      cx: Math.round((x1 + x2) / 2),
      cy: Math.round((y1 + y2) / 2),
      text: text.slice(0, 32),
      desc: desc.slice(0, 40),
      res: res.slice(0, 60),
    });
  }
  return out;
}

/** Fetch + parse element hints; failures degrade to "no hints this step". */
async function uiHints(): Promise<{ hints: UiHint[]; lines: string }> {
  try {
    const xml = await deviceBridge.uiDump();
    const hints = parseUiHints(xml);
    if (hints.length === 0) return { hints: [], lines: "" };
    return (
      {
        hints,
        lines:
          "TAPPABLE UI ELEMENTS (accessibility tree; center coordinates are exact display-space pixels):\n" +
          hints
            .map((h) => `- [${h.cx},${h.cy}]${h.text ? ` text="${h.text}"` : ""}${h.desc ? ` desc="${h.desc}"` : ""}${h.res ? ` res=${h.res}` : ""}`)
            .join("\n") +
          "\n",
      }
    );
  } catch {
    return { hints: [], lines: "" };
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });

// ── The ReAct turn ───────────────────────────────────────────────────────────

async function runTurn(instruction: string, emit: PilotEmit, opts: { maxSteps?: number; signal?: AbortSignal; sessionLabel: string }): Promise<PilotResult> {
  const maxSteps = Math.min(MAX_STEPS_HARD, Math.max(1, opts.maxSteps ?? MAX_STEPS_DEFAULT));
  const steps: PilotStep[] = [];
  const lines: string[] = [];
  let summary = "";
  let ok = true;
  // Loop-breaker state: signature of the last executed action + repeat count.
  let lastSig = "";
  let repeatCount = 0;
  // Ground-truth rejections of "done" claims (bounded so the budget rules).
  let doneRejections = 0;

  for (let stepIndex = 1; stepIndex <= maxSteps; stepIndex++) {
    if (opts.signal?.aborted) {
      summary = "aborted by operator";
      ok = false;
      break;
    }
    emit({ type: "status", status: `step ${stepIndex}/${maxSteps} — capturing device screen…` });
    let shot: Awaited<ReturnType<typeof captureDeviceScreenBase64>>;
    try {
      shot = await captureDeviceScreenBase64(true);
    } catch (err) {
      ok = false;
      summary = err instanceof AdbError ? err.message : `screen capture failed: ${err instanceof Error ? err.message : String(err)}`;
      emit({ type: "error", message: summary });
      break;
    }

    const prev = steps
      .map((s, i) => `${i + 1}. ${s.action}${s.ok ? "" : " (failed)"} — ${s.reason}`)
      .join("\n");

    // Real grounding signal: the foreground package tells the model whether
    // its previous tap/launch actually changed anything.
    const fg = await foregroundPkg();
    const hints = await uiHints();

    // ── Deterministic launch fast path ─────────────────────────────────
    // When the instruction names an app AND the accessibility tree contains
    // an element with that exact name, tap its exact center WITHOUT a VLM
    // round-trip. This removes the model's only systematic failure mode
    // (icon misalignment in dense grids) for the most common instruction
    // class. The NEXT step still verifies via screenshot + foreground.
    const targetWord = launchTargetWord(instruction);
    // Stand down when the target app is ALREADY in the foreground (the goal
    // is achieved — the model just needs to see it and declare done), and
    // there is no "already tapped" gate: if the app is open the launcher tree
    // simply contains no matching icon, so this path is naturally a no-op.
    const targetPkg = targetWord ? APP_ALIASES[targetWord] : undefined;
    if (targetWord && (!targetPkg || fg !== targetPkg)) {
      const hit = hints.hints.find((h) => {
        const label = `${h.text} ${h.desc}`.toLowerCase();
        return label === targetWord || label.startsWith(`${targetWord} `) || label.startsWith(targetWord);
      });
      if (hit) {
        emit({ type: "status", status: `step ${stepIndex}/${maxSteps} — element tree matched "${targetWord}" → tapping exactly…` });
        const t0 = Date.now();
        const step: PilotStep = { index: stepIndex, action: "tap", reason: `deterministic a11y-tree match for "${targetWord}" at [${hit.cx},${hit.cy}]`, ok: false, durationMs: 0, screenshot: shot.evidenceUrl, coords: { x: hit.cx, y: hit.cy } };
        try {
          await tap(hit.cx, hit.cy, `AI pilot · tap ${targetWord} [tree]`);
          step.ok = true;
          lines.push(formatExecuted("tap", `(${hit.cx}, ${hit.cy}) — deterministic element-tree match "${hit.text || hit.desc}"`));
        } catch (err) {
          step.ok = false;
          step.error = err instanceof Error ? err.message : String(err);
          lines.push(`[pilot Failed]: tap — ${step.error}`);
          emit({ type: "error", message: `deterministic tap failed: ${step.error}` });
        }
        step.durationMs = Date.now() - t0;
        emit({ type: "step", step });
        steps.push(step);
        lastSig = `tap:${Math.round(hit.cx / 16)}:${Math.round(hit.cy / 16)}`;
        repeatCount = 0;
        await sleep(settleFor("tap"), opts.signal);
        continue;
      }
    }

    const loopWarning =
      repeatCount >= 1
        ? `⚠ LOOP WARNING: you already ran this EXACT action (${lastSig}) ${repeatCount + 1} times in a row and the screen did not change (foreground is still "${fg}"). Repeating it is FORBIDDEN — pick a DIFFERENT element, a different route, or declare done if the goal is impossible.\n`
        : "";

    emit({ type: "status", status: `step ${stepIndex}/${maxSteps} — AI is reading device layout…` });
    const started = Date.now();
    let cmd: PilotCommand | null = null;
    let rawText = "";
    try {
      const userText =
        `GOAL: ${instruction}\n` +
        `DEVICE: Android — screen ${shot.width}x${shot.height}px (the screenshot below is exactly this size). Foreground app right now: "${fg}".\n` +
        `STEP ${stepIndex} of ${maxSteps}.\n` +
        (prev ? `Previous actions on this goal:\n${prev}\n` : "This is the first action for this goal.\n") +
        (hints.lines ? `${hints.lines}\n` : "") +
        loopWarning +
        `Look at the CURRENT screenshot (and the element list) and respond with the single next JSON action.`;
      rawText = await withTimeout(
        visionComplete({
          system: SYSTEM_PROMPT,
          userText,
          imageDataUri: `data:image/png;base64,${shot.base64}`,
          timeoutMs: VLM_TIMEOUT_MS,
          signal: opts.signal,
        }),
        VLM_TIMEOUT_MS,
      );
      cmd = parsePilotJson(rawText);
      if (!cmd) {
        // One recovery round-trip with the contract restated harder.
        emit({ type: "status", status: `step ${stepIndex}/${maxSteps} — re-anchoring output contract…` });
        const fixText = await withTimeout(
          visionComplete({
            system: `${SYSTEM_PROMPT}\n\nREMINDER: your previous reply violated the JSON contract. Answer AGAIN with ONE raw JSON object only.`,
            userText: `GOAL: ${instruction}\nYour previous (invalid) reply: ${rawText.slice(0, 400)}\nRespond now with the corrected single JSON action.`,
            imageDataUri: `data:image/png;base64,${shot.base64}`,
            timeoutMs: VLM_TIMEOUT_MS,
            signal: opts.signal,
          }),
          VLM_TIMEOUT_MS,
        );
        cmd = parsePilotJson(fixText);
      }
    } catch (err) {
      ok = false;
      summary = `vision model call failed: ${err instanceof Error ? err.message : String(err)}`;
      emit({ type: "error", message: summary });
      break;
    }

    if (!cmd) {
      ok = false;
      summary = `the pilot could not produce a valid action JSON${rawText ? ` (got: ${rawText.slice(0, 160)})` : ""}`;
      emit({ type: "error", message: summary });
      break;
    }

    // ── done: the model explicitly finished against the real screen ──
    if (cmd.action === "done") {
      // Ground-truth check: for "open X" goals the foreground package must
      // support the claim. A contradiction REJECTS the done (up to twice) so
      // the pilot corrects course instead of reporting a hallucinated win.
      const contradiction = await doneContradiction(instruction);
      if (contradiction && doneRejections < 2) {
        doneRejections += 1;
        repeatCount = 0;
        emit({ type: "status", status: `step ${stepIndex}/${maxSteps} — done rejected by ground truth (foreground is "${contradiction.fg}")` });
        // Synthesize a corrective step record so the transcript stays honest.
        steps.push({ index: stepIndex, action: "done", reason: "claim rejected", ok: false, durationMs: 0, error: `foreground is "${contradiction.fg}", not "${contradiction.targetPkg}"` });
        lines.push(`[pilot Rejected]: done claim contradicted by device — foreground is "${contradiction.fg}", expected "${contradiction.targetPkg}"`);
        continue;
      }
      summary = (cmd.summary ?? "goal marked complete").slice(0, 600);
      if (contradiction) {
        ok = false;
        summary += ` — ⚠ unverified: foreground is "${contradiction.fg}", expected "${contradiction.targetPkg}"`;
      }
      lines.push(`[pilot] done — ${summary}`);
      emit({ type: "status", status: "pilot finished" });
      break;
    }

    // ── execute the REAL action ──
    emit({ type: "status", status: `step ${stepIndex}/${maxSteps} — executing ${cmd.action}…` });
    const step: PilotStep = { index: stepIndex, action: cmd.action, reason: (cmd.reason ?? "").slice(0, 300), ok: false, durationMs: 0, screenshot: shot.evidenceUrl };
    const t0 = Date.now();
    try {
      switch (cmd.action) {
        case "tap": {
          const src = cmd as { x: number; y: number };
          // Model contract: coords are pixels of the image it saw. The
          // space-rescaler defends against normalized 0-1000 answers, then
          // calibrateCoordinates maps source space → device px + clamps.
          const px = rescaleSpace(Number(src.x), shot.width);
          const py = rescaleSpace(Number(src.y), shot.height);
          const p = await calibrateCoordinates(px, py, shot.width, shot.height);
          step.coords = p;
          await tap(p.x, p.y, `${opts.sessionLabel} · tap (${p.x},${p.y})`);
          lines.push(formatExecuted("tap", `(${p.x}, ${p.y}) — ${step.reason}`));
          break;
        }
        case "swipe": {
          const s = cmd as { x1: number; y1: number; x2: number; y2: number; durationMs?: number };
          const a = await calibrateCoordinates(rescaleSpace(Number(s.x1), shot.width), rescaleSpace(Number(s.y1), shot.height), shot.width, shot.height);
          const b = await calibrateCoordinates(rescaleSpace(Number(s.x2), shot.width), rescaleSpace(Number(s.y2), shot.height), shot.width, shot.height);
          step.coords = { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
          await swipe(a.x, a.y, b.x, b.y, Math.max(200, Math.min(800, Number(s.durationMs ?? 400))), `${opts.sessionLabel} · swipe`);
          lines.push(formatExecuted("swipe", `(${a.x}, ${a.y}) → (${b.x}, ${b.y}) — ${step.reason}`));
          break;
        }
        case "type": {
          const t = cmd as { text: string };
          step.text = t.text.slice(0, 300);
          await typeText(t.text, `${opts.sessionLabel} · type`);
          lines.push(formatExecuted("type", `"${t.text.slice(0, 80)}${t.text.length > 80 ? "…" : ""}" — ${step.reason}`));
          break;
        }
        case "key": {
          const k = cmd as { key: string };
          const allowed = ["back", "home", "enter", "del", "recents"] as const;
          const keyName = allowed.find((n) => n === (k.key ?? "").toLowerCase());
          if (!keyName) throw new AdbError("key", `pilot requested unsupported key "${k.key}"`);
          step.key = keyName;
          await pressKey(keyName, `${opts.sessionLabel} · ${keyName}`);
          lines.push(formatExecuted("key", `${keyName} — ${step.reason}`));
          break;
        }
        case "wait": {
          // Slow-device honesty: give the guest time to finish rendering
          // before the next capture decides anything.
          const w = cmd as { ms?: number };
          const waitMs = Math.max(400, Math.min(5_000, Math.round(Number(w.ms ?? 1_500))));
          step.ms = waitMs;
          step.durationMs = 0;
          step.ok = true;
          lines.push(formatExecuted("wait", `${waitMs}ms — ${step.reason}`));
          await sleep(waitMs, opts.signal);
          emit({ type: "step", step });
          steps.push(step);
          continue;
        }
      }
      step.ok = true;
    } catch (err) {
      step.ok = false;
      step.error = err instanceof Error ? err.message : String(err);
      step.durationMs = Date.now() - t0;
      lines.push(`[pilot Failed]: ${cmd.action} — ${step.error}`);
      emit({ type: "step", step });
      ok = false;
      summary = `action "${cmd.action}" failed: ${step.error}`;
      emit({ type: "error", message: summary });
      break;
    }
    step.durationMs = Date.now() - t0;
    emit({ type: "step", step });
    steps.push(step);

    // Update the loop-breaker: identical consecutive actions escalate the
    // warning injected into the next model message.
    const sig = actionSignature(cmd);
    repeatCount = sig === lastSig ? repeatCount + 1 : 0;
    lastSig = sig;

    await sleep(settleFor(cmd.action), opts.signal);
    if (stepIndex === maxSteps) {
      summary = `step budget (${maxSteps}) exhausted before the pilot marked the goal done`;
      ok = false;
    }
  }

  const message = lines.length ? lines.join("\n") : summary || "no actions were executed";
  return { ok, message, steps, summary };
}

/** Reject slow VLM calls without leaking an unhandled rejection. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`vision model timed out after ${Math.round(ms / 1000)}s`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

/**
 * Entry point (spec: executeZAiCommand). Runs the bounded ReAct turn:
 * capture → decide → calibrate → REAL injection → verify, looping until the
 * model answers done or the budget is hit. Serialized: one pilot owns the
 * one real device — concurrent calls fail fast with PilotBusyError.
 */
export function executeZAiCommand(
  userInstruction: string,
  opts: { maxSteps?: number; signal?: AbortSignal; emit?: PilotEmit; sessionLabel?: string } = {},
): Promise<PilotResult> {
  const instruction = (userInstruction ?? "").trim().slice(0, INSTRUCTION_MAX);
  if (!instruction) return Promise.resolve({ ok: false, message: "empty instruction", steps: [], summary: "empty instruction" });
  if (inFlight) return Promise.reject(new PilotBusyError());
  const emit: PilotEmit = opts.emit ?? (() => undefined);
  const label = opts.sessionLabel ?? "AI pilot";
  inFlight = runTurn(instruction, emit, { maxSteps: opts.maxSteps, signal: opts.signal, sessionLabel: label })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

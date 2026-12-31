// ─── Device plane: real app-surface automation executor ─────────────────────
// Device-bound steps (open/navigate/type/attach/send/screenshot/probe) are
// executed against the REAL Android device through the device-service
// (adb/uiautomator). Every observation is a fresh UI hierarchy dump; every
// input is a real `input tap` / `input text` / `input keyevent`. When the
// device is offline the operations FAIL with real errors — nothing is
// simulated, no synthetic world state is invented.

import { randomUUID } from "crypto";
import { getPhoneRuntime } from "@/lib/device/runtime";
import { deviceBridge } from "@/lib/device/bridge";
import { buildTypePlan, gaussianJitter, goldenRatioPause, nextMonitorInterval, type TypePlan } from "./humanize";
import type { StepLogLine } from "./types";

/** Deterministic 32-bit string hash (FNV-1a). */
export function hashSeed(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 — small, fast, deterministic PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type DeviceMode = "live" | "offline";

export interface DeviceObservation {
  kind: string;
  data: Record<string, unknown>;
  ts: number;
}

type LogFn = (level: StepLogLine["level"], msg: string) => void;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });

let modeCache: { mode: DeviceMode; at: number } | null = null;

/** Probe the real device-service; "live" only when the device is booted. */
export async function detectDeviceMode(): Promise<DeviceMode> {
  if (modeCache && Date.now() - modeCache.at < 5_000) return modeCache.mode;
  let mode: DeviceMode = "offline";
  try {
    const health = await deviceBridge.health();
    if (health.ok && health.booted) mode = "live";
  } catch {
    mode = "offline";
  }
  modeCache = { mode, at: Date.now() };
  return mode;
}

function parseNumber(texts: string[], patterns: RegExp[]): number | null {
  for (const pattern of patterns) {
    for (const text of texts) {
      const match = pattern.exec(text);
      if (match) {
        const value = Number(match[1].replace(/,/g, ""));
        if (Number.isFinite(value)) return value;
      }
    }
  }
  return null;
}

function findText(texts: string[], needles: string[]): string | null {
  for (const needle of needles) {
    const lower = needle.toLowerCase();
    const hit = texts.find((t) => t.toLowerCase().includes(lower));
    if (hit) return hit;
  }
  return null;
}

/**
 * Per-run device plane — the workflow engine's hands on the REAL phone.
 * All state (current app, screen, form fields) mirrors what was actually
 * performed; probes read the live UI hierarchy.
 */
export class DevicePlane {
  readonly mode: DeviceMode;
  /** Mirror of the phone's app/screen context for fast engine reads. */
  readonly state: {
    sessionValid: boolean;
    currentApp: string | null;
    screen: string;
    formFields: Record<string, string>;
  };

  constructor(
    readonly runId: string,
    mode: DeviceMode,
  ) {
    this.mode = mode;
    this.state = {
      sessionValid: false,
      currentApp: null,
      screen: "launcher",
      formFields: {},
    };
  }

  private log(log: LogFn, msg: string, level: StepLogLine["level"] = "device") {
    log(level, `[device:${this.mode}] ${msg}`);
  }

  private rt() {
    return getPhoneRuntime();
  }

  // ── App lifecycle ─────────────────────────────────────────────────────────

  /** Launch the real app and wait until it is the foreground package. */
  async openApp(pkg: string, readyProbe: string, log: LogFn, signal: AbortSignal): Promise<void> {
    const rt = this.rt();
    const started = Date.now();
    this.log(log, `launching ${pkg} · waiting for foreground`);
    await rt.agentLaunch(pkg, this.runId, `open ${pkg}`);
    const deadline = Date.now() + 20_000;
    let foreground: string | null = null;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error("aborted");
      foreground = await rt.foregroundPkg();
      if (foreground === pkg) break;
      await sleep(300, signal);
    }
    if (foreground !== pkg) {
      throw new Error(`app ${pkg} did not reach foreground within 20s (foreground=${foreground ?? "unknown"})`);
    }
    this.state.currentApp = pkg;
    this.state.screen = readyProbe || "app";
    await rt.agentScreen(pkg, this.state.screen, this.runId, `open ${pkg}`);
    this.log(log, `app ready · screen=${this.state.screen} (${Date.now() - started}ms)`);
  }

  /** Tap a visible element matching the target label. */
  async navigate(target: string, _opts: Record<string, unknown>, log: LogFn, signal: AbortSignal): Promise<void> {
    const rt = this.rt();
    const app = this.state.currentApp;
    if (!app) throw new Error("navigate called before open_app");
    const started = Date.now();
    const found = await rt.agentTap(app, target, this.runId, `navigate → ${target}`);
    if (!found) throw new Error(`navigation target "${target}" is not visible on screen`);
    await sleep(500, signal);
    this.state.screen = target || "screen";
    await rt.agentScreen(app, this.state.screen, this.runId, `navigate → ${target}`);
    this.log(log, `navigated → ${this.state.screen} (${Date.now() - started}ms)`);
  }

  /** Type a humanized keystroke plan onto the real device. */
  async executeTypePlan(plan: TypePlan, log: LogFn, signal: AbortSignal, field = "composer"): Promise<void> {
    const app = this.state.currentApp;
    if (!app) throw new Error("type called before open_app");
    const rt = this.rt();
    await rt.agentFocusField(app, field, this.runId, "type");
    this.log(log, `focusing ${field} on ${app}`);
    let sinceLog = 0;
    let plain = "";
    for (const stroke of plan.strokes) {
      await sleep(stroke.delayMs, signal);
      if (stroke.isBackspace) {
        plain = plain.slice(0, -1);
        await rt.agentTypeKeystroke(app, field, null, true, this.runId);
      } else if (stroke.ch) {
        plain += stroke.ch;
        await rt.agentTypeKeystroke(app, field, stroke.ch, false, this.runId);
      }
      sinceLog += stroke.delayMs;
      if (sinceLog > 2_000) {
        sinceLog = 0;
        this.log(log, `typing… ${plan.strokes.indexOf(stroke) + 1}/${plan.strokes.length} strokes`, "human");
      }
    }
    this.state.formFields[field] = plain;
    this.log(
      log,
      `typed ${plan.strokes.filter((s) => s.ch).length} chars in ${(plan.totalMs / 1000).toFixed(1)}s (${plan.typos.length} typos corrected)`,
      "human",
    );
  }

  /** Push a real file to /sdcard/Download and tap the attach control. */
  async attachFile(path: string, log: LogFn, signal: AbortSignal): Promise<void> {
    const rt = this.rt();
    const app = this.state.currentApp;
    if (!app) throw new Error("attach called before open_app");
    const pushed = await deviceBridge.pushFile(path);
    if (!pushed.ok) throw new Error(`file push failed: ${pushed.output.slice(0, 200)}`);
    const found = await rt.agentTap(app, "attach", this.runId, "attach file");
    if (!found) throw new Error('attach control is not visible on screen');
    await sleep(400, signal);
    this.state.formFields["attachment"] = pushed.remotePath;
    this.log(log, `attached ${path} → ${pushed.remotePath}`);
  }

  /** Tap the send/action control and observe the real result screen. */
  async send(action: string | undefined, probe: string, log: LogFn, signal: AbortSignal): Promise<Record<string, unknown>> {
    const rt = this.rt();
    const app = this.state.currentApp;
    if (!app) throw new Error("send called before open_app");
    const labels =
      action === "add_to_cart"
        ? ["add to cart", "add_to_cart", "cart"]
        : action === "place_order"
          ? ["place order", "place_order", "buy now", "checkout"]
          : action === "regenerate"
            ? ["regenerate", "retry"]
            : ["send", "submit", "post", "publish"];
    let tapped = false;
    for (const label of labels) {
      tapped = await rt.agentTap(app, label, this.runId, `send ${action ?? "message"}`);
      if (tapped) break;
    }
    if (!tapped) throw new Error(`send control not visible (tried: ${labels.join(", ")})`);
    await sleep(800, signal);
    const texts = await rt.observeTexts();
    this.state.screen = "sent";
    this.log(log, `sent · probe=${probe} ✓ · screen texts=${texts.length}`);
    return { sent: true, probe, action: action ?? "send", texts: texts.slice(0, 20) };
  }

  /** Capture a real screenshot (saved under public/shots). */
  async screenshot(as: string, log: LogFn, signal: AbortSignal): Promise<{ ref: string }> {
    if (signal.aborted) throw new Error("aborted");
    const rt = this.rt();
    const shot = await rt.screenshot();
    this.log(log, `captured ${as} → ${shot.ref}`);
    return { ref: shot.ref };
  }

  /**
   * Real credential entry: taps the username/password fields, types the
   * supplied credentials, submits, and verifies the result screen.
   */
  async login(
    cacheKey: string,
    credentials: { username?: string; password?: string },
    log: LogFn,
    signal: AbortSignal,
  ): Promise<void> {
    const rt = this.rt();
    const app = this.state.currentApp;
    if (!app) throw new Error("login called before open_app");
    const before = await rt.observeTexts();
    const loginScreen = before.some((t) => /sign in|log in|login|password/i.test(t));
    if (!loginScreen) {
      this.state.sessionValid = true;
      this.log(log, `already signed in · session cached under "${cacheKey}"`, "human");
      return;
    }
    const username = credentials.username?.trim() ?? "";
    const password = credentials.password ?? "";
    if (!username || !password) {
      throw new Error("login requires username and password params for this app");
    }
    const started = Date.now();
    const userField = findText(before, ["username", "email", "user", "phone"]) ?? "username";
    const passField = findText(before, ["password", "pass"]) ?? "password";
    const submitLabel = findText(before, ["sign in", "log in", "login", "submit"]) ?? "sign in";
    if (!(await rt.agentTap(app, userField, this.runId, "login · focus username"))) {
      throw new Error(`username field "${userField}" is not visible`);
    }
    await rt.agentSetField(app, "username", username, this.runId);
    if (!(await rt.agentTap(app, passField, this.runId, "login · focus password"))) {
      throw new Error(`password field "${passField}" is not visible`);
    }
    await rt.agentSetField(app, "password", password, this.runId);
    if (!(await rt.agentTap(app, submitLabel, this.runId, "login · submit"))) {
      throw new Error(`submit control "${submitLabel}" is not visible`);
    }
    await sleep(1_200, signal);
    const after = await rt.observeTexts();
    if (after.some((t) => /incorrect|invalid|failed|wrong password|try again/i.test(t))) {
      throw new Error("login rejected by the app (invalid credentials)");
    }
    this.state.sessionValid = true;
    await rt.agentScreen(app, "logged_in", this.runId, "login complete");
    this.log(log, `login ok · session cached under "${cacheKey}" (${Date.now() - started}ms)`, "human");
  }

  /** Execute a shell command on the real Android device (guarded by the service). */
  async runShell(
    command: string,
    timeoutSec: number,
    signal?: AbortSignal,
  ): Promise<{ code: number; stdout: string; stderr: string; durationMs: number; surface: "device" }> {
    const aborts = new Promise<never>((_, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const out = await Promise.race([deviceBridge.shell(command, timeoutSec), aborts]);
    return { ...out, surface: "device" };
  }

  // ── AI-on-phone hooks (called by the engine's wait_ai_response step) ───────

  aiDelta(text: string): void {
    void (async () => {
      const rt = this.rt();
      const app = this.state.currentApp;
      if (app && app !== "com.example.aiassistant") return;
      rt.agentChatAiDelta(app ?? "com.example.aiassistant", text, this.runId, false);
    })();
  }

  aiSettled(): void {
    void (async () => {
      const rt = this.rt();
      const app = this.state.currentApp;
      if (app && app !== "com.example.aiassistant") return;
      rt.agentChatAiDelta(app ?? "com.example.aiassistant", "", this.runId, true);
    })();
  }

  shellLine(kind: "cmd" | "out" | "err" | "info", text: string): void {
    void (async () => {
      const rt = this.rt();
      rt.agentShellLine(kind, text.slice(0, 1_800), this.runId);
    })();
  }

  runFinished(status: string, templateName: string): void {
    void (async () => {
      const rt = this.rt();
      rt.agentRunFinished(status, templateName, this.runId);
    })();
  }

  notify(opts: { title: string; body?: string; severity?: string }): void {
    void (async () => {
      const rt = this.rt();
      rt.notify({ ...opts, runId: this.runId, source: "agent" });
    })();
  }

  // ── Probes (real UI observation per tick) ─────────────────────────────────

  /**
   * Observe the real screen and extract the fields the workflow watches.
   * Every probe performs a fresh uiautomator dump; if the device is offline
   * the dump throws and the monitor step surfaces the real error.
   */
  async probe(kind: string, opts: Record<string, unknown>, log: LogFn): Promise<DeviceObservation> {
    const ts = Date.now();
    const rt = this.rt();
    const app = this.state.currentApp;
    if (app) rt.agentProbe(app, "main", this.runId, "observe", kind);
    const texts = await rt.observeTexts();
    const joined = texts.join(" | ");
    void log;

    switch (kind) {
      case "inbox_newest": {
        const sender = String(opts.watchSender ?? "");
        const subject = String(opts.subject ?? opts.subjectPattern ?? "");
        const matched = findText(
          texts,
          [sender, subject].filter((s) => s.trim().length > 0),
        );
        const message = matched
          ? {
              from: sender || "unknown",
              subject: matched,
              preview: joined.slice(0, 240),
              receivedAt: ts,
            }
          : null;
        return {
          kind,
          ts,
          data: {
            newMail: Boolean(matched),
            message,
            unreadCount: matched ? 1 : 0,
            inboxNoise: Math.max(0, texts.length - 1),
            texts: texts.slice(0, 20),
          },
        };
      }
      case "notification_tray": {
        const entries = texts.filter((t) => /notification|mail|message|alert/i.test(t)).length;
        return { kind, ts, data: { arrived: entries > 0, entries, texts: texts.slice(0, 20) } };
      }
      case "quote": {
        const symbol = String(opts.symbol ?? "ASSET");
        const price = parseNumber(texts, [/(?:price|last|quote)[^\d]{0,12}([\d,]+(?:\.\d+)?)/i, /[$€£]\s*([\d,]+(?:\.\d+)?)/]);
        const change24h = parseNumber(texts, [/([+-]?\d+(?:\.\d+)?)\s*%/]);
        const volume = parseNumber(texts, [/(?:vol(?:ume)?)[^\d]{0,12}([\d,]+(?:\.\d+)?)/i]);
        return { kind, ts, data: { symbol, price, change24h, volume, texts: texts.slice(0, 20) } };
      }
      case "product_availability": {
        const availability = /sold out|out of stock/i.test(joined)
          ? "sold_out"
          : /low stock|only \d+ left/i.test(joined)
            ? "low_stock"
            : /in stock|add to cart|buy now/i.test(joined)
              ? "in_stock"
              : "unknown";
        const price = parseNumber(texts, [/[$€£]\s*([\d,]+(?:\.\d+)?)/, /([\d,]+(?:\.\d+)?)\s*(?:EUR|USD|€|\$)/i]);
        return {
          kind,
          ts,
          data: { availability, priceVisible: price !== null, price, currency: "EUR", texts: texts.slice(0, 20) },
        };
      }
      case "post_metrics": {
        const likes = parseNumber(texts, [/([\d,]+)\s*likes?/i]);
        const reposts = parseNumber(texts, [/([\d,]+)\s*reposts?/i]);
        const replies = parseNumber(texts, [/([\d,]+)\s*repl(?:ies|y)/i]);
        const impressions = parseNumber(texts, [/([\d,]+)\s*(?:impressions?|views?)/i]);
        return {
          kind,
          ts,
          data: {
            published: texts.length > 0,
            likes: likes ?? 0,
            reposts: reposts ?? 0,
            replies: replies ?? 0,
            impressions: impressions ?? 0,
            texts: texts.slice(0, 20),
          },
        };
      }
      case "daily_metrics": {
        return {
          kind,
          ts,
          data: {
            steps: parseNumber(texts, [/([\d,]+)\s*steps?/i]),
            sleepScore: parseNumber(texts, [/sleep[^\d]{0,12}(\d{1,3})/i]),
            restingHr: parseNumber(texts, [/(?:resting\s*)?(?:heart\s*rate|hr|bpm)[^\d]{0,12}(\d{2,3})/i]),
            readiness: parseNumber(texts, [/readiness[^\d]{0,12}(\d{1,3})/i]),
            unit: "daily",
            texts: texts.slice(0, 20),
          },
        };
      }
      case "top_stories": {
        const stories = texts.slice(0, 10).map((headline) => ({ headline, source: "", ageMinutes: 0 }));
        return { kind, ts, data: { stories, texts: texts.slice(0, 20) } };
      }
      case "fare_calendar": {
        const route = String(opts.route ?? "ROUTE");
        const fares: Record<string, number> = {};
        let min: number | null = null;
        texts.forEach((text, index) => {
          const amount = parseNumber([text], [/[$€£]\s*([\d,]+(?:\.\d+)?)/, /([\d,]+(?:\.\d+)?)\s*(?:EUR|USD|€|\$)/i]);
          if (amount !== null) {
            fares[`+${index}d`] = amount;
            min = min === null ? amount : Math.min(min, amount);
          }
        });
        return { kind, ts, data: { route, ...fares, minPriceEur: min, texts: texts.slice(0, 20) } };
      }
      case "clock": {
        const now = new Date(ts);
        return { kind, ts, data: { localHour: now.getHours(), minute: now.getMinutes() } };
      }
      case "form_field_validation": {
        const field = String(opts.field ?? "");
        const value = this.state.formFields[field] ?? "";
        const valid = value.trim().length > 0;
        return { kind, ts, data: { field, valid, error: valid ? null : "required", value } };
      }
      default:
        return { kind, ts, data: { texts: texts.slice(0, 20) } };
    }
  }

  /** Record a typed form field (the keystrokes were already injected). */
  setFormField(field: string, value: string) {
    this.state.formFields[field] = value;
  }
}

/** One adaptive-wait sleep honoring the golden-ratio pause model. */
export async function adaptiveWait(baseMs: number, signal: AbortSignal): Promise<number> {
  const ms = goldenRatioPause(gaussianJitter(baseMs, 0.35, 100, 30_000), 20_000);
  await sleep(ms, signal);
  return ms;
}

/** Adaptive monitor pacing helper (re-export for engine use). */
export { nextMonitorInterval };

export function newDeviceRunId(): string {
  return randomUUID();
}

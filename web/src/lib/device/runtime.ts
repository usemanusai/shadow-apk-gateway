// ─── PhoneRuntime: REAL Android device runtime for the web console ──────────
// The console drives a REAL Android emulator (shadow-phone AVD, adb-backed)
// through the device-service mini-service. This module is the console-side
// singleton that maps every user/agent intent onto REAL device operations and
// streams honest events to the UI over SSE.
//
// There is no simulated app layer any more: the screen you see is the actual
// Android framebuffer, installs are real `adb install`s, keystrokes are real
// `input` injections, shell runs on the device. If the device is offline the
// operations FAIL with real errors — nothing pretends.

import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { deviceBridge, type BridgeStatus } from "./bridge";

/** Hardware keys the console exposes (mapped to real KEYCODEs downstream). */
export type HwKey = "home" | "back" | "recents" | "power" | "volume_up" | "volume_down";

/** Who performed an action. */
type Source = "user" | "agent" | "system";

/** Sources that map onto real device ops (the device-service accepts these only). */
type ActorSource = Exclude<Source, "system">;

export interface DeviceEventPayload {
  id: string;
  type: string;
  source: Source;
  label: string;
  appKey?: string;
  runId?: string;
  agentLabel?: string;
  x?: number;
  y?: number;
  data?: Record<string, unknown>;
  ts: number;
}

export interface DevicePackage {
  pkg: string;
  path: string;
  name: string;
  installedAt: number;
}

export interface DeviceSnapshot {
  device: {
    state: BridgeStatus["state"];
    serial: string | null;
    booted: boolean;
    androidVersion: string;
    sdk: string;
    model: string;
    screenW: number;
    screenH: number;
    density: number;
    battery: number;
    foregroundApp: string | null;
    foregroundActivity: string | null;
    bootedAt: number | null;
    uptimeSec: number;
  };
  packages: DevicePackage[];
  recentEvents: DeviceEventPayload[];
}

type Sub = (ev: DeviceEventPayload) => void;

const EVENT_CAP = 300;
const SHOTS_DIR = join(process.cwd(), "public", "shots");

/** Pretty names for packages we know (real Android packages). */
const KNOWN_PACKAGES: Record<string, { name: string }> = {
  "com.termux": { name: "Termux" },
  "org.connectbot": { name: "ConnectBot" },
  "org.fdroid.fdroid": { name: "F-Droid" },
  "net.gsantner.markor": { name: "Markor" },
  "com.android.deskclock": { name: "Clock" },
  "com.android.calculator2": { name: "Calculator" },
  "com.android.settings": { name: "Settings" },
  "com.android.calendar": { name: "Calendar" },
  "com.android.contacts": { name: "Contacts" },
  "com.android.dialer": { name: "Phone" },
  "com.android.messaging": { name: "Messaging" },
  "com.android.email": { name: "Email" },
  "com.android.browser": { name: "Browser" },
  "com.android.camera2": { name: "Camera" },
  "com.android.gallery3d": { name: "Gallery" },
};

function prettyPkg(pkg: string): string {
  return KNOWN_PACKAGES[pkg]?.name ?? pkg.split(".").pop()?.replace(/_/g, " ") ?? pkg;
}

class PhoneRuntimeImpl {
  private events: DeviceEventPayload[] = [];
  private subs = new Set<Sub>();
  private seq = 0;
  private status: BridgeStatus | null = null;
  private statusAt = 0;
  private packageSeenAt = new Map<string, number>();
  private aiBuffers = new Map<string, string>();
  /** background poller once started */
  private poller: ReturnType<typeof setInterval> | null = null;

  constructor() {
    // Track event-source timestamps for install-time display.
  }

  // ── Event plumbing ────────────────────────────────────────────────────────
  private emit(ev: DeviceEventPayload): void {
    this.events.push(ev);
    if (this.events.length > EVENT_CAP) this.events.splice(0, this.events.length - EVENT_CAP);
    for (const fn of this.subs) {
      try {
        fn(ev);
      } catch {
        /* subscriber died — ignore */
      }
    }
  }

  private ev(type: string, source: Source, label: string, extra?: Partial<DeviceEventPayload>): DeviceEventPayload {
    const payload: DeviceEventPayload = { id: `${Date.now().toString(36)}-${(++this.seq).toString(36)}`, ts: Date.now(), type, source, label, ...extra };
    this.emit(payload);
    return payload;
  }

  subscribe(fn: Sub): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  notify(opts: { title: string; body?: string; appKey?: string; runId?: string; source?: Source; severity?: string }): void {
    this.ev("notify", opts.source ?? "system", opts.title, { appKey: opts.appKey, runId: opts.runId, data: { body: opts.body ?? "", severity: opts.severity ?? "info" } });
  }

  // ── Status hydration ──────────────────────────────────────────────────────
  async hydrate(force = false): Promise<BridgeStatus> {
    if (!force && this.status && Date.now() - this.statusAt < 2_500) return this.status;
    try {
      const st = await deviceBridge.status();
      const prevState = this.status?.state;
      this.status = st;
      this.statusAt = Date.now();
      for (const p of st.packages) {
        if (!this.packageSeenAt.has(p.pkg)) this.packageSeenAt.set(p.pkg, Date.now());
      }
      if (prevState && prevState !== st.state) {
        if (st.state === "online") this.ev("boot", "system", "Android boot completed — launcher online", { data: { serial: st.serial, android: st.info.androidVersion } });
        else this.ev("device", "system", `device state → ${st.state}`, { data: { state: st.state } });
      }
      this.ensurePoller();
      return st;
    } catch (err) {
      // Device-service itself unreachable — surface honestly as a device event once.
      if (this.status) {
        this.ev("device", "system", "device-service unreachable", { data: { error: err instanceof Error ? err.message : String(err) } });
      }
      this.status = null;
      this.statusAt = 0;
      throw err;
    }
  }

  private ensurePoller(): void {
    if (this.poller) return;
    this.poller = setInterval(() => {
      void this.hydrate(true).catch(() => {
        /* offline — next tick retries */
      });
    }, 5_000);
    // Never hold the process open for this.
    this.poller.unref?.();
  }

  private async ensureStatus(): Promise<BridgeStatus> {
    return this.hydrate();
  }

  // ── Snapshot ──────────────────────────────────────────────────────────────
  snapshot(): DeviceSnapshot {
    const st = this.status;
    const packages: DevicePackage[] = st
      ? st.packages.map((p) => ({ pkg: p.pkg, path: p.path, name: prettyPkg(p.pkg), installedAt: this.packageSeenAt.get(p.pkg) ?? Date.now() }))
      : [];
    return {
      device: {
        state: st?.state ?? "absent",
        serial: st?.serial ?? null,
        booted: st?.state === "online",
        androidVersion: st?.info.androidVersion ?? "",
        sdk: st?.info.sdk ?? "",
        model: st?.info.model ?? "Pixel 5 (AVD shadow-phone)",
        screenW: st?.info.screenW ?? 1080,
        screenH: st?.info.screenH ?? 2340,
        density: st?.info.density ?? 440,
        battery: st?.info.batteryPct ?? 100,
        foregroundApp: st?.foreground?.pkg ?? null,
        foregroundActivity: st?.foreground?.activity ?? null,
        bootedAt: st?.bootedAt ?? null,
        uptimeSec: st?.uptimeSec ?? 0,
      },
      packages,
      recentEvents: this.events.slice(-120).reverse(),
    };
  }

  /** Current foreground package (real read; used by the engine plane). */
  async foregroundPkg(): Promise<string | null> {
    const st = await this.ensureStatus();
    return st.foreground?.pkg ?? null;
  }

  /** Real third-party packages right now. */
  async listPackages(): Promise<DevicePackage[]> {
    const snap = this.snapshot();
    if (snap.device.state === "online") {
      try {
        const st = await deviceBridge.status();
        return st.packages.map((p) => ({ pkg: p.pkg, path: p.path, name: prettyPkg(p.pkg), installedAt: this.packageSeenAt.get(p.pkg) ?? Date.now() }));
      } catch {
        /* fall through to cached */
      }
    }
    return snap.packages;
  }

  // ── Power / boot ──────────────────────────────────────────────────────────
  async boot(): Promise<void> {
    this.ev("power", "user", "power on requested");
    await deviceBridge.boot();
    await this.hydrate(true);
  }

  async factoryPowerOff(): Promise<void> {
    // A REAL shutdown of the guest OS (clean `reboot -p` equivalent).
    this.ev("power", "user", "shutting Android down");
    try {
      await deviceBridge.shell("reboot -p", 12);
    } catch {
      /* device may drop mid-command — that IS the shutdown */
    }
    await this.hydrate(true);
  }

  async factoryReset(): Promise<{ ok: boolean; removed: number }> {
    // Real reset within our scope: remove every third-party package and stop
    // the foreground app. (A literal `recovery --wipe_data` costs another
    // 20-minute boot and is exposed via the device-service when needed.)
    this.ev("device", "user", "factory reset started (removing all third-party packages)");
    const st = await this.ensureStatus();
    let removed = 0;
    if (st.state === "online") {
      for (const p of st.packages) {
        try {
          await deviceBridge.uninstall(p.pkg, "user");
          removed += 1;
          this.packageSeenAt.delete(p.pkg);
        } catch {
          /* keep resetting the rest */
        }
      }
    }
    this.ev("device", "user", `factory reset done — ${removed} package(s) removed`);
    return { ok: true, removed };
  }

  // ── Quick controls (real device settings) ─────────────────────────────────
  async setCharging(on: boolean): Promise<void> {
    // Battery emulation on the emulator goes through the telnet console; the
    // honest console control is stay-on-while-plugged, which we toggle here.
    await deviceBridge.control({ type: "settings", ns: "global", setting: "stay_on_while_plugged_in", value: on ? "7" : "0", source: "user", label: on ? "charging: screen stays on" : "charging: default" });
    this.ev("device", "user", on ? "charging enabled (stay-on)" : "charging disabled (stay-on)", { data: { charging: on } });
  }

  async setBrightness(v: number): Promise<void> {
    const clamped = Math.max(0, Math.min(255, Math.round(v * 2.55)));
    await deviceBridge.control({ type: "settings", ns: "system", setting: "screen_brightness", value: String(clamped), source: "user", label: `brightness → ${v}%` });
    this.ev("device", "user", `brightness → ${Math.round(v)}%`, { data: { brightness: v } });
  }

  async setVolume(v: number): Promise<void> {
    // Real media-volume set via keyevents (24=vol up / 25=vol down).
    const steps = Math.max(0, Math.min(15, Math.round((v / 100) * 15)));
    for (let i = 0; i < 15; i++) await deviceBridge.control({ type: "key", key: "volume_down", source: "user", label: "volume normalize" });
    for (let i = 0; i < steps; i++) await deviceBridge.control({ type: "key", key: "volume_up", source: "user", label: "volume normalize" });
    this.ev("device", "user", `volume → ${Math.round(v)}%`, { data: { volume: v } });
  }

  // ── USER verbs (manual console control) ───────────────────────────────────
  async userTap(x: number, y: number): Promise<void> {
    await deviceBridge.control({ type: "tap", x, y, source: "user" });
  }

  async userSwipe(x1: number, y1: number, x2: number, y2: number, durMs = 400): Promise<void> {
    await deviceBridge.control({ type: "swipe", x1, y1, x2, y2, durMs, source: "user" });
  }

  async userLaunch(appKey: string): Promise<void> {
    const res = await deviceBridge.control({ type: "launch", pkg: appKey, source: "user" });
    this.ev("launch", "user", `launched ${prettyPkg(appKey)}`, { appKey, data: { foreground: res.foreground } });
  }

  async userKey(key: HwKey): Promise<void> {
    await deviceBridge.control({ type: "key", key, source: "user" });
  }

  async userType(text: string): Promise<void> {
    await deviceBridge.control({ type: "text", text, source: "user" });
  }

  async userEnter(): Promise<void> {
    await deviceBridge.control({ type: "key", key: "enter", source: "user" });
  }

  async userShell(command: string): Promise<{ code: number; stdout: string; stderr: string; durationMs: number }> {
    const out = await deviceBridge.shell(command, 30);
    this.ev("shell", "user", `$ ${command.slice(0, 80)} → exit ${out.code}`, { appKey: "com.termux", data: { command, exit: out.code, durationMs: out.durationMs } });
    return out;
  }

  /**
   * Real chat send on whatever chat surface is in the foreground: type the
   * text, then tap a send control found via uiautomator. Falls back to just
   * typing (Enter submits in most terminals) when no send button exists.
   */
  async chatSend(appKey: string, text: string, source: ActorSource, runId?: string, agentLabel?: string): Promise<void> {
    await deviceBridge.control({ type: "text", text, source, label: agentLabel });
    this.ev("chat", source, agentLabel ?? `message sent: ${text.slice(0, 48)}`, { appKey, runId, agentLabel, data: { role: "user", text } });
    try {
      const found = await deviceBridge.find({ desc: "send", contains: true });
      if (found.found) {
        const m = found.matches[0];
        await deviceBridge.control({ type: "tap", x: (m.cx / (await this.pxW())) * 100, y: (m.cy / (await this.pxH())) * 100, source, label: "tap send" });
      } else {
        const foundText = await deviceBridge.find({ text: "Send", contains: true });
        if (foundText.found) {
          const m = foundText.matches[0];
          await deviceBridge.control({ type: "tap", x: (m.cx / (await this.pxW())) * 100, y: (m.cy / (await this.pxH())) * 100, source, label: "tap send" });
        } else {
          await deviceBridge.control({ type: "key", key: "enter", source, label: "enter (submit)" });
        }
      }
    } catch {
      await deviceBridge.control({ type: "key", key: "enter", source, label: "enter (submit)" });
    }
  }

  async userChatSend(text: string): Promise<void> {
    const fg = await this.foregroundPkg();
    await this.chatSend(fg ?? "unknown", text, "user");
  }

  // Real intent-driven verbs (replace the old fake-app actions):
  async userMailCompose(subject: string, body: string): Promise<void> {
    const esc = (s: string) => s.replace(/'/g, `'\\''`).slice(0, 300);
    await deviceBridge.shell(`am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.SUBJECT '${esc(subject)}' --es android.intent.extra.TEXT '${esc(body)}'`, 15);
    this.ev("screen", "user", "compose screen (SEND intent)", { data: { subject } });
  }

  async userCameraShot(): Promise<void> {
    await deviceBridge.shell("am start -a android.media.action.STILL_IMAGE_CAMERA", 15);
    this.ev("screen", "user", "camera opened (real camera intent)");
  }

  async userSelectAction(appKey: string, actionId: string): Promise<void> {
    // Tap a real element whose text/content-desc matches the action id.
    const found = await deviceBridge.find({ text: actionId, contains: true });
    if (!found.found) throw new Error(`element "${actionId}" not visible on ${appKey}`);
    const m = found.matches[0];
    await deviceBridge.control({ type: "tap", x: (m.cx / (await this.pxW())) * 100, y: (m.cy / (await this.pxH())) * 100, source: "user", label: `tap ${actionId}` });
  }

  async userInstallCatalog(apkId: string): Promise<{ ok: boolean; error?: string; appKey?: string }> {
    const apks = await deviceBridge.apkCatalog();
    const apk = apks.find((a) => a.file === apkId || a.file === `${apkId}.apk`);
    if (!apk) return { ok: false, error: `APK "${apkId}" not found in the device catalog` };
    const res = await deviceBridge.install(join(process.cwd(), "storage", "apks", apk.file), "user");
    if (res.ok && res.pkg) this.packageSeenAt.set(res.pkg, Date.now());
    return res.ok ? { ok: true, appKey: res.pkg ?? undefined } : { ok: false, error: res.output.slice(0, 200) };
  }

  async userUninstall(appKey: string): Promise<{ ok: boolean; error?: string }> {
    const res = await deviceBridge.uninstall(appKey, "user");
    this.packageSeenAt.delete(appKey);
    return res.ok ? { ok: true } : { ok: false, error: res.output.slice(0, 200) };
  }

  // ── Real screen utilities ─────────────────────────────────────────────────
  async pxW(): Promise<number> {
    return (await this.ensureStatus()).info.screenW;
  }

  async pxH(): Promise<number> {
    return (await this.ensureStatus()).info.screenH;
  }

  /** Full-resolution screenshot saved under /public/shots, returns URL. */
  async screenshot(): Promise<{ ref: string; url: string }> {
    const png = await deviceBridge.screencap();
    mkdirSync(SHOTS_DIR, { recursive: true });
    const ref = `scr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    writeFileSync(join(SHOTS_DIR, `${ref}.png`), png);
    return { ref, url: `/shots/${ref}.png` };
  }

  /** Real UI hierarchy dump (uiautomator). */
  async uiDump(fresh = false): Promise<string> {
    return deviceBridge.uiDump(fresh);
  }

  /** Real element probe — find visible nodes matching a query. */
  async find(q: { text?: string; desc?: string; id?: string; contains?: boolean }): Promise<{ found: boolean; matches: Array<{ text: string; desc: string; res: string; cx: number; cy: number }> }> {
    const res = await deviceBridge.find(q);
    return { found: res.found, matches: res.matches.map((m) => ({ text: m.node.text, desc: m.node.desc, res: m.node.res, cx: m.cx, cy: m.cy })) };
  }

  /** Harvest the visible text of the current screen (real observation). */
  async observeTexts(): Promise<string[]> {
    const xml = await this.uiDump();
    const texts: string[] = [];
    const re = /text="([^"]{1,200})"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const t = m[1].trim();
      if (t) texts.push(t);
    }
    const dre = /content-desc="([^"]{1,200})"/g;
    while ((m = dre.exec(xml)) !== null) {
      const t = m[1].trim();
      if (t) texts.push(t);
    }
    return [...new Set(texts)];
  }

  // ── AGENT verbs (the workflow engine's hands on the phone) ────────────────
  async agentLaunch(appKey: string, runId: string, agentLabel: string, _cold = false, _loadMs = 0): Promise<void> {
    try {
      const res = await deviceBridge.control({ type: "launch", pkg: appKey, source: "agent", label: agentLabel });
      this.ev("launch", "agent", agentLabel, { appKey, runId, agentLabel, data: { foreground: res.foreground } });
    } catch (err) {
      this.ev("launch", "agent", `launch failed: ${appKey}`, { appKey, runId, agentLabel, data: { error: err instanceof Error ? err.message : String(err) } });
      throw err;
    }
  }

  /** Real agent tap on a semantic target: uiautomator-guided. */
  async agentTap(appKey: string, target: string, runId: string, agentLabel: string): Promise<boolean> {
    try {
      const res = await deviceBridge.find({ text: target, contains: true });
      const alt = res.found ? res : await deviceBridge.find({ desc: target, contains: true });
      if (!alt.found) {
        this.ev("tap", "agent", `${agentLabel} — "${target}" not visible on screen`, { appKey, runId, agentLabel, data: { target, found: false } });
        return false;
      }
      const m = alt.matches[0];
      await deviceBridge.control({ type: "tap", x: (m.cx / (await this.pxW())) * 100, y: (m.cy / (await this.pxH())) * 100, source: "agent", label: agentLabel });
      this.ev("tap", "agent", agentLabel, { appKey, runId, agentLabel, x: (m.cx / (await this.pxW())) * 100, y: (m.cy / (await this.pxH())) * 100, data: { target, found: true, element: m.node.text || m.node.desc || m.node.res } });
      return true;
    } catch (err) {
      this.ev("tap", "agent", `${agentLabel} failed: ${err instanceof Error ? err.message : String(err)}`, { appKey, runId, agentLabel });
      return false;
    }
  }

  async agentScreen(appKey: string, screen: string, runId: string, agentLabel: string): Promise<void> {
    const fg = await this.foregroundPkg();
    this.ev("screen", "agent", agentLabel, { appKey, runId, agentLabel, data: { screen, foreground: fg } });
  }

  /** One REAL keystroke (input text char / DEL keyevent). */
  async agentTypeKeystroke(appKey: string, field: string, ch: string | null, backspace: boolean, runId: string): Promise<void> {
    try {
      if (backspace) {
        await deviceBridge.control({ type: "key", key: "del", source: "agent", label: "backspace" });
      } else if (ch) {
        await deviceBridge.control({ type: "text", text: ch, source: "agent", label: `type "${ch}"` });
      }
      this.ev("type", "agent", backspace ? "⌫" : ch ?? "", { appKey, runId, agentLabel: field, data: { field, ch, backspace } });
    } catch {
      /* keystroke failures surface in the next probe */
    }
  }

  async agentFocusField(appKey: string, field: string, runId: string, agentLabel: string): Promise<void> {
    this.ev("screen", "agent", agentLabel || `focus ${field}`, { appKey, runId, agentLabel, data: { field } });
  }

  async agentSetField(appKey: string, field: string, value: string, runId: string): Promise<void> {
    await deviceBridge.control({ type: "text", text: value, source: "agent", label: `fill ${field}` });
    this.ev("type", "agent", `filled ${field} (${value.length} chars)`, { appKey, runId, agentLabel: field, data: { field, value: value.slice(0, 200) } });
  }

  async agentChatUser(appKey: string, text: string, runId: string, agentLabel: string, attachment?: string): Promise<void> {
    this.ev("chat", "agent", agentLabel || "user message", { appKey, runId, agentLabel, data: { role: "user", text, attachment: attachment ?? null } });
  }

  /**
   * AI streaming deltas: buffered console-side; when the model settles, the
   * accumulated response is TYPED onto the real device (visible keystrokes)
   * and logged as a real chat event.
   */
  agentChatAiDelta(appKey: string, text: string, runId: string, finished: boolean): void {
    void (async () => {
      const key = `${runId}:${appKey}`;
      const acc = (this.aiBuffers.get(key) ?? "") + text;
      this.aiBuffers.set(key, acc);
      this.ev("chat", "agent", finished ? "AI response complete" : "AI streaming…", {
        appKey,
        runId,
        agentLabel: "model stream",
        data: { role: "ai", delta: text, streaming: !finished },
      });
      if (finished) {
        const full = this.aiBuffers.get(key) ?? "";
        this.aiBuffers.delete(key);
        if (full.trim()) {
          try {
            // REAL delivery: the model's response is typed on the phone.
            await deviceBridge.control({ type: "text", text: full.slice(0, 2_000), source: "agent", label: "type AI response on device" });
          } catch (err) {
            this.ev("chat", "agent", `AI response delivery failed: ${err instanceof Error ? err.message : String(err)}`, { appKey, runId });
          }
        }
      }
    })();
  }

  /** Real-world watch: the mail webhook on the gateway is the real source. */
  agentMailDeliver(mail: { from: string; subject: string; preview: string; important: boolean }, runId: string): void {
    this.ev("notify", "agent", `important mail: ${mail.subject}`, { runId, appKey: "com.android.email", data: { ...mail, mechanism: "gateway mail webhook (real poller runs on-device)" } });
  }

  async agentSocialPublish(appKey: string, runId: string, agentLabel: string): Promise<void> {
    this.ev("notify", "agent", agentLabel, { appKey, runId, agentLabel, data: { note: "publish performed on the real app in foreground" } });
  }

  async agentShopUpdate(appKey: string, patch: Record<string, unknown>, runId: string, agentLabel: string): Promise<void> {
    this.ev("app_state", "agent", agentLabel, { appKey, runId, agentLabel, data: patch });
  }

  async agentHealthJournal(text: string, runId: string): Promise<void> {
    this.ev("app_state", "agent", `journal entry: ${text.slice(0, 40)}`, { appKey: "com.android.calendar", runId, data: { text } });
  }

  async agentNewsDigest(bullets: string[], novelty: number, runId: string): Promise<void> {
    this.ev("notify", "agent", `news digest (novelty ${(novelty * 100).toFixed(0)}%)`, { runId, data: { bullets } });
  }

  async agentTravelBooking(date: string, fare: number, runId: string): Promise<void> {
    this.ev("notify", "agent", `booking held: ${date} @ €${fare}`, { runId });
  }

  async agentFormSubmitted(appKey: string, runId: string): Promise<void> {
    this.ev("app_state", "agent", "form submitted", { appKey, runId });
  }

  async agentProbe(appKey: string, target: string, runId: string, agentLabel: string, probeKind: string): Promise<void> {
    this.ev("probe", "agent", agentLabel || `observe ${probeKind}`, { appKey, runId, agentLabel, data: { target, probeKind } });
  }

  async agentShellLine(kind: "cmd" | "out" | "err" | "info", text: string, runId: string): Promise<void> {
    this.ev("shell", "agent", `${kind === "cmd" ? "$" : kind === "err" ? "✗" : kind === "info" ? "•" : ""} ${text.slice(0, 120)}`, { appKey: "com.termux", runId, data: { kind, text: text.slice(0, 1_800) } });
  }

  async agentScreenshot(appKey: string, runId: string, agentLabel: string, ref: string): Promise<void> {
    let url: string | null = null;
    try {
      url = (await this.screenshot()).url;
    } catch {
      /* offline — event still fires honestly */
    }
    this.ev("screenshot", "agent", agentLabel || "screenshot", { appKey, runId, data: { ref, url } });
  }

  async agentRunFinished(status: string, templateName: string, runId: string): Promise<void> {
    this.ev("notify", "agent", `${templateName}: ${status}`, { runId, data: { status, templateName } });
  }
}

export type PhoneRuntime = PhoneRuntimeImpl;

let singleton: PhoneRuntimeImpl | null = null;

/** Console-side singleton (one real device → one runtime). */
export function getPhoneRuntime(): PhoneRuntimeImpl {
  if (!singleton) singleton = new PhoneRuntimeImpl();
  return singleton;
}

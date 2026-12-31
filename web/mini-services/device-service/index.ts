// ─── Shadow Gateway · REAL Android Device Service ───────────────────────────
// Bridges the web console to a REAL Android emulator (shadow-phone AVD) that
// runs in software-emulation mode (no KVM in this sandbox — TCG, user-space).
//
// EVERYTHING here is real: real Android boot (watched via getprop stages),
// real APK installation (`adb install`), real touch injection (`input tap` /
// `swipe` / `text` / `keyevent`), real screen capture streamed to browsers
// (MJPEG baseline stream + on-demand H.264 `screenrecord` live stream),
// real shell (guarded), real uiautomator UI dumps for element probing.
//
// Ports (damru-service owns 17310/17311 — do not collide):
//   :17312 socket.io (public via Caddy ?XTransformPort=17312)
//   :17313 internal REST (localhost-only, consumed by the Next.js API routes)
//
// Socket events: device:status · device:frame · device:live-chunk ·
//                device:event · device:apps · device:boot · presence:count
// REST: /health /status /control /install-upload /install /uninstall /shell
//       /screencap /ui-dump /find /settings /apk-catalog /boot /live

import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { Server } from "socket.io";
import { isAuthorizedHeaders } from "../auth";
import { XMLParser } from "fast-xml-parser";
import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "child_process";
import { execFile } from "child_process";
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join, basename } from "path";
import net from "net";
import zlib from "zlib";

// ── Paths (env-overridable; defaults are relative to the web/ checkout) ─────
const ROOT = process.env.DEVICE_SERVICE_ROOT ?? process.cwd();
const LOG_DIR = process.env.DEVICE_LOG_DIR ?? join(ROOT, "logs");
const LOCK_FILE = process.env.DEVICE_LOCK_FILE ?? join(LOG_DIR, "device-service.lock");

// ── Process singleton lock ───────────────────────────────────────────────────
// bun --hot re-executes this module into NEW worker processes on every file
// change; without a lock, old and new instances race for adb and the ports.
// The first instance owns the lock; later ones exit immediately.
function acquireSingletonLock(): boolean {
  const claim = (): boolean => {
    try {
      const fd = openSync(LOCK_FILE, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  };
  if (claim()) return true;
  try {
    const owner = Number(readFileSync(LOCK_FILE, "utf8").trim());
    if (owner > 0 && owner !== process.pid) {
      try {
        process.kill(owner, 0); // ESRCH → dead owner
      } catch {
        // stale lock from a dead instance — replace it
        try {
          unlinkSync(LOCK_FILE);
        } catch {
          /* another racer replaced it */
        }
        return claim();
      }
      return false; // a live instance owns the service
    }
  } catch {
    /* unreadable lock — try to replace */
    try {
      unlinkSync(LOCK_FILE);
    } catch {
      /* ignore */
    }
    return claim();
  }
  return false;
}
if (!acquireSingletonLock()) {
  console.log(`[device-svc ${new Date().toISOString()}] another instance owns the service — exiting`);
  process.exit(0);
}

// ── Constants ────────────────────────────────────────────────────────────────
const SOCKET_PORT = Number(process.env.DEVICE_SOCKET_PORT ?? 17312);
const REST_PORT = Number(process.env.DEVICE_REST_PORT ?? 17313);
const ADB =
  process.env.ADB_BIN ??
  (process.env.ANDROID_SDK_ROOT
    ? join(process.env.ANDROID_SDK_ROOT, "platform-tools", "adb")
    : "adb");
const FFMPEG = process.env.FFMPEG_BIN ?? "ffmpeg";
const APK_DIR = process.env.DEVICE_APK_DIR ?? join(ROOT, "storage", "apks");
const SUPERVISOR =
  process.env.DEVICE_SUPERVISOR ?? join(ROOT, "mini-services", "device-service", "supervise-emulator.sh");
const ONLINE_MARKER = process.env.DEVICE_ONLINE_MARKER ?? join(LOG_DIR, "device-online.marker");
const SERIAL_HINT = process.env.DEVICE_SERIAL_PREFIX ?? "emulator-";
const UI_DUMP_RETRIES = 3;

// ── scrcpy-server (real H.264 screen streaming) ───────────────────────────
// Wire protocol (v4.0, reverse tunnel — verified byte-for-byte on the guest):
//   · server jar pushed to /data/local/tmp, run via `app_process`
//   · adb reverse localabstract:scrcpy → host listener; the server dials OUT
//     twice: video socket first, control second, no dummy bytes.
//   · video socket: 64-byte device name, 4-byte codec id ("h264"), 12-byte
//     stream meta (u32 flags with bit31=session marker | u32 width | u32
//     height), then per packet a 12-byte media header (u64 pts|flags with
//     bit62=CONFIG bit61=KEYFRAME, u32 size) + payload (Annex-B H.264 NALs).
//   · control socket: 1-byte type + fixed payloads (keycode 14B, text 5+nB,
//     touch 32B, scroll 21B) — near-zero-latency input injection.
const SCRCPY_JAR =
  process.env.SCRCPY_SERVER_JAR ?? join(ROOT, "storage", "tools", "scrcpy-server-v4.0");
const SCRCPY_REMOTE = "/data/local/tmp/scrcpy-server.jar";
const SCRCPY_VERSION = "4.0";
const SCRCPY_SOCKET_NAME = "scrcpy";
const SCRCPY_MAX_SIZE = 704; // multiple of 8 — sharp yet encodeable under TCG
const SCRCPY_MAX_FPS = 12; // CPU-bounded smoothness
const SCRCPY_BIT_RATE = 2_500_000;
const SCRCPY_HANDSHAKE_TIMEOUT = 30_000;
const SCRCPY_FORWARDED_PORT = 27183;

// ── MJPEG fallback (gzip raw framebuffer → ffmpeg) ──────────────────────────
const MJPEG_SCALE = 720;
const MJPEG_QUALITY = 5;
const MJPEG_TARGET_FPS = 5; // adaptive pacing target when live is unavailable

type DeviceState = "absent" | "kernel" | "adbd" | "booting" | "online" | "crashed";
type EventSource = "user" | "agent" | "system";

interface DeviceEvent {
  id: string;
  ts: number;
  type: string;
  source: EventSource;
  label: string;
  detail?: Record<string, unknown>;
}

// ── Tiny infra helpers ───────────────────────────────────────────────────────
let eventSeq = 0;
const eventBuffer: DeviceEvent[] = [];

function pushEvent(type: string, source: EventSource, label: string, detail?: Record<string, unknown>): DeviceEvent {
  const ev: DeviceEvent = { id: `${Date.now().toString(36)}-${(++eventSeq).toString(36)}`, ts: Date.now(), type, source, label, detail };
  eventBuffer.push(ev);
  if (eventBuffer.length > 300) eventBuffer.splice(0, eventBuffer.length - 300);
  io.emit("device:event", { event: ev });
  return ev;
}

function log(msg: string): void {
  console.log(`[device-svc ${new Date().toISOString()}] ${msg}`);
}

/** Run adb with args, text result, hard timeout. Serialized to avoid TCG stalls. */
let adbQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = adbQueue.then(fn, fn);
  adbQueue = next.catch(() => undefined);
  return next;
}

interface AdbResult {
  code: number;
  stdout: string;
  stderr: string;
}

function adb(args: string[], timeoutMs = 15_000): Promise<AdbResult> {
  return enqueue(
    () =>
      new Promise((resolve, reject) => {
        execFile(
          ADB,
          args,
          { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", killSignal: "SIGKILL" },
          (err, stdout, stderr) => {
            if (err && (err as { killed?: boolean }).killed) {
              return reject(new Error(`adb timeout: ${args.join(" ")}`));
            }
            resolve({ code: err && typeof (err as { code?: number }).code === "number" ? ((err as { code: number }).code) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          },
        );
      }),
  );
}

/** Run adb and capture raw binary stdout (screenshots, dumps). Serialized. */
function adbBinary(args: string[], timeoutMs = 20_000): Promise<Buffer> {
  return enqueue(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        const child = spawn(ADB, args, { stdio: ["ignore", "pipe", "pipe"] });
        const chunks: Buffer[] = [];
        let total = 0;
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`adb binary timeout: ${args.join(" ")}`));
        }, timeoutMs);
        child.stdout.on("data", (c: Buffer) => {
          total += c.length;
          if (total > 64 * 1024 * 1024) {
            clearTimeout(timer);
            child.kill("SIGKILL");
            reject(new Error("adb binary output exceeded 64MB"));
            return;
          }
          chunks.push(c);
        });
        child.stderr.on("data", () => {/* adb chatters on stderr; ignore */});
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve(Buffer.concat(chunks));
          else reject(new Error(`adb ${args.join(" ")} exited ${code}`));
        });
      }),
  );
}

/** Is a process whose cmdline contains `needle` alive? Uses pgrep (native
 *  /proc scan — the sandbox's readdirSync("/proc") proved flaky from JS). */
function processAlive(needle: string): boolean {
  try {
    const res = spawnSync("pgrep", ["-f", needle], { timeout: 4_000, encoding: "utf8" });
    return Boolean((res.stdout ?? "").trim());
  } catch {
    return false;
  }
}

/** Last qemu pid observed by any check (direct /proc/<pid> probes survive
 *  transient /proc readdir failures). */
let lastKnownQemuPid: number | null = null;

/** Direct pid liveness: kill(pid,0) is a kernel existence check immune to the
 *  sandbox's flaky /proc reads; cmdline content is verified when readable. */
function pidAliveCmd(pid: number, needle: string): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false; // ESRCH — the process does not exist
  }
  try {
    const raw = readFileSync(join("/proc", String(pid), "cmdline"), "utf8");
    return raw.includes(needle);
  } catch {
    return true; // exists but cmdline unreadable — trust the pid source
  }
}

/** qemu pid via known pids (cache + online marker) with a pgrep fallback. */
function qemuPid(): number | null {
  const candidates = [lastKnownQemuPid, readOnlineMarker()].filter((v): v is number => typeof v === "number" && v > 0);
  for (const pid of candidates) {
    if (pidAliveCmd(pid, "qemu-system")) {
      lastKnownQemuPid = pid;
      return pid;
    }
  }
  try {
    const res = spawnSync("pgrep", ["-f", "qemu-system"], { timeout: 4_000, encoding: "utf8" });
    for (const line of (res.stdout ?? "").split("\n")) {
      const pid = Number(line.trim());
      if (pid > 0 && pidAliveCmd(pid, "qemu-system")) {
        lastKnownQemuPid = pid;
        return pid;
      }
    }
  } catch {
    /* pgrep unavailable — fall through */
  }
  return null;
}

/** qemu liveness = a discoverable qemu pid. */
function knownQemuAlive(): boolean {
  return qemuPid() !== null;
}

// ── Shell guard (mirrors src/lib/device/shell-guard.ts posture) ─────────────
const SHELL_BLOCKLIST: RegExp[] = [
  /rm\s+-rf\s+\/(?:\s|$)/i,
  /mkfs/i,
  /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;?\s*:/,
  /dd\s+if=.*of=\/dev\/[sh]d[a-z]/i,
  /chmod\s+-R\s+777\s+\//i,
  />\s*\/dev\/[sh]d[a-z]/i,
  /settings put global adb_enabled 0/i,
  /stop\s+adbd|setprop\s+service\.adb\.tcp\.port/i,
];

function guardShell(command: string): { ok: boolean; reason?: string } {
  for (const p of SHELL_BLOCKLIST) if (p.test(command)) return { ok: false, reason: `refused by safety guard (matched /${p.source.slice(0, 40)}/)` };
  return { ok: true };
}

// ── Emulator manager ─────────────────────────────────────────────────────────
const device = {
  state: "absent" as DeviceState,
  serial: null as string | null,
  bootedAt: 0,
  /** Set while a heavy adb capture runs — lighter polls back off. */
  busy: false,
  /** Timestamp until which light polls suppress themselves (heavy op running). */
  heavyUntil: 0,
  info: {
    androidVersion: "",
    sdk: "",
    model: "Pixel 5 (AVD shadow-phone)",
    screenW: 1080,
    screenH: 2340,
    density: 440,
    batteryPct: 100,
  } as { androidVersion: string; sdk: string; model: string; screenW: number; screenH: number; density: number; batteryPct: number },
  foreground: null as null | { pkg: string; activity: string },
  packages: [] as Array<{ pkg: string; path: string }>,
  bootLogTail: [] as string[],
  provisioningDone: false,
};

function readOnlineMarker(): number | null {
  try {
    return Number(readFileSync(ONLINE_MARKER, "utf8").trim()) || null;
  } catch {
    return null;
  }
}

function writeOnlineMarker(): void {
  const pid = qemuPid();
  if (pid) {
    try {
      writeFileSync(ONLINE_MARKER, String(pid));
    } catch {
      /* non-fatal */
    }
  }
}

function setState(next: DeviceState): void {
  if (device.state === next) return;
  const prev = device.state;
  device.state = next;
  log(`state ${prev} → ${next}`);
  if (prev === "online" && next !== "online") {
    // The guest is gone: the input shell and any live session died with it.
    killShellChannel();
    if (live.state !== "idle") teardownLiveSession("device offline");
  }
  io.emit("device:status", statusSnapshot());
  if (next === "online") {
    device.bootedAt = Date.now();
    writeOnlineMarker();
    pushEvent("boot", "system", "Android boot completed — launcher online", { serial: device.serial });
    reconcileLive();
  }
}

/** Discover an adb-visible emulator serial, if any. */
async function discoverSerial(): Promise<string | null> {
  try {
    const { stdout } = await adb(["devices"], 8_000);
    for (const line of stdout.split("\n").slice(1)) {
      const m = line.match(/^(\S+)\t(device|offline|unauthorized)/);
      if (m && m[1].startsWith(SERIAL_HINT)) return m[1];
    }
  } catch {
    /* adb not answering */
  }
  return null;
}

/** Poll the real boot state machine. Downgrades use PROCESS signals only —
 *  a busy guest shell (dexopt, load spike) must never flap `online`. */
async function bootWatchdogTick(): Promise<void> {
  const qemuRunning = knownQemuAlive();
  const serial = await discoverSerial();
  device.serial = serial;
  // Once online, the session stays online while the qemu process lives — a
  // transient `adb devices` blip (host congestion, adb-server restart) must
  // never downgrade a healthy guest or reset its boot clock.
  if (device.state === "online" && qemuRunning) return;
  if (!qemuRunning && !serial) {
    if (device.state !== "absent") device.provisioningDone = false;
    try {
      if (existsSync(ONLINE_MARKER)) {
        const pid = qemuPid();
        if (!pid) {
          // qemu really died — invalidate the marker so the next boot re-probes.
          unlinkSync(ONLINE_MARKER);
        }
      }
    } catch {
      /* marker cleanup best-effort */
    }
    setState(qemuRunning ? "kernel" : "absent");
    return;
  }
  if (!serial) {
    // Not online yet and the serial is not visible: keep waiting for adbd.
    setState("kernel");
    return;
  }
  // Serial visible to the adb server: the guest OS is alive. Once online we
  // STAY online until the process or serial disappears (heavy shell probes
  // are not liveness signals under software emulation).
  if (device.state === "online") return;
  // A qemu session that ALREADY reached online (marker matches the live qemu
  // pid) is trusted immediately after a device-service restart — the guest
  // demonstrably booted; shell probes would only time out under load.
  const marker = readOnlineMarker();
  if (marker && marker === qemuPid()) {
    setState("booting");
    void (async () => {
      try {
        await hydrateDeviceInfo(serial);
        await refreshPackages(serial);
      } catch {
        /* background hydrate retries next tick */
      }
    })();
    setState("online");
    return;
  }
  try {
    const { stdout: bootCompleted } = await adb(["-s", serial, "shell", "getprop", "sys.boot_completed"], 20_000);
    if (bootCompleted.trim() === "1") {
      const anim = await adb(["-s", serial, "shell", "getprop", "init.svc.bootanim"], 20_000);
      if (anim.stdout.includes("stopped")) {
        setState("booting");
        await hydrateDeviceInfo(serial);
        await refreshPackages(serial);
        if (!device.provisioningDone) await provision(serial);
        setState("online");
        return;
      }
      setState("booting");
      return;
    }
    setState("adbd");
  } catch {
    if (!isOnlineNow()) setState("adbd");
  }
}

/** Narrowing-safe online check (state may change across awaits). */
function isOnlineNow(): boolean {
  return device.state === "online";
}

/** Real device facts (build, display, battery) — one round-trip. */
async function hydrateDeviceInfo(serial: string): Promise<void> {
  try {
    const res = await shellExec(
      "echo REL=$(getprop ro.build.version.release)|SDK=$(getprop ro.build.version.sdk); wm size; wm density; dumpsys battery | grep level",
      12_000,
    );
    const rel = res.out.match(/REL=([^|\n]+)\|SDK=(\d+)/);
    if (rel) {
      device.info.androidVersion = rel[1].trim() || "7.1.1";
      device.info.sdk = rel[2].trim() || "25";
    }
    const sm = res.out.match(/(\d+)x(\d+)/);
    if (sm) {
      device.info.screenW = Number(sm[1]);
      device.info.screenH = Number(sm[2]);
    }
    const dens = res.out.match(/density:\s*(\d+)/);
    if (dens) device.info.density = Number(dens[1]);
    const bm = res.out.match(/level:\s*(\d+)/);
    if (bm) device.info.batteryPct = Number(bm[1]);
  } catch (err) {
    log(`hydrateDeviceInfo failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Third-party packages (real `pm list packages -3` + apk paths). */
async function refreshPackages(serial: string): Promise<void> {
  try {
    const res = await shellExec("pm list packages -3 -f", 20_000);
    const list: Array<{ pkg: string; path: string }> = [];
    for (const line of res.out.split("\n")) {
      const m = line.match(/^package:(\S+)=(\S+)$/);
      if (m) list.push({ path: m[1], pkg: m[2].trim() });
    }
    device.packages = list;
    io.emit("device:apps", { packages: list });
  } catch (err) {
    log(`refreshPackages failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Foreground activity (real dumpsys read via the persistent shell channel). */
async function pollForeground(serial: string): Promise<void> {
  if (device.busy || Date.now() < device.heavyUntil) return;
  device.busy = true;
  try {
    const res = await shellExec("dumpsys activity activities | grep mResumedActivity", 10_000);
    const line = res.out.split("\n").find((l) => l.includes("mResumedActivity"));
    if (line) {
      const am = line.match(/u0\s+([\w.]+)\/(\S+)/);
      if (am) {
        const fg = { pkg: am[1], activity: am[2] };
        if (fg.pkg !== device.foreground?.pkg || fg.activity !== device.foreground?.activity) {
          device.foreground = fg;
          io.emit("device:status", statusSnapshot());
        }
      }
    }
  } catch {
    /* transient — next tick retries */
  } finally {
    device.busy = false;
  }
}

/** One-time provisioning of a fresh boot: kill animations, keep screen on. */
async function provision(serial: string): Promise<void> {
  device.provisioningDone = true;
  try {
    await adb(["-s", serial, "shell", "settings", "put", "global", "window_animation_scale", "0.0"], 6_000);
    await adb(["-s", serial, "shell", "settings", "put", "global", "transition_animation_scale", "0.0"], 6_000);
    await adb(["-s", serial, "shell", "settings", "put", "global", "animator_duration_scale", "0.0"], 6_000);
    await adb(["-s", serial, "shell", "svc", "power", "stayon", "true"], 6_000);
    await adb(["-s", serial, "shell", "settings", "put", "global", "stay_on_while_plugged_in", "7"], 6_000);
    pushEvent("settings", "system", "Provisioned device: animations off, screen stays on", { settings: ["window_animation_scale=0", "transition_animation_scale=0", "animator_duration_scale=0", "stay_on=true"] });
  } catch (err) {
    log(`provision failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Make sure an emulator is running — start the supervisor if not. Guards
 *  against duplicate supervisor loops (two loops would fight over the AVD). */
function ensureEmulatorRunning(): void {
  if (processAlive("supervise-emulator") && knownQemuAlive()) return;
  if (processAlive("supervise-emulator")) return; // a supervisor is already mid-boot
  if (knownQemuAlive()) return; // qemu alive but its supervisor died — watchdog adopts it
  log("no qemu process — spawning supervisor");
  pushEvent("boot", "system", "Emulator not running — launching Android (cold boot)");
  const child = spawn("/bin/sh", ["-c", `setsid nohup ${SUPERVISOR} >> ${LOG_DIR}/emulator.log 2>&1 < /dev/null &`], { detached: true, stdio: "ignore" });
  child.unref();
}

// ── Screen streaming ─────────────────────────────────────────────────────────
// Two real capture paths, selected automatically:
//   · PRIMARY   — scrcpy-server: MediaCodec H.264 encode in-guest, stream over
//                 an adb-forwarded socket, `device:live-chunk` → jmuxer/MSE.
//                 Real-time smoothness (10+ fps) at ~2.5 Mbps.
//   · BASELINE  — gzip-compressed raw framebuffer → ffmpeg → MJPEG
//                 `device:frame` (~1-3 fps under TCG). Used while live is off.

const stream = {
  ffmpeg: null as ChildProcessWithoutNullStreams | null,
  ffmpegW: 0,
  ffmpegH: 0,
  seq: 0,
  framesSent: 0,
  lastFrameAt: 0,
  jpegBuf: Buffer.alloc(0),
  warnedFmt: false,
};

/** (Re)start the ffmpeg rawvideo→MJPEG converter for a given framebuffer size. */
function ensureFfmpegRawPipe(w: number, h: number): boolean {
  if (stream.ffmpeg && stream.ffmpegW === w && stream.ffmpegH === h) return true;
  if (stream.ffmpeg) {
    try {
      stream.ffmpeg.stdin.end();
    } catch {
      /* already dead */
    }
    stream.ffmpeg = null;
  }
  if (!existsSync(FFMPEG)) {
    log("ffmpeg missing — MJPEG baseline unavailable");
    return false;
  }
  const ff = spawn(
    FFMPEG,
    [
      "-loglevel", "error",
      "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${w}x${h}`, "-framerate", "15",
      "-i", "pipe:0",
      "-vf", `scale=${MJPEG_SCALE}:-2`,
      "-f", "mjpeg", "-q:v", String(MJPEG_QUALITY),
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  ) as ChildProcessWithoutNullStreams;
  stream.ffmpeg = ff;
  stream.ffmpegW = w;
  stream.ffmpegH = h;
  stream.jpegBuf = Buffer.alloc(0);
  ff.stdout.on("data", (chunk: Buffer) => {
    stream.jpegBuf = Buffer.concat([stream.jpegBuf, chunk]);
    // JPEG frames: SOI FFD8FF … EOI FFD9
    for (;;) {
      const start = stream.jpegBuf.indexOf(Buffer.from([0xff, 0xd8, 0xff]), 0);
      if (start < 0) {
        stream.jpegBuf = Buffer.alloc(0);
        break;
      }
      const end = stream.jpegBuf.indexOf(Buffer.from([0xff, 0xd9]), start);
      if (end < 0) {
        if (start > 0) stream.jpegBuf = stream.jpegBuf.subarray(start);
        break;
      }
      const frame = stream.jpegBuf.subarray(start, end + 2);
      stream.jpegBuf = stream.jpegBuf.subarray(end + 2);
      if (frame.length > 3_000) {
        io.emit("device:frame", { buf: frame.toString("base64"), seq: ++stream.seq, ts: Date.now(), fmt: "jpeg", w: MJPEG_SCALE });
        stream.framesSent += 1;
        stream.lastFrameAt = Date.now();
      }
    }
  });
  ff.stderr.on("data", (d: Buffer) => log(`ffmpeg: ${d.toString().trim().slice(0, 200)}`));
  ff.on("exit", (code) => {
    log(`ffmpeg raw pipe exited code=${code}`);
    stream.ffmpeg = null;
    stream.ffmpegW = 0;
    stream.ffmpegH = 0;
  });
  return true;
}

/**
 * Baseline capture loop: `screencap | gzip -1` (compresses on-device, ~2×
 * faster end-to-end than PNG), gunzip on host, feed the raw RGBA framebuffer
 * to ffmpeg. Runs ONLY while the H.264 live stream is not active — the two
 * paths would fight for the guest's single meaningful CPU.
 */
async function captureLoop(): Promise<void> {
  for (;;) {
    try {
      const clients = io.engine.clientsCount;
      const active = device.state === "online" && device.serial && clients > 0 && !liveActive();
      if (!active) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }
      const started = Date.now();
      const gz = await adbBinary(["-s", device.serial as string, "exec-out", "screencap | gzip -1"], 30_000);
      const captureMs = Date.now() - started;
      if (gz.length < 32) {
        await new Promise((r) => setTimeout(r, 2_000));
        continue;
      }
      let raw: Buffer;
      try {
        raw = zlib.gunzipSync(gz);
      } catch {
        log("screencap gzip payload invalid — skipping frame");
        await new Promise((r) => setTimeout(r, 2_000));
        continue;
      }
      // Raw screencap header: little-endian u32 width, u32 height, u32 format.
      if (raw.length > 16) {
        const w = raw.readUInt32LE(0);
        const h = raw.readUInt32LE(4);
        const fmt = raw.readUInt32LE(8);
        // 1 = RGBA_8888 (the Android 7.1 emulator framebuffer format).
        if (w > 0 && h > 0 && fmt === 1 && raw.length >= 12 + w * h * 4) {
          if (ensureFfmpegRawPipe(w, h)) {
            if (stream.ffmpeg && stream.ffmpeg.stdin.writable && stream.ffmpeg.stdin.writableLength < 16 * 1024 * 1024) {
              stream.ffmpeg.stdin.write(raw.subarray(12));
            }
          }
        } else if (!stream.warnedFmt) {
          stream.warnedFmt = true;
          log(`unexpected framebuffer format fmt=${fmt} ${w}x${h} — MJPEG frames paused`);
        }
      }
      // Adaptive pacing: aim for ~MJPEG_TARGET_FPS, but never spin.
      const elapsed = Date.now() - started;
      const target = Math.max(120, Math.round(1000 / MJPEG_TARGET_FPS) - elapsed);
      await new Promise((r) => setTimeout(r, captureMs > 4_000 ? 1_200 : target));
    } catch (err) {
      log(`screencap failed: ${err instanceof Error ? err.message : String(err)}`);
      await new Promise((r) => setTimeout(r, 4_000));
    }
  }
}

// ── scrcpy-server H.264 live session ─────────────────────────────────────────
const PACKET_FLAG_CONFIG = 1n << 62n;
const PACKET_FLAG_KEY_FRAME = 1n << 61n;
const SESSION_FLAG = 0x80000000;

interface LiveStats {
  packets: number;
  keyframes: number;
  sessionMeta: number;
  fps: number;
  width: number;
  height: number;
  startedAt: number;
}

const live = {
  wanted: false, // explicit operator request (persists until explicitly revoked)
  state: "idle" as "idle" | "starting" | "running" | "stopping",
  serial: null as string | null,
  child: null as ChildProcess | null,
  videoSock: null as net.Socket | null,
  ctrlSock: null as net.Socket | null,
  fwdPort: 0,
  listener: null as net.Server | null,
  deviceName: "",
  stats: {
    packets: 0,
    keyframes: 0,
    sessionMeta: 0,
    fps: 0,
    width: 0,
    height: 0,
    startedAt: 0,
  } as LiveStats,
  attempts: 0,
  lastStartAt: 0,
  restartTimer: null as ReturnType<typeof setTimeout> | null,
  stopGraceTimer: null as ReturnType<typeof setTimeout> | null,
  rx: { buf: Buffer.alloc(0), waiter: null as null | ((b: Buffer) => void), need: 0, timer: null as null | ReturnType<typeof setTimeout> },
  /** Latest codec config (SPS/PPS) + keyframe payloads — replayed to every new
   *  viewer so a mid-GOP join can decode instantly (no waiting for the next
   *  encoder IDR interval). */
  lastConfig: null as Buffer | null,
  lastKeyFrame: null as Buffer | null,
};

function liveActive(): boolean {
  return live.state === "running";
}

/** Serialize live-state changes (start/stop/restart race protection). */
let liveChain: Promise<void> = Promise.resolve();
function serializeLive<T>(fn: () => Promise<T>): Promise<T> {
  const next = liveChain.then(fn, fn);
  liveChain = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * Open the REVERSE tunnel: adbd listens on localabstract:scrcpy in the guest
 * and bridges to our host listener. The server connects OUT to us — fresh
 * sockets every time, no stale accept-queue desync (the failure mode of the
 * forward variant under slow TCG JVM boot).
 */
async function openReverseTunnel(serial: string): Promise<{ server: net.Server; port: number }> {
  for (let port = SCRCPY_FORWARDED_PORT; port < SCRCPY_FORWARDED_PORT + 20; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (!free) continue;
    try {
      await adb(["-s", serial, "reverse", `localabstract:${SCRCPY_SOCKET_NAME}`, `tcp:${port}`], 8_000);
      const server = net.createServer();
      server.listen(port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        server.once("listening", () => resolve());
        server.once("error", (e) => reject(e));
      });
      return { server, port };
    } catch {
      continue;
    }
  }
  throw new Error("no free port for adb reverse in 27183..27202");
}

/** Await the next server-initiated connection (video arrives first, then ctrl). */
function nextConnection(server: net.Server, deadlineMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      server.removeListener("connection", onConn);
      server.removeListener("error", onErr);
      clearTimeout(timer);
    };
    const onConn = (sock: net.Socket): void => {
      cleanup();
      resolve(sock);
    };
    const onErr = (e: Error): void => {
      cleanup();
      reject(e);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timeout waiting for the scrcpy server to connect"));
    }, Math.max(1_000, deadlineMs - Date.now()));
    server.once("connection", onConn);
    server.once("error", onErr);
  });
}

/** Read exactly n bytes from the scrcpy video socket (buffered). */
function readExact(n: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!live.videoSock) {
      reject(new Error("video socket gone"));
      return;
    }
    if (live.rx.buf.length >= n) {
      const out = live.rx.buf.subarray(0, n);
      live.rx.buf = live.rx.buf.subarray(n);
      resolve(out);
      return;
    }
    live.rx.need = n;
    live.rx.waiter = resolve;
    live.rx.timer = setTimeout(() => {
      live.rx.waiter = null;
      reject(new Error(`scrcpy read timeout (${n}B)`));
    }, timeoutMs);
  });
}

function feedRx(chunk: Buffer): void {
  live.rx.buf = Buffer.concat([live.rx.buf, chunk]);
  for (;;) {
    if (!live.rx.waiter || live.rx.buf.length < live.rx.need) break;
    const need = live.rx.need;
    const waiter = live.rx.waiter;
    const out = live.rx.buf.subarray(0, need);
    live.rx.buf = live.rx.buf.subarray(need);
    live.rx.waiter = null;
    live.rx.need = 0;
    if (live.rx.timer) {
      clearTimeout(live.rx.timer);
      live.rx.timer = null;
    }
    waiter(out);
  }
}

/** Push the server jar if missing or stale (size comparison, no blind copy). */
async function ensureScrcpyJar(serial: string): Promise<void> {
  if (!existsSync(SCRCPY_JAR)) throw new Error(`scrcpy server jar missing at ${SCRCPY_JAR}`);
  const localSize = statSync(SCRCPY_JAR).size;
  const probe = await adb(["-s", serial, "shell", "stat -c %s /data/local/tmp/scrcpy-server.jar 2>/dev/null || echo missing"], 10_000);
  const remote = probe.stdout.trim();
  if (remote !== String(localSize)) {
    log(`pushing scrcpy server jar (${localSize}B)…`);
    await adb(["-s", serial, "push", SCRCPY_JAR, SCRCPY_REMOTE], 60_000);
  }
}

/** Reserve a host port for the adb forward (first free from the base). */
async function openForward(serial: string): Promise<number> {
  for (let port = SCRCPY_FORWARDED_PORT; port < SCRCPY_FORWARDED_PORT + 20; port++) {
    try {
      await adb(["-s", serial, "forward", `tcp:${port}`, `localabstract:${SCRCPY_SOCKET_NAME}`], 8_000);
      return port;
    } catch {
      continue; // host port likely bound — try the next one
    }
  }
  throw new Error("no free port for adb forward in 27183..27202");
}

/** Is the live session desired by anyone (operator or connected viewer)? */
function liveDesired(): boolean {
  return live.wanted || (device.state === "online" && io.engine.clientsCount > 0);
}

async function startLiveSession(): Promise<void> {
  if (live.state === "running" || live.state === "starting") return;
  if (!device.serial || device.state !== "online") return;
  live.state = "starting";
  live.serial = device.serial;
  try {
    await ensureScrcpyJar(device.serial);
    const tunnel = await openReverseTunnel(device.serial);
    live.fwdPort = tunnel.port;
    live.listener = tunnel.server;
    // The server runs for the whole session — do NOT funnel through the
    // serialized adb queue; spawn directly. tunnel_forward=false (default):
    // the server dials OUT into our listener (reverse mode).
    const child = spawn(
      ADB,
      [
        "-s", device.serial,
        "shell",
        `CLASSPATH=${SCRCPY_REMOTE}`,
        "app_process", "/", "com.genymobile.scrcpy.Server", SCRCPY_VERSION,
        "log_level=warn",
        "tunnel_forward=false",
        "video_codec=h264",
        `max_size=${SCRCPY_MAX_SIZE}`,
        `max_fps=${SCRCPY_MAX_FPS}`,
        `video_bit_rate=${SCRCPY_BIT_RATE}`,
        "audio=false",
        "control=true",
        "send_device_meta=true",
        "send_stream_meta=true",
        "send_frame_meta=true",
        "send_dummy_byte=false",
        "stay_awake=false",
        "cleanup=false",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    live.child = child;
    child.stderr?.on("data", (d: Buffer) => {
      const msg = d.toString().trim();
      if (msg) log(`scrcpy: ${msg.slice(0, 220)}`);
    });
    const deadline = Date.now() + SCRCPY_HANDSHAKE_TIMEOUT;
    live.videoSock = await nextConnection(tunnel.server, deadline);
    live.videoSock.on("data", feedRx);
    // A dead transport (adbd stall / guest loss) surfaces here — the media
    // reads themselves block indefinitely because scrcpy only emits frames on
    // SCREEN CHANGE: an idle screen can legitimately stay silent for minutes.
    live.videoSock.on("close", () => {
      if (live.state === "running" || live.state === "starting") {
        teardownLiveSession("video socket closed");
        scheduleLiveRestart();
      }
    });
    live.videoSock.on("error", () => {
      if (live.state === "running" || live.state === "starting") {
        teardownLiveSession("video socket error");
        scheduleLiveRestart();
      }
    });
    // Control socket arrives before any video data is consumed.
    live.ctrlSock = await nextConnection(tunnel.server, deadline);
    // Handshake: 64-byte device name, 4-byte codec id,
    // 12-byte stream meta (flags | width | height). No dummy bytes (v4.0).
    const nameBuf = await readExact(64, SCRCPY_HANDSHAKE_TIMEOUT);
    live.deviceName = nameBuf.toString("utf8").replace(/\0+$/, "");
    await readExact(4, SCRCPY_HANDSHAKE_TIMEOUT); // codec id ("h264")
    const meta = await readExact(12, SCRCPY_HANDSHAKE_TIMEOUT);
    const flags = meta.readUInt32BE(0);
    if ((flags & SESSION_FLAG) === 0) throw new Error(`unexpected stream meta flags=0x${flags.toString(16)}`);
    live.stats.width = meta.readUInt32BE(4);
    live.stats.height = meta.readUInt32BE(8);
    live.ctrlSock.setNoDelay(true);
    // Continuous media pump: 12-byte header → payload → socket.io.
    live.stats.packets = 0;
    live.stats.keyframes = 0;
    live.stats.sessionMeta = 0;
    live.stats.startedAt = Date.now();
    let fpsCount = 0;
    let fpsWindow = Date.now();
    const pump = (): void => {
      void (async () => {
        try {
          for (;;) {
            // No aggressive read timeout: an idle screen legitimately produces
            // no packets for minutes. Death is detected via socket close/error.
            const header = await readExact(12, 600_000);
            const hFlags = header.readUInt32BE(0);
            if (hFlags & SESSION_FLAG) {
              // Re-negotiation (rotation / size change): flags+w+h.
              live.stats.sessionMeta += 1;
              live.stats.width = header.readUInt32BE(4);
              live.stats.height = header.readUInt32BE(8);
              continue;
            }
            const ptsAndFlags = header.readBigUInt64BE(0);
            const size = header.readUInt32BE(8);
            if (size <= 0 || size > 8 * 1024 * 1024) throw new Error(`bad packet size ${size}`);
            const payload = await readExact(size, 60_000);
            const isConfig = (ptsAndFlags & PACKET_FLAG_CONFIG) !== 0n;
            const isKey = (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n;
            live.stats.packets += 1;
            if (isKey) live.stats.keyframes += 1;
            // NOTE: config packets (SPS/PPS) MUST be forwarded — jmuxer needs
            // them before the first IDR to initialize the MSE decoder.
            if (isConfig) live.lastConfig = Buffer.from(payload);
            if (isKey) live.lastKeyFrame = Buffer.from(payload);
            fpsCount += 1;
            const now = Date.now();
            if (now - fpsWindow >= 1_000) {
              live.stats.fps = Math.round((fpsCount * 1_000) / (now - fpsWindow));
              fpsCount = 0;
              fpsWindow = now;
            }
            io.emit("device:live-chunk", { buf: payload.toString("base64"), ts: now, key: isKey, w: live.stats.width, h: live.stats.height });
          }
        } catch (err) {
          if (live.state === "running" || live.state === "starting") {
            log(`scrcpy pump ended: ${err instanceof Error ? err.message : String(err)}`);
            teardownLiveSession("stream error");
            scheduleLiveRestart();
          }
        }
      })();
    };
    void pump();
    live.state = "running";
    live.attempts = 0;
    live.lastStartAt = Date.now();
    log(`scrcpy live stream running (${live.stats.width}x${live.stats.height} via reverse tunnel :${live.fwdPort})`);
    pushEvent("stream", "system", `H.264 live stream online — ${live.stats.width}×${live.stats.height} @${SCRCPY_MAX_FPS}fps cap (scrcpy)`, { port: live.fwdPort });
    io.emit("device:status", statusSnapshot());
  } catch (err) {
    log(`startLiveSession failed: ${err instanceof Error ? err.message : String(err)}`);
    teardownLiveSession("start failed");
    scheduleLiveRestart();
  }
}

function teardownLiveSession(reason: string): void {
  live.state = "stopping";
  if (live.restartTimer) {
    clearTimeout(live.restartTimer);
    live.restartTimer = null;
  }
  for (const sock of [live.videoSock, live.ctrlSock]) {
    if (sock) {
      try {
        sock.destroy();
      } catch {
        /* already gone */
      }
    }
  }
  live.videoSock = null;
  live.ctrlSock = null;
  live.rx.buf = Buffer.alloc(0);
  live.rx.waiter = null;
  if (live.rx.timer) {
    clearTimeout(live.rx.timer);
    live.rx.timer = null;
  }
  if (live.child) {
    try {
      live.child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    live.child = null;
  }
  if (live.serial && live.fwdPort) {
    void adb(["-s", live.serial, "reverse", "--remove", `localabstract:${SCRCPY_SOCKET_NAME}`], 5_000).catch(() => undefined);
  }
  if (live.listener) {
    try {
      live.listener.close();
    } catch {
      /* already closed */
    }
    live.listener = null;
  }
  live.lastConfig = null;
  live.lastKeyFrame = null;
  live.fwdPort = 0;
  live.state = "idle";
  io.emit("device:status", statusSnapshot());
  if (reason && reason !== "stop requested") log(`live session torn down (${reason})`);
}

/** Restart with capped exponential backoff so a flapping guest cannot spin. */
function scheduleLiveRestart(): void {
  if (!liveDesired()) return;
  live.attempts += 1;
  if (live.attempts > 8) {
    log("scrcpy restart cap reached — live disabled until conditions change");
    pushEvent("stream", "system", "Live stream gave up after repeated failures (device too busy?)");
    return;
  }
  const delay = Math.min(15_000, 1_000 * 2 ** (live.attempts - 1));
  live.restartTimer = setTimeout(() => {
    live.restartTimer = null;
    if (liveDesired() && live.state === "idle") void serializeLive(startLiveSession);
  }, delay);
}

function stopLiveSession(explicit: boolean): void {
  live.wanted = false;
  if (live.stopGraceTimer) {
    clearTimeout(live.stopGraceTimer);
    live.stopGraceTimer = null;
  }
  if (live.state !== "idle") {
    teardownLiveSession(explicit ? "stop requested" : "no viewers");
    if (explicit) pushEvent("stream", "system", "H.264 live stream stopped");
  }
}

/** Reconcile the live session with desire (call on client/boot changes). */
function reconcileLive(): void {
  if (live.stopGraceTimer) {
    clearTimeout(live.stopGraceTimer);
    live.stopGraceTimer = null;
  }
  if (liveDesired()) {
    if (live.state === "idle") void serializeLive(startLiveSession);
  } else if (live.state === "running") {
    // Small grace period absorbs page refreshes.
    live.stopGraceTimer = setTimeout(() => {
      live.stopGraceTimer = null;
      if (!liveDesired()) stopLiveSession(false);
    }, 3_000);
  }
}

// ── Persistent input shell (fast adb input without per-op process spawn) ────
const shellCh = {
  proc: null as ChildProcessWithoutNullStreams | null,
  serial: null as string | null,
  lineBuf: "",
  waiters: [] as Array<{ marker: string; out: string; resolve: (r: { code: number; out: string }) => void; timer: ReturnType<typeof setTimeout> }>,
  queue: Promise.resolve() as Promise<unknown>,
};

function killShellChannel(): void {
  if (shellCh.proc) {
    try {
      shellCh.proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    shellCh.proc = null;
  }
  shellCh.serial = null;
  shellCh.lineBuf = "";
  for (const w of shellCh.waiters) {
    clearTimeout(w.timer);
    w.resolve({ code: -1, out: w.out });
  }
  shellCh.waiters = [];
}

function ensureShellChannel(): ChildProcessWithoutNullStreams | null {
  if (!device.serial || device.state !== "online") return null;
  if (shellCh.proc && shellCh.serial === device.serial) return shellCh.proc;
  killShellChannel();
  try {
    const proc = spawn(ADB, ["-s", device.serial, "shell"], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      shellCh.lineBuf += chunk;
      for (;;) {
        const nl = shellCh.lineBuf.indexOf("\n");
        if (nl < 0) break;
        const line = shellCh.lineBuf.slice(0, nl);
        shellCh.lineBuf = shellCh.lineBuf.slice(nl + 1);
        const m = line.match(/__RC[0-9a-z]+__=(\d+)/);
        if (m && shellCh.waiters.length > 0) {
          const w = shellCh.waiters.shift() as { marker: string; out: string; resolve: (r: { code: number; out: string }) => void; timer: ReturnType<typeof setTimeout> };
          clearTimeout(w.timer);
          w.resolve({ code: Number(m[1]), out: w.out });
        } else if (shellCh.waiters.length > 0) {
          // Commands are serialized: output belongs to the current waiter.
          const w = shellCh.waiters[0];
          if (w.out.length < 256 * 1024) w.out += line + "\n";
        }
      }
    });
    proc.on("exit", () => {
      shellCh.proc = null;
      for (const w of shellCh.waiters) {
        clearTimeout(w.timer);
        w.resolve({ code: -1, out: w.out });
      }
      shellCh.waiters = [];
    });
    shellCh.proc = proc;
    shellCh.serial = device.serial;
    return proc;
  } catch {
    return null;
  }
}

/** Run a shell command on the device through the persistent channel (~100ms
 *  round-trip) with a one-shot adb fallback. Serialized. */
function shellExec(command: string, timeoutMs = 12_000): Promise<{ code: number; out: string }> {
  const run = (): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      const proc = ensureShellChannel();
      if (!proc || !proc.stdin.writable) {
        if (!device.serial) {
          resolve({ code: -1, out: "" });
          return;
        }
        // One-shot fallback (device just (re)booted, channel not ready).
        execFile(ADB, ["-s", device.serial, "shell", command], { timeout: timeoutMs, encoding: "utf8", killSignal: "SIGKILL" }, (err, stdout) => {
          resolve({ code: err ? 1 : 0, out: String(stdout ?? "") });
        });
        return;
      }
      const marker = `__RC${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}__`;
      const timer = setTimeout(() => {
        const idx = shellCh.waiters.findIndex((w) => w.marker === marker);
        if (idx >= 0) {
          const [w] = shellCh.waiters.splice(idx, 1);
          resolve({ code: -1, out: w.out });
        }
      }, timeoutMs);
      shellCh.waiters.push({ marker, out: "", resolve, timer });
      proc.stdin.write(`${command}; echo ${marker}=$?\n`);
    });
  const next = shellCh.queue.then(run, run);
  shellCh.queue = next.catch(() => undefined);
  return next;
}

// ── scrcpy control-message injection (sub-50ms input) ────────────────────────
const CTRL_INJECT_KEYCODE = 0x00;
const CTRL_INJECT_TEXT = 0x01;
const CTRL_INJECT_TOUCH = 0x02;
const CTRL_RESET_VIDEO = 0x11;
const TOUCH_ACTION_DOWN = 0;
const TOUCH_ACTION_UP = 1;
const TOUCH_ACTION_MOVE = 2;

function scrcpyInject(bytes: Buffer): boolean {
  if (live.state !== "running" || !live.ctrlSock || live.ctrlSock.destroyed || !live.ctrlSock.writable) return false;
  try {
    live.ctrlSock.write(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Map display px → video px (the server requires position.screenSize to equal
 *  the CURRENT video size or it silently drops the touch — getPhysicalPoint). */
function toVideoSpace(x: number, y: number): { x: number; y: number } {
  const dw = device.info.screenW || 720;
  const dh = device.info.screenH || 1520;
  const vw = live.stats.width || dw;
  const vh = live.stats.height || dh;
  return { x: Math.max(0, Math.round((x * vw) / dw)), y: Math.max(0, Math.round((y * vh) / dh)) };
}

/** Encode a 32-byte INJECT_TOUCH_EVENT (finger id 0, video-space coords). */
function encodeTouch(action: number, x: number, y: number, pressure: number): Buffer {
  const b = Buffer.alloc(32);
  const v = toVideoSpace(x, y);
  b.writeUInt8(CTRL_INJECT_TOUCH, 0);
  b.writeUInt8(action, 1);
  b.writeBigUInt64BE(0n, 2); // pointerId 0 = plain finger
  b.writeUInt32BE(v.x, 10);
  b.writeUInt32BE(v.y, 14);
  b.writeUInt16BE(Math.min(65_535, live.stats.width || device.info.screenW), 18);
  b.writeUInt16BE(Math.min(65_535, live.stats.height || device.info.screenH), 20);
  b.writeUInt16BE(Math.round(pressure * 0xffff), 22);
  b.writeUInt32BE(0, 24); // actionButton
  b.writeUInt32BE(0, 28); // buttons
  return b;
}

/** Encode a 14-byte INJECT_KEYCODE. */
function encodeKeycode(action: number, keycode: number): Buffer {
  const b = Buffer.alloc(14);
  b.writeUInt8(CTRL_INJECT_KEYCODE, 0);
  b.writeUInt8(action, 1);
  b.writeUInt32BE(keycode, 2);
  b.writeUInt32BE(0, 6); // repeat
  b.writeUInt32BE(0, 10); // metaState
  return b;
}

/** Encode an INJECT_TEXT message (≤300 bytes of UTF-8 per message). */
function encodeText(text: string): Buffer | null {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length === 0) return null;
  const clipped = encoded.subarray(0, 300);
  const b = Buffer.alloc(5 + clipped.length);
  b.writeUInt8(CTRL_INJECT_TEXT, 0);
  b.writeUInt32BE(clipped.length, 1);
  clipped.copy(b, 5);
  return b;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Human-speed swipe via injected touch (DOWN → interpolated MOVEs → UP). */
async function scrcpySwipe(x1: number, y1: number, x2: number, y2: number, durMs: number): Promise<boolean> {
  if (!scrcpyInject(encodeTouch(TOUCH_ACTION_DOWN, x1, y1, 1))) return false;
  await sleep(40); // let the DOWN register before the gesture trail
  const steps = Math.max(4, Math.min(20, Math.round(durMs / 34)));
  const stepDelay = Math.max(22, Math.round(durMs / steps));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = x1 + (x2 - x1) * t;
    const y = y1 + (y2 - y1) * t;
    if (!scrcpyInject(encodeTouch(TOUCH_ACTION_MOVE, x, y, 1))) return true; // best effort — stream died mid-gesture
    await sleep(stepDelay);
  }
  await sleep(30);
  scrcpyInject(encodeTouch(TOUCH_ACTION_UP, x2, y2, 0));
  return true;
}

/** Chunked text injection with explicit Enter keypresses between lines. */
async function scrcpyText(text: string): Promise<boolean> {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 0) {
      for (let off = 0; off < line.length; off += 300) {
        const chunk = line.slice(off, off + 300);
        const msg = encodeText(chunk);
        if (!msg || !scrcpyInject(msg)) return false;
        await sleep(12);
      }
    }
    if (i < lines.length - 1) {
      if (!scrcpyInject(encodeKeycode(TOUCH_ACTION_DOWN, 66))) return false;
      scrcpyInject(encodeKeycode(TOUCH_ACTION_UP, 66));
      await sleep(24);
    }
  }
  return true;
}

// ── Input helpers ────────────────────────────────────────────────────────────
function pctToPx(pct: number, total: number): number {
  const v = Math.min(100, Math.max(0, pct));
  return Math.round((v / 100) * total);
}

/** Escape text for `adb shell input text` (device-side sh quoting + input rules). */
function escapeInputText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/&/g, "\\&")
    .replace(/</g, "\\<")
    .replace(/>/g, "\\>")
    .replace(/;/g, "\\;")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/\|/g, "\\|")
    .replace(/\*/g, "\\*")
    .replace(/~/g, "\\~")
    .replace(/%/g, "\\%")
    .replace(/ /g, "%s");
}

const KEYCODES: Record<string, number> = {
  back: 4,
  home: 3,
  recents: 187,
  power: 26,
  volume_up: 24,
  volume_down: 25,
  enter: 66,
  del: 67,
  tab: 61,
  menu: 82,
};

// ── Core device operations (shared by REST + future engine calls) ───────────
async function opTap(xPct: number, yPct: number, source: EventSource, label?: string): Promise<void> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  const x = pctToPx(xPct, device.info.screenW);
  const y = pctToPx(yPct, device.info.screenH);
  // Fast path: scrcpy control injection while the live stream runs (~50ms).
  if (liveActive() && scrcpyInject(encodeTouch(TOUCH_ACTION_DOWN, x, y, 1))) {
    await sleep(45);
    scrcpyInject(encodeTouch(TOUCH_ACTION_UP, x, y, 0));
  } else {
    // Persistent shell channel (~150ms) — bypasses the serialized adb queue so
    // captures/uiautomator dumps can never delay a manual tap.
    await shellExec(`input tap ${x} ${y}`, 12_000);
  }
  pushEvent("tap", source, label ?? `tap ${Math.round(xPct)}%,${Math.round(yPct)}%`, { x: xPct, y: yPct, px: [x, y] });
}

async function opSwipe(x1: number, y1: number, x2: number, y2: number, durMs: number, source: EventSource, label?: string): Promise<void> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  const px1 = pctToPx(x1, device.info.screenW);
  const py1 = pctToPx(y1, device.info.screenH);
  const px2 = pctToPx(x2, device.info.screenW);
  const py2 = pctToPx(y2, device.info.screenH);
  const dur = Math.max(80, Math.min(10_000, durMs));
  if (!(liveActive() && (await scrcpySwipe(px1, py1, px2, py2, dur)))) {
    await shellExec(`input swipe ${px1} ${py1} ${px2} ${py2} ${dur}`, 15_000);
  }
  pushEvent("swipe", source, label ?? `swipe (${Math.round(x1)},${Math.round(y1)})→(${Math.round(x2)},${Math.round(y2)})`, { x1, y1, x2, y2, durMs });
}

async function opText(text: string, source: EventSource, label?: string): Promise<void> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  const t = text.slice(0, 4_000);
  // Fast path: raw UTF-8 injection — no shell escaping, handles unicode.
  if (!(liveActive() && (await scrcpyText(t)))) {
    const lines = t.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        await shellExec(`input text ${escapeInputText(lines[i])}`, 20_000);
      }
      if (i < lines.length - 1) {
        await shellExec("input keyevent 66", 8_000);
      }
    }
  }
  pushEvent("type", source, label ?? `typed ${t.replace(/\n/g, "⏎").slice(0, 48)}${t.length > 48 ? "…" : ""}`, { chars: t.length });
}

async function opKey(key: string, source: EventSource, label?: string): Promise<void> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  const code = KEYCODES[key];
  if (!code) throw new Error(`unknown key "${key}"`);
  if (liveActive() && scrcpyInject(encodeKeycode(TOUCH_ACTION_DOWN, code))) {
    await sleep(30);
    scrcpyInject(encodeKeycode(TOUCH_ACTION_UP, code));
  } else {
    await shellExec(`input keyevent ${code}`, 10_000);
  }
  pushEvent("key", source, label ?? `${key} key`, { key, code });
}

async function opLaunch(pkg: string, source: EventSource, label?: string): Promise<{ launched: boolean; foreground: string | null }> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  const safe = pkg.trim();
  if (!/^[\w.]+$/.test(safe)) throw new Error("invalid package name");
  device.heavyUntil = Date.now() + 90_000; // first app starts (dexopt/bootstrap) are heavy
  const installed = device.packages.some((p) => p.pkg === safe);
  if (!installed) {
    // System apps (calculator, clock, settings…) are not in the -3 list —
    // verify presence via pm path before refusing.
    const pathRes = await adb(["-s", device.serial, "shell", "pm", "path", safe], 12_000).catch(() => null);
    if (!pathRes || !pathRes.stdout.includes("package:")) {
      throw new Error(`package ${safe} is not installed on the device`);
    }
  }
  const monkey = await shellExec(`monkey -p ${safe} -c android.intent.category.LAUNCHER 1`, 20_000);
  await new Promise((r) => setTimeout(r, 900));
  await pollForeground(device.serial);
  const fg = device.foreground?.pkg ?? null;
  pushEvent("launch", source, label ?? `launched ${safe}`, { pkg: safe, monkeyExit: monkey.code, foreground: fg });
  return { launched: monkey.code === 0, foreground: fg };
}

async function opForceStop(pkg: string, source: EventSource, label?: string): Promise<void> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  if (!/^[\w.]+$/.test(pkg)) throw new Error("invalid package name");
  await shellExec(`am force-stop ${pkg}`, 12_000);
  pushEvent("close", source, label ?? `force-stopped ${pkg}`, { pkg });
  await pollForeground(device.serial);
}

async function opInstall(apkPath: string, source: EventSource, label?: string): Promise<{ ok: boolean; pkg: string | null; output: string }> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  if (!existsSync(apkPath)) throw new Error(`APK not found: ${apkPath}`);
  device.heavyUntil = Date.now() + 120_000; // installs wedge TCG guests — suppress light polls
  pushEvent("install", source, label ?? `installing ${basename(apkPath)}…`, { apk: basename(apkPath), phase: "start" });
  const res = await adb(["-s", device.serial, "install", "-r", "-g", apkPath], 300_000);
  const ok = res.stdout.includes("Success");
  const pkgMatch = res.stdout.match(/package:\s*([\w.]+)/) ?? res.stderr.match(/([\w.]+)\.apk/i);
  await refreshPackages(device.serial);
  pushEvent("install", source, ok ? `installed ${basename(apkPath)} ✓` : `install failed: ${(res.stdout || res.stderr).trim().slice(0, 120)}`, { apk: basename(apkPath), phase: ok ? "success" : "failure", output: (res.stdout + res.stderr).slice(0, 400) });
  return { ok, pkg: ok ? pkgMatch?.[1] ?? null : null, output: (res.stdout + res.stderr).slice(0, 2_000) };
}

async function opUninstall(pkg: string, source: EventSource, label?: string): Promise<{ ok: boolean; output: string }> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  if (!/^[\w.]+$/.test(pkg)) throw new Error("invalid package name");
  const res = await adb(["-s", device.serial, "uninstall", pkg], 60_000);
  const ok = res.stdout.includes("Success");
  await refreshPackages(device.serial);
  pushEvent("uninstall", source, ok ? `uninstalled ${pkg} ✓` : `uninstall failed: ${(res.stdout || res.stderr).trim().slice(0, 120)}`, { pkg, output: (res.stdout + res.stderr).slice(0, 300) });
  return { ok, output: (res.stdout + res.stderr).slice(0, 1_000) };
}

async function opPush(localPath: string, remoteName?: string): Promise<{ ok: boolean; remotePath: string; output: string }> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  if (!existsSync(localPath)) throw new Error(`file not found: ${localPath}`);
  const name = basename(remoteName ?? localPath).replace(/[^\w.\- ]+/g, "_").slice(0, 120);
  const remotePath = `/sdcard/Download/${name}`;
  const res = await adb(["-s", device.serial, "push", localPath, remotePath], 120_000);
  const ok = res.code === 0;
  pushEvent("push", "agent", ok ? `pushed ${name} → ${remotePath}` : `push failed: ${(res.stdout || res.stderr).trim().slice(0, 120)}`, { localPath, remotePath });
  return { ok, remotePath, output: (res.stdout + res.stderr).slice(0, 1_000) };
}

async function opShell(command: string, timeoutSec: number): Promise<{ code: number; stdout: string; stderr: string; durationMs: number }> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  device.heavyUntil = Math.max(device.heavyUntil, Date.now() + 30_000);
  const guard = guardShell(command);
  if (!guard.ok) {
    pushEvent("shell", "system", `shell refused: ${guard.reason}`, { command: command.slice(0, 160) });
    throw new Error(guard.reason ?? "refused");
  }
  const started = Date.now();
  const res = await adb(["-s", device.serial, "shell", command], Math.min(60, Math.max(1, timeoutSec)) * 1_000);
  const out = { code: res.code, stdout: res.stdout.slice(0, 128 * 1024), stderr: res.stderr.slice(0, 16 * 1024), durationMs: Date.now() - started };
  pushEvent("shell", "system", `$ ${command.slice(0, 80)} → exit ${res.code} (${out.durationMs}ms)`, { command: command.slice(0, 400), exit: res.code });
  return out;
}

async function opScreencap(): Promise<Buffer> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  return adbBinary(["-s", device.serial, "exec-out", "screencap", "-p"], 30_000);
}

// Short-TTL cache for uiautomator dumps. The dump spawns a fresh
// UIAutomator JVM inside the guest — the single heaviest recurring op under
// TCG. Back-to-back consumers (the AI pilot's screencap+dump per step, the
// /find endpoint) within the TTL share one guest-side dump instead of
// spawning multiple JVMs per screen state.
const UI_DUMP_TTL_MS = 5_000;
let uiDumpCache: { at: number; xml: string } | null = null;

async function opUiDump(force = false): Promise<string> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  if (!force && uiDumpCache && Date.now() - uiDumpCache.at < UI_DUMP_TTL_MS) return uiDumpCache.xml;
  let lastErr = "";
  for (let i = 0; i < UI_DUMP_RETRIES; i++) {
    try {
      await adb(["-s", device.serial, "shell", "uiautomator", "dump", "/sdcard/window_dump.xml"], 20_000);
      const xml = await adbBinary(["-s", device.serial, "exec-out", "cat", "/sdcard/window_dump.xml"], 15_000);
      if (xml.length > 32) {
        uiDumpCache = { at: Date.now(), xml: xml.toString("utf8") };
        pushEvent("ui_dump", "system", "captured UI hierarchy (uiautomator)");
        return uiDumpCache.xml;
      }
      lastErr = "empty dump";
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 900));
  }
  throw new Error(`uiautomator dump failed: ${lastErr}`);
}

interface UiNode {
  text: string;
  desc: string;
  res: string;
  cls: string;
  bounds: [number, number, number, number];
}

function parseUiNodes(xml: string): UiNode[] {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", parseAttributeValue: false });
  const out: UiNode[] = [];
  const walk = (obj: unknown): void => {
    if (!obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      for (const child of obj) walk(child);
      return;
    }
    const rec = obj as Record<string, unknown>;
    const boundsRaw = typeof rec.bounds === "string" ? rec.bounds : "";
    const bm = boundsRaw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (bm) {
      out.push({
        text: typeof rec.text === "string" ? rec.text : "",
        desc: typeof rec["content-desc"] === "string" ? rec["content-desc"] : "",
        res: typeof rec["resource-id"] === "string" ? rec["resource-id"] : "",
        cls: typeof rec.class === "string" ? rec.class : "",
        bounds: [Number(bm[1]), Number(bm[2]), Number(bm[3]), Number(bm[4])],
      });
    }
    for (const v of Object.values(rec)) if (v && typeof v === "object") walk(v);
  };
  try {
    const parsed = parser.parse(xml);
    walk(parsed);
  } catch (err) {
    throw new Error(`UI dump XML parse failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}

export interface FindQuery {
  text?: string;
  desc?: string;
  id?: string;
  contains?: boolean;
}

async function opFind(q: FindQuery): Promise<{ found: boolean; matches: Array<{ node: UiNode; cx: number; cy: number }> }> {
  const xml = await opUiDump();
  const nodes = parseUiNodes(xml);
  const matches: Array<{ node: UiNode; cx: number; cy: number }> = [];
  for (const n of nodes) {
    const hitText = q.text !== undefined && (q.contains ? n.text.includes(q.text) : n.text === q.text);
    const hitDesc = q.desc !== undefined && (q.contains ? n.desc.includes(q.desc) : n.desc === q.desc);
    const hitId = q.id !== undefined && (q.contains ? n.res.includes(q.id) : n.res === q.id);
    if (hitText || hitDesc || hitId) {
      matches.push({ node: n, cx: Math.round((n.bounds[0] + n.bounds[2]) / 2), cy: Math.round((n.bounds[1] + n.bounds[3]) / 2) });
    }
  }
  return { found: matches.length > 0, matches };
}

async function opSetting(ns: string, key: string, value: string, source: EventSource): Promise<void> {
  if (!device.serial || device.state !== "online") throw new Error("device not online");
  if (!/^[\w.]+$/.test(key) || /^[-]/.test(value)) throw new Error("invalid settings key/value");
  if (!/^[\w.\- ]{0,120}$/.test(value)) throw new Error("invalid settings value");
  await shellExec(`settings put ${ns} ${key} ${value}`, 8_000);
  pushEvent("settings", source, `settings put ${ns} ${key}=${value}`, { ns, key, value });
}

// ── Status snapshot ──────────────────────────────────────────────────────────
function statusSnapshot() {
  return {
    state: device.state,
    serial: device.serial,
    bootedAt: device.bootedAt,
    info: device.info,
    foreground: device.foreground,
    packageCount: device.packages.length,
    stream: {
      seq: stream.seq,
      framesSent: stream.framesSent,
      lastFrameAt: stream.lastFrameAt,
      liveActive: liveActive(),
      liveState: live.state,
      mode: liveActive() ? "scrcpy-h264" : "mjpeg",
      fps: live.stats.fps,
      width: live.stats.width,
      height: live.stats.height,
      packets: live.stats.packets,
      keyframes: live.stats.keyframes,
      uptimeSec: live.stats.startedAt ? Math.round((Date.now() - live.stats.startedAt) / 1000) : 0,
    },
    connectedClients: io.engine.clientsCount,
    uptimeSec: device.bootedAt ? Math.round((Date.now() - device.bootedAt) / 1000) : 0,
  };
}

// ── Socket.io (public) ───────────────────────────────────────────────────────
const httpServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("shadow-device-service");
});
const io = new Server(httpServer, {
  path: "/",
  cors: { origin: "*", methods: ["GET", "POST"] },
  pingTimeout: 60_000,
  pingInterval: 25_000,
  maxHttpBufferSize: 12 * 1024 * 1024,
});

io.use(async (socket, next) => {
  try {
    if (await isAuthorizedHeaders(socket.handshake.headers)) {
      next();
      return;
    }
  } catch {
    /* fall through to rejection */
  }
  next(new Error("unauthorized"));
});

io.on("connection", (socket) => {
  socket.emit("device:status", statusSnapshot());
  socket.emit("device:event", { replay: true, events: eventBuffer.slice(-80) });
  socket.emit("device:apps", { packages: device.packages });
  socket.emit("device:boot", { stage: device.state, logTail: device.bootLogTail.slice(-40) });
  io.emit("presence:count", { count: io.engine.clientsCount });
  // Mid-GOP join support: replay the cached SPS/PPS immediately, then force the
  // encoder to emit a FRESH IDR (RESET_VIDEO) — a stale keyframe alone would
  // leave new viewers with broken P-frame reference chains.
  if (liveActive() && live.lastConfig) socket.emit("device:live-chunk", { buf: live.lastConfig.toString("base64"), ts: Date.now(), key: false, w: live.stats.width, h: live.stats.height, replay: "config" });
  if (liveActive() && live.lastKeyFrame) socket.emit("device:live-chunk", { buf: live.lastKeyFrame.toString("base64"), ts: Date.now(), key: true, w: live.stats.width, h: live.stats.height, replay: "keyframe" });
  if (liveActive() && live.ctrlSock && live.ctrlSock.writable) {
    try {
      live.ctrlSock.write(Buffer.from([CTRL_RESET_VIDEO]));
    } catch {
      /* encoder reset is best-effort */
    }
  }
  // Auto-live: a viewer gets the real-time H.264 stream without touching anything.
  reconcileLive();

  socket.on("device:request-live", (data: { on?: boolean } | undefined) => {
    if (data?.on === false) {
      stopLiveSession(true);
    } else {
      live.wanted = true;
      reconcileLive();
    }
    socket.emit("device:status", statusSnapshot());
  });
  socket.on("device:refresh", async () => {
    if (device.serial) await refreshPackages(device.serial);
    socket.emit("device:status", statusSnapshot());
  });
  socket.on("disconnect", () => {
    io.emit("presence:count", { count: io.engine.clientsCount });
    reconcileLive();
  });
});

// ── REST (internal, localhost only) ──────────────────────────────────────────
function json(res: ServerResponse, code: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { "content-type": "application/json", "content-length": buf.length });
  res.end(buf);
}

async function readRawBody(req: IncomingMessage, capBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > capBytes) {
        reject(new Error(`body exceeds ${capBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const raw = await readRawBody(req, 2 * 1024 * 1024);
  if (raw.length === 0) return {} as T;
  return JSON.parse(raw.toString("utf8")) as T;
}

const restServer = createServer((req, res) => {
  void handleRest(req, res).catch((err) => {
    log(`REST error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    json(res, 500, { error: err instanceof Error ? err.message : "internal error" });
  });
});

async function handleRest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname;

  if (path === "/health") {
    return json(res, 200, { ok: true, mode: "live", state: device.state, serial: device.serial, booted: device.state === "online" });
  }
  if (path === "/status") {
    return json(res, 200, { ...statusSnapshot(), events: eventBuffer.slice(-120), packages: device.packages });
  }
  if (path === "/screencap") {
    const png = await opScreencap();
    res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
    return void res.end(png);
  }
  if (path === "/ui-dump") {
    const fresh = ["1", "true", "yes"].includes((url.searchParams.get("fresh") ?? "").toLowerCase());
    const xml = await opUiDump(fresh);
    return json(res, 200, { xml });
  }
  if (path === "/apk-catalog") {
    const files = existsSync(APK_DIR)
      ? readdirSync(APK_DIR)
          .filter((f) => f.toLowerCase().endsWith(".apk"))
          .map((f) => {
            const st = statSync(join(APK_DIR, f));
            return { file: f, bytes: st.size, mtime: st.mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime)
      : [];
    return json(res, 200, { apks: files });
  }

  if (req.method !== "POST") {
    return json(res, 404, { error: `no route ${path}` });
  }

  switch (path) {
    case "/control": {
      const body = await readJsonBody<Record<string, unknown>>(req);
      const source = (typeof body.source === "string" && ["user", "agent"].includes(body.source) ? body.source : "user") as EventSource;
      const type = String(body.type ?? "");
      switch (type) {
        case "tap":
          await opTap(Number(body.x), Number(body.y), source, typeof body.label === "string" ? body.label : undefined);
          break;
        case "swipe":
          await opSwipe(Number(body.x1), Number(body.y1), Number(body.x2), Number(body.y2), Number(body.durMs ?? 400), source, typeof body.label === "string" ? body.label : undefined);
          break;
        case "text":
          await opText(String(body.text ?? ""), source, typeof body.label === "string" ? body.label : undefined);
          break;
        case "key":
          await opKey(String(body.key ?? ""), source, typeof body.label === "string" ? body.label : undefined);
          break;
        case "launch":
          return json(res, 200, await opLaunch(String(body.pkg ?? ""), source, typeof body.label === "string" ? body.label : undefined));
        case "close":
          await opForceStop(String(body.pkg ?? ""), source, typeof body.label === "string" ? body.label : undefined);
          break;
        case "settings":
          await opSetting(String(body.ns ?? "global"), String(body.key ?? ""), String(body.value ?? ""), source);
          break;
        default:
          return json(res, 400, { error: `unknown control type "${type}"` });
      }
      return json(res, 200, { ok: true });
    }
    case "/install": {
      const body = await readJsonBody<{ apkPath?: string; source?: string }>(req);
      if (!body.apkPath) return json(res, 400, { error: "apkPath required" });
      const result = await opInstall(body.apkPath, body.source === "agent" ? "agent" : "user");
      return json(res, result.ok ? 200 : 400, result);
    }
    case "/install-upload": {
      const filename = sanitizeFilename(url.searchParams.get("filename") ?? "upload.apk");
      const raw = await readRawBody(req, 260 * 1024 * 1024);
      if (raw.length < 8) return json(res, 400, { error: "empty upload" });
      mkdirSync(APK_DIR, { recursive: true });
      const dest = join(APK_DIR, filename);
      writeFileSync(dest, raw);
      pushEvent("install", "user", `uploaded ${filename} (${(raw.length / 1024 / 1024).toFixed(1)} MB) — installing…`, { apk: filename, bytes: raw.length });
      if (device.state === "online" && device.serial) {
        const result = await opInstall(dest, "user");
        return json(res, result.ok ? 200 : 400, { saved: dest, ...result });
      }
      return json(res, 202, { saved: dest, note: "device offline — APK stored, install when online" });
    }
    case "/uninstall": {
      const body = await readJsonBody<{ pkg?: string; source?: string }>(req);
      if (!body.pkg) return json(res, 400, { error: "pkg required" });
      const result = await opUninstall(body.pkg, body.source === "agent" ? "agent" : "user");
      return json(res, result.ok ? 200 : 400, result);
    }
    case "/shell": {
      const body = await readJsonBody<{ command?: string; timeoutSec?: number }>(req);
      if (!body.command) return json(res, 400, { error: "command required" });
      const out = await opShell(body.command, Number(body.timeoutSec ?? 20));
      return json(res, 200, out);
    }
    case "/push": {
      const body = await readJsonBody<{ localPath?: string; remoteName?: string }>(req);
      if (!body.localPath) return json(res, 400, { error: "localPath required" });
      const result = await opPush(body.localPath, body.remoteName);
      return json(res, result.ok ? 200 : 400, result);
    }
    case "/find": {
      const body = await readJsonBody<FindQuery>(req);
      const result = await opFind(body);
      return json(res, 200, result);
    }
    case "/boot": {
      ensureEmulatorRunning();
      return json(res, 200, { ok: true, note: "supervisor ensure-running signaled" });
    }
    case "/live": {
      const body = await readJsonBody<{ on?: boolean }>(req).catch(() => ({ on: true }));
      if (body.on === false) {
        stopLiveSession(true);
      } else {
        live.wanted = true;
        await serializeLive(startLiveSession);
      }
      return json(res, 200, { ok: true, liveActive: liveActive(), mode: liveActive() ? "scrcpy-h264" : "mjpeg", fps: live.stats.fps });
    }
    default:
      return json(res, 404, { error: `no route ${path}` });
  }
}

function sanitizeFilename(name: string): string {
  const base = basename(name).replace(/[^\w.\- ]+/g, "_").slice(0, 120);
  return base.toLowerCase().endsWith(".apk") ? base : `${base}.apk`;
}

// ── Periodic ticks ───────────────────────────────────────────────────────────
async function watchdog(): Promise<void> {
  await bootWatchdogTick();
  if (device.state === "online" && device.serial) {
    await pollForeground(device.serial);
    // Periodic reconcile: viewers may have appeared while the guest was busy.
    reconcileLive();
  }
}

// ── Boot the service ─────────────────────────────────────────────────────────
mkdirSync(APK_DIR, { recursive: true });
mkdirSync(LOG_DIR, { recursive: true });
restServer.listen(REST_PORT, "127.0.0.1", () => log(`REST listening on 127.0.0.1:${REST_PORT}`));
httpServer.listen(SOCKET_PORT, () => log(`socket.io listening on :${SOCKET_PORT}`));

void (async () => {
  ensureEmulatorRunning();
  void captureLoop();
  for (;;) {
    try {
      await watchdog();
    } catch (err) {
      log(`watchdog error: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((r) => setTimeout(r, 4_000));
  }
})();

void (async () => {
  for (;;) {
    await new Promise((r) => setTimeout(r, 60_000));
    try {
      // Light slow tick: refresh packages + facts only while online, and never
      // while a capture or foreground poll owns the adb channel.
      if (device.state === "online" && device.serial && !device.busy) {
        await refreshPackages(device.serial);
        await hydrateDeviceInfo(device.serial);
      }
    } catch {
      /* next tick */
    }
  }
})();

// Keep spawnSync referenced for future maintenance tooling (no unused import).
void spawnSync;

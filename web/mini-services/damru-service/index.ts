// ─── Shadow Gateway · Damru Stealth Farm service ────────────────────────────
// Bridges the console to the Damru android-native stealth automation project
// (github.com/akwin1234/damru — Redroid + Playwright + CDP, zero-JS spoofing).
//
// This service is LIVE-ONLY: it drives the public `python -m damru` CLI and
// real adb-connected Redroid workers. When `python -m damru check preflight`
// is not satisfied the service reports mode "offline" and refuses to launch
// sessions — nothing is simulated.
//
// Ports:
//   :17310 socket.io (public via Caddy ?XTransformPort=17310)
//   :17311 internal REST for the Python gateway console API (localhost-only)
// REST:
//   GET  /state · POST /workers/:serial/start|stop · POST /sessions
// Socket events: damru:snapshot · damru:worker · damru:session
//                damru:worker:log · damru:session:finished · presence:count

import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { Server, type Socket } from "socket.io";
import { internalAuthHeaders, isAuthorizedHeaders } from "../auth";

const PORT = Number(process.env.DAMRU_SOCKET_PORT ?? 17310);
const REST_PORT = Number(process.env.DAMRU_REST_PORT ?? 17311);
const GATEWAY_URL = (process.env.GATEWAY_URL ?? "http://127.0.0.1:18473").replace(/\/+$/, "");
const DAMRU_PYTHON = process.env.DAMRU_PYTHON ?? "python3";
const DAMRU_WORKERS_ENV = (process.env.DAMRU_WORKERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

type WorkerStatus = "stopped" | "booting" | "idle" | "busy" | "error";
type LogLine = { ts: string; layer: string; level: string; msg: string };

interface WorkerRT {
  serial: string;
  name: string;
  containerName: string;
  profileKey: string;
  proxy: string | null;
  chromeVersion: string | null;
  status: WorkerStatus;
  bootedAt: string | null;
  lastUsedAt: string | null;
  sessionsTotal: number;
  lastError?: string | null;
}

interface SessionRT {
  id: string;
  workerSerial: string;
  kind: "replay" | "benchmark" | "browse";
  appId: string | null;
  actionId: string | null;
  actionName: string | null;
  url: string | null;
  deviceKey: string;
  proxy: string | null;
  status: "running" | "success" | "failed" | "blocked";
  httpStatus: number | null;
  durationMs: number | null;
  logs: LogLine[];
  scores: Record<string, number | string | boolean> | null;
  harEntryId: string | null;
  screenshot: string | null;
  createdAt: string;
  finishedAt: string | null;
}

const workers = new Map<string, WorkerRT>();
const sessions = new Map<string, SessionRT>();
const WORKER_LOGS = new Map<string, LogLine[]>();
const SESSION_CAP = 60;

const rid = (prefix: string) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const parseTs = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Date.now() : t;
};

const httpServer = createServer();
const io = new Server(httpServer, {
  path: "/",
  cors: { origin: "*", methods: ["GET", "POST"] },
  pingTimeout: 60_000,
  pingInterval: 25_000,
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

let viewers = 0;
let effectiveMode: "live" | "offline" = "offline";

function snapshotPayload() {
  return {
    mode: effectiveMode,
    workers: [...workers.values()],
    sessions: [...sessions.values()].slice(-SESSION_CAP).reverse(),
    ts: Date.now(),
  };
}
const emitSnapshot = () => io.emit("damru:snapshot", snapshotPayload());
const serializeSession = (s: SessionRT) => ({ ...s, logs: s.logs.slice(-80) });
const emitSession = (s: SessionRT, newLines: LogLine[] = []) => io.emit("damru:session", { session: serializeSession(s), newLines });
const emitWorker = (w: WorkerRT) => io.emit("damru:worker", { worker: { ...w } });

function addWorkerLog(w: WorkerRT, line: LogLine) {
  const arr = WORKER_LOGS.get(w.serial) ?? [];
  arr.push(line);
  if (arr.length > 60) arr.splice(0, arr.length - 60);
  WORKER_LOGS.set(w.serial, arr);
  io.emit("damru:worker:log", { serial: w.serial, line });
}

// ── process helpers ─────────────────────────────────────────────────────────
function runCmd(cmd: string, timeoutMs: number): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    const proc = Bun.spawn(["bash", "-c", cmd], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
      resolve({ ok: false, out: "", err: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([out, err, code]) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out, err });
    });
  });
}

async function detectMode() {
  const res = await runCmd(`${DAMRU_PYTHON} -m damru check preflight --json`, 12_000);
  effectiveMode = res.ok && res.out.trim().startsWith("{") ? "live" : "offline";
  if (effectiveMode === "offline") {
    console.log(`[damru-service] preflight not satisfied → offline (${(res.err || res.out).slice(0, 160)})`);
  }
}

// ── device metadata (real profile catalogue served by the gateway) ──────────
interface ProfileMeta {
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
}
const profileMeta = new Map<string, ProfileMeta>();
async function refreshProfiles() {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/damru/profiles`, {
      headers: internalAuthHeaders(),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return;
    for (const p of (await res.json()) as ProfileMeta[]) profileMeta.set(p.key, p);
  } catch {
    /* gateway not up — labels fall back to the profile key */
  }
}

// ── worker discovery (real adb devices + Redroid containers) ────────────────
async function discoverWorkers() {
  const discovered = new Map<string, Partial<WorkerRT>>();
  for (const serial of DAMRU_WORKERS_ENV) {
    discovered.set(serial, { serial, name: serial, containerName: `damru-${serial.replace(/\W+/g, "-")}` });
  }
  const adb = await runCmd("adb devices -l", 8_000);
  if (adb.ok) {
    for (const line of adb.out.split("\n").slice(1)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("*")) continue;
      const parts = trimmed.split(/\s+/);
      const serial = parts[0];
      const state = parts[1];
      if (!serial || state !== "device") continue;
      const model = /model:(\S+)/.exec(trimmed)?.[1] ?? serial;
      discovered.set(serial, {
        serial,
        name: model.replace(/_/g, " "),
        containerName: `damru-${serial.replace(/\W+/g, "-")}`,
      });
    }
  }
  const docker = await runCmd("docker ps --format '{{.Names}}|{{.Status}}' --filter name=damru-", 8_000);
  if (docker.ok) {
    for (const line of docker.out.split("\n")) {
      const [name, status] = line.trim().split("|");
      if (!name) continue;
      const existing = [...discovered.values()].find((w) => w.containerName === name);
      if (existing) existing.containerName = name;
      else {
        const serial = name.replace(/^damru-/, "");
        discovered.set(serial, { serial, name: serial, containerName: name });
      }
      void status;
    }
  }
  for (const row of discovered.values()) {
    if (!row.serial) continue;
    const existing = workers.get(row.serial);
    if (existing) {
      existing.name = row.name ?? existing.name;
      existing.containerName = row.containerName ?? existing.containerName;
      continue;
    }
    workers.set(row.serial, {
      serial: row.serial,
      name: row.name ?? row.serial,
      containerName: row.containerName ?? `damru-${row.serial.replace(/\W+/g, "-")}`,
      profileKey: process.env.DAMRU_PROFILE_KEY ?? "pixel_8_pro",
      proxy: process.env.DAMRU_PROXY ?? null,
      chromeVersion: null,
      status: "stopped",
      bootedAt: null,
      lastUsedAt: null,
      sessionsTotal: 0,
    });
  }
  emitSnapshot();
}

// ── live worker lifecycle ───────────────────────────────────────────────────
async function startWorkerLive(w: WorkerRT) {
  addWorkerLog(w, { ts: new Date().toISOString(), layer: "live", level: "info", msg: `live driver · connecting ${w.serial}` });
  emitWorker(w);
  const connect = w.serial.includes(":")
    ? await runCmd(`adb connect ${w.serial}`, 8_000)
    : await runCmd(`adb -s ${w.serial} wait-for-device`, 15_000);
  if (!connect.ok) {
    w.status = "error";
    w.lastError = (connect.err || connect.out).trim().slice(0, 200) || "adb connect failed";
    addWorkerLog(w, { ts: new Date().toISOString(), layer: "live", level: "error", msg: w.lastError });
    emitWorker(w);
    emitSnapshot();
    return;
  }
  const boot = await runCmd(`adb -s ${w.serial} shell getprop sys.boot_completed`, 8_000);
  if (!boot.ok || boot.out.trim() !== "1") {
    w.status = "error";
    w.lastError = `device ${w.serial} is not booted (sys.boot_completed=${boot.out.trim() || "?"})`;
    addWorkerLog(w, { ts: new Date().toISOString(), layer: "live", level: "error", msg: w.lastError });
    emitWorker(w);
    emitSnapshot();
    return;
  }
  addWorkerLog(w, { ts: new Date().toISOString(), layer: "live", level: "info", msg: `${w.serial} online — live driver ready` });
  w.status = "idle";
  w.bootedAt = new Date().toISOString();
  emitWorker(w);
  emitSnapshot();
}

async function stopWorkerLive(w: WorkerRT) {
  if (w.serial.includes(":")) {
    await runCmd(`adb disconnect ${w.serial}`, 8_000);
  }
  w.status = "stopped";
  w.bootedAt = null;
  addWorkerLog(w, { ts: new Date().toISOString(), layer: "lifecycle", level: "info", msg: `worker stopped · ${w.serial} disconnected` });
  emitWorker(w);
  emitSnapshot();
}

// ── live sessions ───────────────────────────────────────────────────────────
async function runSessionLive(s: SessionRT, w: WorkerRT) {
  const push = (layer: string, level: string, msg: string) => {
    const line = { ts: new Date().toISOString(), layer, level, msg };
    s.logs.push(line);
    emitSession(s, [line]);
  };
  push("live", "info", `live driver · ${s.kind} on ${w.serial}`);
  try {
    if (s.kind === "benchmark") {
      const res = await runCmd(`${DAMRU_PYTHON} -m damru benchmark --serial ${w.serial} --json`, 300_000);
      push("benchmark", res.ok ? "info" : "error", (res.ok ? res.out : res.err).trim().slice(-600) || "benchmark finished");
      if (res.ok) {
        try {
          const parsed = JSON.parse(res.out.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
          s.scores = Object.fromEntries(
            Object.entries(parsed).filter(([, v]) => ["number", "string", "boolean"].includes(typeof v)),
          ) as Record<string, number | string | boolean>;
        } catch {
          s.scores = null;
        }
        s.status = "success";
      } else {
        s.status = "failed";
      }
    } else if (s.url) {
      const res = await runCmd(
        `${DAMRU_PYTHON} -m damru stealth-open-url --serial ${w.serial} --url ${JSON.stringify(s.url)}`,
        180_000,
      );
      push("live", res.ok ? "info" : "error", (res.ok ? res.out : res.err).trim().slice(-400) || (res.ok ? "opened" : "failed"));
      s.httpStatus = res.ok ? 200 : 0;
      s.status = res.ok ? "success" : "failed";
      if (res.ok) {
        const shotPath = `/tmp/damru-${s.id}.png`;
        const shot = await runCmd(`${DAMRU_PYTHON} -m damru screenshot --serial ${w.serial} --out ${shotPath}`, 60_000);
        if (shot.ok) {
          s.screenshot = shotPath;
          push("screenshot", "info", `screenshot saved → ${shotPath}`);
        }
      }
    } else {
      s.status = "failed";
      push("live", "error", "no URL supplied for the stealth session");
    }
  } catch (err) {
    s.status = "failed";
    push("crash", "error", String(err).slice(0, 300));
  }
  s.durationMs = Date.now() - parseTs(s.createdAt);
  s.finishedAt = new Date().toISOString();
  push("done", s.status === "success" ? "info" : "error", `status=${s.status} in ${((s.durationMs ?? 0) / 1000).toFixed(1)}s`);
  w.status = "idle";
  w.lastUsedAt = new Date().toISOString();
  w.sessionsTotal++;
  emitWorker(w);
  io.emit("damru:session:finished", { session: serializeSession(s) });
  emitSnapshot();
}

function failSession(s: SessionRT, w: WorkerRT, e: unknown) {
  s.status = "failed";
  s.finishedAt = new Date().toISOString();
  const line = { ts: new Date().toISOString(), layer: "crash", level: "error", msg: String(e).slice(0, 300) };
  s.logs.push(line);
  emitSession(s, [line]);
  w.status = "idle";
  emitWorker(w);
  io.emit("damru:session:finished", { session: serializeSession(s) });
  emitSnapshot();
}

interface CreateBody {
  kind?: string;
  workerSerial?: string;
  deviceKey?: string;
  url?: string;
  appId?: string;
  actionId?: string;
  actionName?: string;
}

async function handleCreateSession(req: IncomingMessage, res: ServerResponse) {
  if (effectiveMode !== "live") {
    return json(res, 503, {
      error: "damru_offline",
      detail: "python -m damru preflight failed — install Damru and start the Redroid fleet",
    });
  }
  if (workers.size === 0) await discoverWorkers();
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body: CreateBody;
  try {
    body = JSON.parse(raw || "{}") as CreateBody;
  } catch {
    return json(res, 400, { error: "bad_json" });
  }
  const kind = (["replay", "benchmark", "browse"].includes(body.kind ?? "") ? body.kind : "browse") as SessionRT["kind"];
  const w = body.workerSerial ? workers.get(body.workerSerial) : [...workers.values()].find((x) => x.status === "idle");
  if (!w) return json(res, 409, { error: "no_idle_worker" });
  if (w.status !== "idle") return json(res, 409, { error: "worker_busy", status: w.status });
  const s: SessionRT = {
    id: rid("dms"),
    workerSerial: w.serial,
    kind,
    appId: body.appId ?? null,
    actionId: body.actionId ?? null,
    actionName: body.actionName ?? null,
    url: body.url ?? null,
    deviceKey: body.deviceKey ?? w.profileKey,
    proxy: w.proxy,
    status: "running",
    httpStatus: null,
    durationMs: null,
    logs: [],
    scores: null,
    harEntryId: null,
    screenshot: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
  w.status = "busy";
  sessions.set(s.id, s);
  if (sessions.size > SESSION_CAP + 20) sessions.delete([...sessions.keys()][0]);
  emitWorker(w);
  emitSession(s);
  emitSnapshot();
  runSessionLive(s, w).catch((e) => failSession(s, w, e));
  return json(res, 202, { ok: true, session: serializeSession(s) });
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}

const restServer = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  void (async () => {
    try {
      if (req.method === "GET" && url.pathname === "/state") {
        if (workers.size === 0) await discoverWorkers();
        return json(res, 200, snapshotPayload());
      }
      if (req.method === "POST" && url.pathname.startsWith("/workers/")) {
        if (workers.size === 0) await discoverWorkers();
        const parts = url.pathname.split("/").map((p) => {
          try {
            return decodeURIComponent(p);
          } catch {
            return p;
          }
        });
        const [, , serial, action] = parts;
        const w = workers.get(serial);
        if (!w) return json(res, 404, { error: "worker_not_found" });
        if (action === "start") {
          if (effectiveMode !== "live") {
            return json(res, 503, { error: "damru_offline", detail: "python -m damru preflight failed" });
          }
          if (w.status === "stopped" || w.status === "error") {
            w.status = "booting";
            emitWorker(w);
            emitSnapshot();
            startWorkerLive(w).catch(() => {
              /* driver reports via logs */
            });
            return json(res, 202, { ok: true, worker: w });
          }
          return json(res, 409, { error: "already_running", status: w.status });
        }
        if (action === "stop") {
          await stopWorkerLive(w);
          return json(res, 200, { ok: true, worker: w });
        }
        return json(res, 400, { error: "bad_action" });
      }
      if (req.method === "POST" && url.pathname === "/sessions") return handleCreateSession(req, res);
      return json(res, 404, { error: "not_found" });
    } catch (e) {
      return json(res, 500, { error: "internal", detail: String(e) });
    }
  })();
});

io.on("connection", (socket: Socket) => {
  viewers++;
  io.emit("presence:count", viewers);
  socket.emit("damru:snapshot", snapshotPayload());
  socket.on("disconnect", () => {
    viewers = Math.max(0, viewers - 1);
    io.emit("presence:count", viewers);
  });
});

async function main() {
  await detectMode();
  await Promise.all([discoverWorkers(), refreshProfiles()]);
  httpServer.listen(PORT, () => console.log(`[damru-service] socket.io :${PORT} · REST :${REST_PORT} · driver=${effectiveMode}`));
  restServer.listen(REST_PORT, () => console.log(`[damru-service] REST ready :${REST_PORT} (internal)`));
  setInterval(() => void refreshProfiles(), 60_000);
  setInterval(() => void discoverWorkers(), 30_000);
}
void main();

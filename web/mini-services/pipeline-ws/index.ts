// ─── Shadow Gateway · Pipeline real-time push service ────────────────────────
// Subscribes browsers to pipeline job progress over WebSocket (socket.io).
// Internally polls the Next.js /api/jobs endpoint (which also advances the
// time-based pipeline), diffs the snapshot, and emits granular events:
//   pipeline:snapshot  → full job list (on any structural change)
//   pipeline:progress  → lightweight per-job progress deltas (high frequency)
//   pipeline:log       → newly appended layer log lines
//   pipeline:finished  → job finalized (app created)
//   presence:count     → connected viewers (watching live)
import { createServer } from "http";
import { Server } from "socket.io";

const NEXT_API = process.env.PIPELINE_NEXT_API ?? "http://127.0.0.1:3000/api/jobs";
const PORT = Number(process.env.PIPELINE_PORT ?? 3003);
const POLL_MS = 600;

type LogLine = { ts: string; layer: string; level: string; msg: string };
type Job = {
  id: string;
  fileName: string;
  appName: string | null;
  mode: string;
  status: string;
  stage: string;
  progress: number;
  actionsFound: number | null;
  appId: string | null;
  createdAt: string;
  finishedAt: string | null;
  layerLogs: LogLine[] | null;
};

const httpServer = createServer();
const io = new Server(httpServer, {
  // DO NOT change the path — Caddy forwards "/" with ?XTransformPort=3003 here
  path: "/",
  cors: { origin: "*", methods: ["GET", "POST"] },
  pingTimeout: 60_000,
  pingInterval: 25_000,
});

// ── state ────────────────────────────────────────────────────────────────────
let lastSnapshot: string = "";
const jobProgressMemo = new Map<string, { progress: number; status: string; logCount: number; stage: string }>();

async function fetchJobs(): Promise<Job[]> {
  try {
    const res = await fetch(NEXT_API, { headers: { "x-shadow-ws": "ticker" }, signal: AbortSignal.timeout(4000) });
    if (!res.ok) return [];
    return (await res.json()) as Job[];
  } catch {
    return [];
  }
}

function diffAndEmit(jobs: Job[]) {
  const snapshot = JSON.stringify(
    jobs.map((j) => [j.id, j.status, j.progress, j.stage, j.actionsFound, (j.layerLogs ?? []).length].join(":")),
  );

  if (snapshot !== lastSnapshot) {
    const isFirst = lastSnapshot === "";
    lastSnapshot = snapshot;

    // full snapshot to everyone (small payload, ~10 jobs max)
    io.emit("pipeline:snapshot", { jobs, at: new Date().toISOString() });

    for (const j of jobs) {
      const memo = jobProgressMemo.get(j.id);
      const logs = j.layerLogs ?? [];

      if (!memo) {
        jobProgressMemo.set(j.id, { progress: j.progress, status: j.status, logCount: logs.length, stage: j.stage });
        continue;
      }

      // lightweight progress frame
      if (memo.progress !== j.progress || memo.stage !== j.stage) {
        io.emit("pipeline:progress", { id: j.id, progress: j.progress, stage: j.stage, status: j.status });
      }

      // new terminal lines
      if (logs.length > memo.logCount) {
        for (const line of logs.slice(memo.logCount)) {
          io.emit("pipeline:log", { id: j.id, line });
        }
      }

      // finalized
      if (memo.status === "running" && j.status === "done") {
        io.emit("pipeline:finished", { id: j.id, appId: j.appId, actionsFound: j.actionsFound, appName: j.appName });
      }

      jobProgressMemo.set(j.id, { progress: j.progress, status: j.status, logCount: logs.length, stage: j.stage });
    }

    if (!isFirst) void 0; // snapshot emitted above covers list-level changes
  } else {
    // no structural change, but push a heartbeat so clients can render latency
    io.emit("pipeline:heartbeat", { at: new Date().toISOString(), jobs: jobs.length });
  }
}

async function tick() {
  const jobs = await fetchJobs();
  if (jobs.length > 0) diffAndEmit(jobs);
  else io.emit("pipeline:heartbeat", { at: new Date().toISOString(), jobs: 0, degraded: true });
}

setInterval(tick, POLL_MS);

// ── connections ──────────────────────────────────────────────────────────────
io.on("connection", (socket) => {
  socket.emit("pipeline:hello", { msg: "shadow pipeline stream", pollMs: POLL_MS });
  broadcastPresence();
  console.log(`[ws] client connected: ${socket.id} (viewers: ${io.engine.clientsCount})`);

  socket.on("subscribe:jobs", () => {
    // push an immediate fresh snapshot to the subscriber
    void fetchJobs().then((jobs) => {
      socket.emit("pipeline:snapshot", { jobs, at: new Date().toISOString() });
    });
  });

  socket.on("disconnect", () => {
    broadcastPresence();
    console.log(`[ws] client disconnected: ${socket.id} (viewers: ${io.engine.clientsCount})`);
  });
});

function broadcastPresence() {
  io.emit("presence:count", { viewers: io.engine.clientsCount });
}

httpServer.listen(PORT, () => {
  console.log(`[ws] Shadow pipeline stream listening on :${PORT}`);
});

process.on("SIGTERM", () => {
  httpServer.close(() => process.exit(0));
});
process.on("SIGINT", () => {
  httpServer.close(() => process.exit(0));
});

// ─── Mini-services launcher ─────────────────────────────────────────────────
// Starts the three real Bun services that back the console:
//   · device-service  (:17312 socket.io, :17313 REST) — real Android device
//   · damru-service   (:17310 socket.io, :17311 REST) — live Damru stealth farm
//   · pipeline-ws     (:17303 socket.io)               — job progress push
// Run with `pnpm services` from web/. Ctrl-C stops all children.

import { spawn, type ChildProcess } from "node:child_process";

const bunBin = process.env.BUN_BIN?.trim() || "bun";

const services = [
  { name: "device-service", cwd: "mini-services/device-service" },
  { name: "damru-service", cwd: "mini-services/damru-service" },
  { name: "pipeline-ws", cwd: "mini-services/pipeline-ws" },
];

const children: Array<{ svc: (typeof services)[number]; proc: ChildProcess }> = services.map((svc) => {
  const proc = spawn(bunBin, ["run", "start"], {
    cwd: svc.cwd,
    stdio: "inherit",
    env: process.env,
  });
  console.log(`[services] started ${svc.name} (pid ${proc.pid ?? "?"})`);
  return { svc, proc };
});

let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const { proc } of children) {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
  }
  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

for (const { svc, proc } of children) {
  proc.on("exit", (code) => {
    if (!stopping) {
      console.error(`[services] ${svc.name} exited with code ${code ?? "signal"}`);
      shutdown(code === 0 ? 1 : code ?? 1);
    }
  });
  proc.on("error", (err) => {
    if (!stopping) {
      console.error(`[services] ${svc.name} failed to start: ${err.message}`);
      shutdown(1);
    }
  });
}

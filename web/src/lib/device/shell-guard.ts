// ─── Guarded shell execution for the virtual phone terminal ─────────────────
// The phone's Termux app runs REAL commands against the sandbox host — so it
// inherits the exact same safety posture as the workflow engine's shell step:
// a hard blocklist of destructive patterns, output caps and a hard timeout.
// This module is deliberately standalone (no imports from the engine) so the
// runtime never pulls the workflow machinery into its dependency graph.

import { exec } from "child_process";

/**
 * Destructive-pattern blocklist. Any match refuses the command outright.
 * (Same posture as the engine's SHELL_BLOCKLIST — network/auth sanity rules
 * for curl are intentionally NOT blocked: the sandbox is the device.)
 */
export const SHELL_BLOCKLIST: RegExp[] = [
  /rm\s+-rf\s+\/(?:\s|$)/i, // rm -rf / (root wipe)
  /mkfs/i, // filesystem format
  /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;?\s*:/, // fork bomb
  /dd\s+if=.*of=\/dev\/[sh]d[a-z]/i, // raw disk write
  /shutdown|reboot|halt|poweroff/i, // host power control
  /chmod\s+-R\s+777\s+\//i, // permission nuke from root
  />\s*\/dev\/[sh]d[a-z]/i, // redirect into raw device
];

/** Guard result for a command string. */
export function guardCommand(command: string): { ok: boolean; reason?: string } {
  for (const pattern of SHELL_BLOCKLIST) {
    if (pattern.test(command)) {
      return { ok: false, reason: `refused by safety guard (matched ${pattern.source.slice(0, 34)}…)` };
    }
  }
  return { ok: true };
}

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/**
 * Run a shell command with a hard timeout, bounded buffers and abort support.
 * Never throws for non-zero exits — spawn-level failures reject.
 */
export function runShell(command: string, opts: { timeoutSec: number; signal?: AbortSignal }): Promise<ShellResult> {
  const started = Date.now();
  return new Promise<ShellResult>((resolve, reject) => {
    exec(
      command,
      {
        timeout: Math.min(60, Math.max(1, opts.timeoutSec)) * 1000,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
        killSignal: "SIGKILL",
        cwd: process.env.HOME ?? process.cwd(),
      },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: number }).code !== "number" && !stdout && !stderr) {
          reject(err);
          return;
        }
        resolve({
          code: typeof (err as { code?: number })?.code === "number" ? (err as { code: number }).code : 0,
          stdout: stdout.slice(0, 32_000),
          stderr: stderr.slice(0, 8_000),
          durationMs: Date.now() - started,
        });
      },
    );
    opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

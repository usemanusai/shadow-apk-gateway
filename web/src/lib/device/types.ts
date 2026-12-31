// ─── Real Phone: shared types ────────────────────────────────────────────────
// The console drives a REAL Android device (emulator AVD, adb-backed). These
// types are the wire contract between the runtime (server), the SSE stream and
// the phone view (client). Every field reflects real device facts.

import type { DeviceEventPayload } from "@/lib/device/runtime";

export type { DeviceEventPayload };

/** Who performed an action on the phone. */
export type DeviceActionSource = "user" | "agent" | "system";

/** Emulator/device lifecycle states (reported by the device-service). */
export type DeviceLifecycle = "absent" | "kernel" | "adbd" | "booting" | "online" | "crashed";

/** Device-level state — all values read from the real device. */
export interface DeviceState {
  state: DeviceLifecycle;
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
}

/** A real third-party package installed on the device. */
export interface DevicePackage {
  pkg: string;
  path: string;
  name: string;
  installedAt: number;
}

/** Everything the SSE `snapshot` delivers on connect. */
export interface DeviceSnapshot {
  device: DeviceState;
  packages: DevicePackage[];
  recentEvents: DeviceEventPayload[];
}

/** SSE transport envelope. */
export type DeviceStreamMessage =
  | { kind: "snapshot"; snapshot: DeviceSnapshot }
  | { kind: "event"; event: DeviceEventPayload }
  | { kind: "device"; device: DeviceState }
  | { kind: "heartbeat"; ts: number };

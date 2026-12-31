// ─── useDeviceStream: live client mirror of the REAL Android phone ──────────
// Two channels:
//   · SSE /api/device/stream  — honest event feed + device state (snapshot,
//     per-action events, periodic device syncs).
//   · socket.io /?XTransformPort=17312 — the REAL screen: scrcpy-server H.264
//     (MediaCodec in-guest, ~10+fps real-time) decoded with the browser's
//     native WebCodecs VideoDecoder and painted to a canvas (H264CanvasPlayer),
//     with an MJPEG frame baseline beneath it. The live stream starts
//     automatically while the device is online and a viewer is present.
// Manual control goes through /api/device/action (real input injection).

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { H264CanvasPlayer } from "./h264Player";
import type { DeviceEventPayload, DeviceSnapshot, DeviceState, DeviceStreamMessage } from "@/lib/device/types";

export interface Ripple {
  id: string;
  x: number;
  y: number;
  label?: string;
  agent: boolean;
  probe: boolean;
}

export interface Toast {
  id: string;
  title: string;
  body: string;
  severity: string;
}

export interface DeviceFrame {
  src: string;
  seq: number;
  ts: number;
  w: number;
  fmt: string;
}

export interface LiveStats {
  liveActive: boolean;
  mode: string;
  fps: number;
  width: number;
  height: number;
  packets: number;
  uptimeSec: number;
}

const EVENT_CAP = 120;

export function useDeviceStream() {
  const [device, setDevice] = useState<DeviceState | null>(null);
  const [packages, setPackages] = useState<DeviceSnapshot["packages"]>([]);
  const [events, setEvents] = useState<DeviceEventPayload[]>([]);
  const [ripples, setRipples] = useState<Ripple[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [flash, setFlash] = useState(false);
  const [connected, setConnected] = useState(false);
  const [lastAgent, setLastAgent] = useState<{ label: string; at: number } | null>(null);
  const [frame, setFrame] = useState<DeviceFrame | null>(null);
  const [liveActive, setLiveActive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveStats, setLiveStats] = useState<LiveStats | null>(null);

  const esRef = useRef<EventSource | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const rippleTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playerRef = useRef<H264CanvasPlayer | null>(null);
  const liveOptOutRef = useRef(false); // user turned the live stream off — respect it
  const liveRetryAtRef = useRef(0); // error cooldown so failures cannot spin

  const applySnapshot = useCallback((snap: DeviceSnapshot) => {
    setDevice(snap.device);
    setPackages(snap.packages);
    setEvents(snap.recentEvents ? [...snap.recentEvents].reverse() : []);
  }, []);

  const pushRipple = useCallback((r: Ripple) => {
    setRipples((prev) => [...prev.slice(-14), r]);
    const t = setTimeout(() => {
      setRipples((prev) => prev.filter((p) => p.id !== r.id));
      rippleTimers.current.delete(r.id);
    }, 1_100);
    rippleTimers.current.set(r.id, t);
  }, []);

  // ── SSE: state + honest action feed ────────────────────────────────────────
  useEffect(() => {
    const es = new EventSource("/api/device/stream");
    esRef.current = es;

    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);

    es.addEventListener("snapshot", (ev) => {
      try {
        const msg = JSON.parse((ev as MessageEvent).data) as { kind: "snapshot"; snapshot: DeviceSnapshot };
        applySnapshot(msg.snapshot);
        setConnected(true);
      } catch {
        /* malformed frame — ignore */
      }
    });
    es.addEventListener("event", (ev) => {
      try {
        const msg = JSON.parse((ev as MessageEvent).data) as { kind: "event"; event: DeviceEventPayload };
        const e = msg.event;
        setEvents((prev) => [...prev.slice(-(EVENT_CAP - 1)), e]);
        if (e.type === "tap" || e.type === "probe" || e.type === "swipe") {
          if (typeof e.x === "number" && typeof e.y === "number") {
            pushRipple({ id: e.id, x: e.x, y: e.y, label: e.agentLabel, agent: e.source === "agent", probe: e.type === "probe" });
          }
        }
        if (e.type === "notify") {
          const data = (e.data ?? {}) as { body?: string; severity?: string };
          const toast: Toast = { id: e.id, title: e.label ?? "Notification", body: data.body ?? "", severity: data.severity ?? "info" };
          setToasts((prev) => [...prev.slice(-3), toast]);
          setTimeout(() => setToasts((prev) => prev.filter((p) => p.id !== toast.id)), 4_800);
        }
        if (e.type === "screenshot") {
          setFlash(true);
          setTimeout(() => setFlash(false), 420);
        }
        if (e.source === "agent") {
          setLastAgent({ label: e.agentLabel ?? e.label ?? e.type, at: e.ts });
        }
      } catch {
        /* malformed frame — ignore */
      }
    });
    es.addEventListener("device", (ev) => {
      try {
        const msg = JSON.parse((ev as MessageEvent).data) as { kind: "device"; device: DeviceState };
        setDevice(msg.device);
      } catch {
        /* malformed frame — ignore */
      }
    });

    return () => {
      es.close();
      esRef.current = null;
      for (const t of rippleTimers.current.values()) clearTimeout(t);
      rippleTimers.current.clear();
    };
  }, [applySnapshot, pushRipple]);

  // ── H.264 live decoding (WebCodecs → canvas) ──────────────────────────────
  const stopLiveDecoding = useCallback(() => {
    playerRef.current?.destroy();
    playerRef.current = null;
    setLiveActive(false);
  }, []);

  /** Single decoder attach path: bind a WebCodecs player to the CURRENT canvas.
   *  Idempotent — a healthy player on the live node is left untouched. */
  const ensureDecoder = useCallback((): void => {
    const el = canvasRef.current;
    if (!el || liveOptOutRef.current) return;
    if (playerRef.current) return;
    if (Date.now() - liveRetryAtRef.current < 12_000) return;
    try {
      const player = new H264CanvasPlayer({
        canvas: el,
        onReady: () => setLiveActive(true),
        onError: (message) => {
          // Persistent failure only: fall back to the MJPEG frame stream and
          // schedule a WebCodecs retry after the cooldown.
          setLiveError(`H.264 decode failed (${message}) — falling back to frame stream`);
          stopLiveDecoding();
          liveRetryAtRef.current = Date.now();
        },
      });
      player.liveRetrySignal = null;
      playerRef.current = player;
      setLiveActive(true);
      socketRef.current?.emit("device:request-live", { on: true });
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : "live stream unavailable");
      liveRetryAtRef.current = Date.now();
    }
  }, [stopLiveDecoding]);

  /** Called by PhoneFrame when the (always-mounted) canvas attaches.
   *  Remounts (StrictMode / Fast-Refresh) swap the DOM node — the decoder is
   *  re-bound to the live node here, otherwise frames would render into a
   *  detached element. */
  const setCanvasEl = useCallback((el: HTMLCanvasElement | null) => {
    canvasRef.current = el;
    if (el) ensureDecoder();
  }, [ensureDecoder]);

  // ── Socket.io: the real screen (H.264 live + MJPEG baseline) ───────────────
  useEffect(() => {
    const socket = io("/?XTransformPort=17312", { path: "/", transports: ["websocket", "polling"], reconnectionDelay: 2_000 });
    socketRef.current = socket;

    socket.on("connect", () => setConnected(true));
    socket.on("disconnect", () => {
      setLiveActive(false);
    });

    socket.on("device:frame", (data: { buf: string; seq: number; ts: number; w: number; fmt: string }) => {
      if (!data?.buf) return;
      // Skip frames while the H.264 live view is active (the canvas wins).
      if (playerRef.current) return;
      setFrame({ src: `data:image/${data.fmt === "png" ? "png" : "jpeg"};base64,${data.buf}`, seq: data.seq, ts: data.ts, w: data.w, fmt: data.fmt });
    });

    socket.on("device:live-chunk", (data: { buf: string; key?: boolean }) => {
      if (!playerRef.current || !data?.buf) return;
      try {
        const binary = Uint8Array.from(atob(data.buf), (c) => c.charCodeAt(0));
        playerRef.current.feed(binary, Boolean(data.key));
      } catch {
        /* decoder hiccup — next chunk recovers */
      }
    });

    socket.on("device:status", (st: { stream?: { liveActive?: boolean; fps?: number; mode?: string; width?: number; height?: number; packets?: number; uptimeSec?: number } }) => {
      if (st?.stream) {
        setLiveStats({
          liveActive: Boolean(st.stream.liveActive),
          mode: st.stream.mode ?? "mjpeg",
          fps: st.stream.fps ?? 0,
          width: st.stream.width ?? 0,
          height: st.stream.height ?? 0,
          packets: st.stream.packets ?? 0,
          uptimeSec: st.stream.uptimeSec ?? 0,
        });
      }
      if (st?.stream && typeof st.stream.liveActive === "boolean" && !st.stream.liveActive) {
        stopLiveDecoding();
      }
      // A running live session with no decoder yet (late canvas attach) — try.
      if (st?.stream?.liveActive && !playerRef.current) {
        ensureDecoder();
      }
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
      stopLiveDecoding();
    };
  }, []);

  const toggleLive = useCallback(
    (on: boolean) => {
      setLiveError(null);
      const socket = socketRef.current;
      if (!socket) {
        setLiveError("socket not connected");
        return;
      }
      if (!on) {
        liveOptOutRef.current = true; // respect the operator's choice
        socket.emit("device:request-live", { on: false });
        stopLiveDecoding();
        return;
      }
      liveOptOutRef.current = false;
      liveRetryAtRef.current = 0; // explicit request clears the cooldown
      ensureDecoder();
    },
    [ensureDecoder, stopLiveDecoding],
  );

  // ── Auto-live: attach the real-time stream as soon as the device is online ─
  useEffect(() => {
    if (device?.state !== "online") return;
    if (liveOptOutRef.current) return;
    if (playerRef.current) return;
    if (Date.now() - liveRetryAtRef.current < 12_000) return;
    // 900ms grace: let the service notice the viewer and boot the encoder first.
    const t = setTimeout(() => {
      void ensureDecoder();
    }, 900);
    return () => clearTimeout(t);
  }, [device?.state, ensureDecoder]);

  // ── Control plane ──────────────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/device", { cache: "no-store" });
      if (res.ok) {
        const snap = (await res.json()) as DeviceSnapshot;
        applySnapshot(snap);
      }
    } catch {
      /* offline — the SSE stream re-syncs */
    }
  }, [applySnapshot]);

  const act = useCallback(async (body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch("/api/device/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      return { ok: res.ok && data.ok !== false, error: data.error };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "network error" };
    }
  }, []);

  const uploadApk = useCallback(async (file: File): Promise<{ ok: boolean; error?: string; pkg?: string | null }> => {
    try {
      const form = new FormData();
      form.append("apk", file);
      const res = await fetch("/api/device/action", {
        method: "PUT",
        body: form,
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; pkg?: string | null };
      return { ok: res.ok && data.ok !== false, error: data.error, pkg: data.pkg };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "upload failed" };
    }
  }, []);

  return {
    device,
    packages,
    events,
    ripples,
    toasts,
    flash,
    connected,
    lastAgent,
    frame,
    liveActive,
    liveError,
    liveStats,
    toggleLive,
    setCanvasEl,
    act,
    refresh,
    uploadApk,
    setToasts,
  };
}

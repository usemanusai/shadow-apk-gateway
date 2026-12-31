// ─── Phone view: the fully controllable REAL Android device ─────────────────
// Left: the actual phone — the live screen stream from the running emulator,
// with real touch control (tap/swipe gestures inject `input tap/swipe` on the
// device), real hardware keys, a keyboard sender, and the H.264 LIVE toggle.
// Right: the device cockpit — real facts (Android version, battery, uptime,
// foreground app), the real installed-package list (launch/uninstall), the
// APK installer (catalog + upload of any .apk), a guarded on-device shell,
// quick-launch of workflow templates onto the phone, and the honest live
// event feed. Everything you see is the real device doing real things.

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine, Bot, ChevronRight, Cpu, Delete, Loader2, PackageOpen, Play, Power, RotateCcw, Smartphone,
  Terminal, Video, VideoOff, Zap,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { PhoneFrame } from "@/components/shadow/phone/PhoneFrame";
import { useDeviceStream } from "@/components/shadow/phone/useDeviceStream";
import { AIChatSidebar, type CanvasDebugEntry } from "@/components/shadow/phone/AIChatSidebar";
import { calibrateCanvasToDeviceSync, WEB_CANVAS_HEIGHT, WEB_CANVAS_WIDTH } from "@/lib/agent/calibration";

interface TemplateLite {
  id: string;
  slug: string;
  name: string;
  category: string;
  accent: string;
  description: string;
}

interface RunLite {
  id: string;
  templateSlug: string;
  templateName: string;
  status: string;
  progress: number;
  currentStepName: string | null;
}

const SOURCE_DOT: Record<string, string> = {
  user: "bg-emerald-400",
  agent: "bg-violet-400",
  system: "bg-sky-400",
};

function timeAgo(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

export function PhoneView({ onNavigate }: { onNavigate?: (view: string) => void }) {
  const { device, packages, events, ripples, toasts, flash, connected, lastAgent, frame, liveActive, liveError, liveStats, toggleLive, setCanvasEl, act, refresh, uploadApk } = useDeviceStream();
  const [templates, setTemplates] = useState<TemplateLite[]>([]);
  const [runs, setRuns] = useState<RunLite[]>([]);
  const [catalog, setCatalog] = useState<Array<{ file: string; bytes: number; label: string; pkg?: string; blurb?: string }>>([]);
  const [kbd, setKbd] = useState("");
  const [clipboardMsg, setClipboardMsg] = useState<string | null>(null);
  const [shellCmd, setShellCmd] = useState("");
  const [shellOut, setShellOut] = useState<string | null>(null);
  const [launching, setLaunching] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [canvasDebug, setCanvasDebug] = useState<CanvasDebugEntry[]>([]);

  /**
   * UI debugging hook (spec): a real pointer press on the emulator canvas
   * lands here with its exact rendered-canvas offsets. The click is mapped
   * through the SAME calibration matrix the AI pilot uses (web canvas 360×740
   * → physical device pixels at the live-probed resolution) and logged to the
   * console + the sidebar debug strip, so the physical↔virtual grid mapping
   * is visibly verifiable on every click.
   */
  const handleCanvasClickLog = useCallback(
    (info: { canvasX: number; canvasY: number; rectW: number; rectH: number }) => {
      const deviceW = device?.screenW ?? 720;
      const deviceH = device?.screenH ?? 1520;
      // Normalize the rendered element onto the reference web-canvas space,
      // then run the spec scaling matrix into device pixels.
      const normX = (info.canvasX / Math.max(1, info.rectW)) * WEB_CANVAS_WIDTH;
      const normY = (info.canvasY / Math.max(1, info.rectH)) * WEB_CANVAS_HEIGHT;
      const cal = calibrateCanvasToDeviceSync(normX, normY, deviceW, deviceH);
      console.info(
        `[canvas-click] offset=(${info.canvasX.toFixed(1)}, ${info.canvasY.toFixed(1)}) rect=${info.rectW.toFixed(0)}×${info.rectH.toFixed(0)} canvas360x740=[${normX.toFixed(1)}, ${normY.toFixed(1)}] → device=[${cal.deviceX}, ${cal.deviceY}] on ${cal.deviceW}×${cal.deviceH}`,
      );
      setCanvasDebug((prev) =>
        [...prev, { id: `dbg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, canvasX: info.canvasX, canvasY: info.canvasY, deviceX: cal.deviceX, deviceY: cal.deviceY, deviceW: cal.deviceW, deviceH: cal.deviceH, at: Date.now() }].slice(-6),
      );
    },
    [device?.screenW, device?.screenH],
  );

  // ── Data loads ────────────────────────────────────────────────────────────
  const loadTemplates = useCallback(async () => {
    try {
      const res = await fetch("/api/templates", { cache: "no-store" });
      if (res.ok) {
        const body = (await res.json()) as { templates?: TemplateLite[] } | TemplateLite[];
        setTemplates(Array.isArray(body) ? body : body.templates ?? []);
      }
      const rRes = await fetch("/api/runs?limit=6", { cache: "no-store" });
      if (rRes.ok) {
        const body = (await rRes.json()) as { runs?: RunLite[] } | RunLite[];
        setRuns(Array.isArray(body) ? body : body.runs ?? []);
      }
    } catch {
      /* panels degrade gracefully */
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    try {
      const res = await fetch("/api/device/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "catalog" }),
      });
      if (res.ok) {
        const body = (await res.json()) as { apks?: Array<{ file: string; bytes: number; label: string; pkg?: string; blurb?: string }> };
        setCatalog(body.apks ?? []);
      }
    } catch {
      /* catalog panel shows empty state */
    }
  }, []);

  useEffect(() => {
    // Deferred one tick so the loaders' setState calls happen outside the
    // synchronous effect body (avoids cascading renders on mount).
    const t = setTimeout(() => {
      void loadTemplates();
      void loadCatalog();
    }, 0);
    return () => clearTimeout(t);
  }, [loadTemplates, loadCatalog]);

  // Poll active runs while any is live.
  const hasLive = useMemo(() => runs.some((r) => r.status === "running" || r.status === "queued"), [runs]);
  useEffect(() => {
    if (!hasLive) return;
    const t = setInterval(async () => {
      try {
        const res = await fetch("/api/runs?limit=6", { cache: "no-store" });
        if (res.ok) {
          const body = (await res.json()) as { runs?: RunLite[] } | RunLite[];
          setRuns(Array.isArray(body) ? body : body.runs ?? []);
        }
      } catch {
        /* keep last snapshot */
      }
    }, 2_500);
    return () => clearInterval(t);
  }, [hasLive]);

  // Keep the feed pinned to the newest event.
  useEffect(() => {
    feedRef.current?.scrollTo({ top: 0 });
  }, [events.length]);

  const online = device?.state === "online";

  // ── Actions ───────────────────────────────────────────────────────────────
  const sendKeys = async () => {
    const text = kbd.trim();
    if (!text) return;
    setBusy("type");
    await act({ type: "type", text });
    setKbd("");
    setBusy(null);
  };

  const sendEnter = async () => {
    setBusy("enter");
    await act({ type: "enter" });
    setBusy(null);
  };

  const pasteFromHost = async () => {
    setBusy("paste");
    try {
      const hostText = await navigator.clipboard.readText().catch(() => "");
      const text = hostText || kbd;
      if (!text) {
        setClipboardMsg("host clipboard is empty");
        return;
      }
      if (text.length > 4000) {
        setClipboardMsg("clipboard text exceeds 4000 characters");
        return;
      }
      const result = await act({ type: "clipboard_paste", text });
      if (!result.ok) {
        setClipboardMsg(result.error ?? "paste failed");
        return;
      }
      setClipboardMsg(`pasted ${text.length} chars to phone`);
    } catch (err) {
      setClipboardMsg(err instanceof Error ? err.message : "paste failed");
    } finally {
      setBusy(null);
    }
  };

  const copyFromPhone = async () => {
    setBusy("copy");
    try {
      const res = await fetch("/api/device/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "clipboard_copy" }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; text?: string; error?: string };
      if (!data.ok || !data.text) {
        setClipboardMsg(data.error ?? "no text found on screen");
        return;
      }
      await navigator.clipboard.writeText(data.text);
      setClipboardMsg(`copied ${data.text.length} chars from phone`);
    } catch (err) {
      setClipboardMsg(err instanceof Error ? err.message : "copy failed");
    } finally {
      setBusy(null);
    }
  };

  const sendKey = async (key: string) => {
    setBusy(key);
    await act({ type: "key", key });
    setBusy(null);
  };

  const runShell = async () => {
    const command = shellCmd.trim();
    if (!command) return;
    setBusy("shell");
    setShellOut(null);
    const res = await fetch("/api/device/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "shell", command }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: number; stdout?: string; stderr?: string; error?: string };
    if (data.ok) {
      const out = [data.stdout ?? "", data.stderr ? `⚠ ${data.stderr}` : ""].filter(Boolean).join("\n").trim();
      setShellOut(out ? `$ ${command}\n${out.slice(0, 2_000)}` : `$ ${command}\n(exit ${data.code ?? 0}, no output)`);
    } else {
      setShellOut(`$ ${command}\n✗ ${data.error ?? "shell failed"}`);
    }
    setShellCmd("");
    setBusy(null);
  };

  const launchPkg = async (pkg: string) => {
    setLaunching(pkg);
    await act({ type: "launch", pkg });
    setTimeout(() => setLaunching(null), 1_400);
  };

  const uninstallPkg = async (pkg: string) => {
    setBusy(`uninstall:${pkg}`);
    await act({ type: "uninstall", pkg });
    await refresh();
    setBusy(null);
  };

  const installApk = async (file: string) => {
    setBusy(`install:${file}`);
    await act({ type: "install", apkId: file });
    await refresh();
    await loadCatalog();
    setBusy(null);
  };

  const onUpload = async (f: File | undefined) => {
    if (!f) return;
    setUploading(true);
    await uploadApk(f);
    await refresh();
    await loadCatalog();
    setUploading(false);
  };

  const quickRun = async (slug: string) => {
    setBusy(`run:${slug}`);
    try {
      await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ templateSlug: slug, trigger: "manual" }),
      });
      await loadTemplates();
    } catch {
      /* surfaced by the runs panel */
    }
    setBusy(null);
  };

  const takeScreenshot = async () => {
    setBusy("shot");
    await act({ type: "screenshot" });
    setBusy(null);
  };

  const powerToggle = async () => {
    if (device?.state === "absent" || device?.state === "crashed") {
      setBusy("boot");
      await act({ type: "boot" });
      setBusy(null);
    } else {
      setBusy("power");
      await act({ type: "power_off" });
      setBusy(null);
    }
  };

  const factoryReset = async () => {
    setBusy("reset");
    await act({ type: "factory_reset" });
    await refresh();
    setBusy(null);
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-zinc-100">
          <Smartphone className="h-4.5 w-4.5 text-emerald-400" /> Real Device
          <Badge variant="outline" className="border-emerald-500/40 text-[9px] uppercase tracking-wider text-emerald-300">
            android {device?.androidVersion || "…"} · adb
          </Badge>
        </h2>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className={cn("text-[9px]", connected ? "border-emerald-500/40 text-emerald-300" : "border-red-500/40 text-red-300")}>
            <span className={cn("mr-1 inline-block h-1.5 w-1.5 rounded-full", connected ? "bg-emerald-400" : "bg-red-400")} />
            {connected ? "stream live" : "reconnecting…"}
          </Badge>
          <Badge variant="outline" className="border-zinc-700 text-[9px] text-zinc-400">
            {device?.state ?? "absent"}{device?.serial ? ` · ${device.serial}` : ""}
          </Badge>
          <Button
            size="sm"
            variant="outline"
            className={cn("h-7 border-zinc-700 text-[11px]", liveActive ? "border-red-500/50 text-red-300" : "text-zinc-300")}
            disabled={!online}
            onClick={() => void toggleLive(!liveActive)}
            title="Real-time H.264 screen stream (scrcpy) — auto-starts while the device is online"
          >
            {liveActive ? <VideoOff className="mr-1 h-3 w-3" /> : <Video className="mr-1 h-3 w-3" />}
            {liveActive ? `stop live${liveStats?.fps ? ` · ${liveStats.fps}fps` : ""}` : "live h.264"}
          </Button>
          <Button size="sm" variant="outline" className="h-7 border-zinc-700 text-[11px] text-zinc-300" disabled={!online} onClick={() => void takeScreenshot()}>
            {busy === "shot" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <ArrowDownToLine className="mr-1 h-3 w-3" />} screenshot
          </Button>
          <Button size="sm" variant="outline" className="h-7 border-zinc-700 text-[11px] text-zinc-300" onClick={() => void powerToggle()}>
            {busy === "boot" || busy === "power" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Power className="mr-1 h-3 w-3" />}
            {device?.state === "absent" || device?.state === "crashed" ? "power on" : "shutdown"}
          </Button>
        </div>
      </div>
      {liveError && <p className="text-[11px] text-amber-400">live stream: {liveError}</p>}

      {/* ── Split screen: the real phone + manual controls (≈70%) | AI Co-pilot (≈30%) ── */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,7fr)_minmax(0,3fr)]">
        {/* ── Left: the real phone ── */}
        <div className="flex flex-col gap-3 xl:flex-row xl:items-start">
          <PhoneFrame
            device={device}
            frame={frame}
            liveActive={liveActive}
            liveFps={liveStats?.fps ?? 0}
            liveMode={liveStats?.mode ?? "mjpeg"}
            canvasRef={setCanvasEl}
            ripples={ripples}
            toasts={toasts}
            flash={flash}
            lastAgent={lastAgent}
            act={act}
            onPointerDebug={handleCanvasClickLog}
          />

          <div className="min-w-0 flex-1 space-y-3">
          {/* Hardware keys */}
          <div className="grid grid-cols-5 gap-1.5">
            {[
              { key: "volume_up", label: "vol +" },
              { key: "volume_down", label: "vol −" },
              { key: "power", label: "power" },
              { key: "recents", label: "recents" },
              { key: "back", label: "back" },
            ].map((k) => (
              <Button key={k.key} size="sm" variant="outline" className="h-8 border-zinc-700 px-1 text-[10px] text-zinc-300" disabled={!online || busy === k.key} onClick={() => void sendKey(k.key)}>
                {busy === k.key ? <Loader2 className="h-3 w-3 animate-spin" /> : k.label}
              </Button>
            ))}
          </div>

          {/* Keyboard sender */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-2.5">
            <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Keyboard (real input injection)</p>
            <div className="flex gap-1.5">
              <Input
                value={kbd}
                onChange={(e) => setKbd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void sendKeys();
                }}
                placeholder="type text → sent to the device…"
                className="h-8 border-zinc-700 bg-zinc-950 text-[11px]"
                disabled={!online}
              />
              <Button size="sm" className="h-8 bg-emerald-600 px-2.5 text-[11px] hover:bg-emerald-500" disabled={!online || busy === "type"} onClick={() => void sendKeys()}>
                {busy === "type" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Delete className="h-3 w-3 rotate-180" />}
              </Button>
              <Button size="sm" variant="outline" className="h-8 border-zinc-700 text-[11px] text-zinc-300" disabled={!online || busy === "enter"} onClick={() => void sendEnter()}>
                ⏎
              </Button>
            </div>
            <div className="mt-1.5 flex gap-1.5">
              <Button size="sm" variant="outline" className="h-7 flex-1 border-zinc-700 text-[10px] text-zinc-300" disabled={!online || busy === "paste"} onClick={() => void pasteFromHost()}>
                {busy === "paste" ? <Loader2 className="h-3 w-3 animate-spin" /> : "Paste host clipboard"}
              </Button>
              <Button size="sm" variant="outline" className="h-7 flex-1 border-zinc-700 text-[10px] text-zinc-300" disabled={!online || busy === "copy"} onClick={() => void copyFromPhone()}>
                {busy === "copy" ? <Loader2 className="h-3 w-3 animate-spin" /> : "Copy focused text"}
              </Button>
            </div>
            {clipboardMsg && <p className="mt-1 text-[10px] text-zinc-500">{clipboardMsg}</p>}
          </div>

          {/* On-device shell */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-2.5">
            <p className="mb-1.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              <Terminal className="h-3 w-3" /> Device shell (adb, guarded)
            </p>
            <div className="flex gap-1.5">
              <Input
                value={shellCmd}
                onChange={(e) => setShellCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void runShell();
                }}
                placeholder="getprop ro.build.version.release"
                className="h-8 border-zinc-700 bg-zinc-950 font-mono text-[11px]"
                disabled={!online}
              />
              <Button size="sm" className="h-8 bg-zinc-800 px-2.5 text-[11px] text-zinc-200 hover:bg-zinc-700" disabled={!online || busy === "shell"} onClick={() => void runShell()}>
                {busy === "shell" ? <Loader2 className="h-3 w-3 animate-spin" /> : "run"}
              </Button>
            </div>
            {shellOut && <pre className="mt-2 max-h-32 overflow-y-auto rounded-lg border border-zinc-800 bg-black/70 p-2 font-mono text-[10px] leading-relaxed text-zinc-300">{shellOut}</pre>}
          </div>
          </div>
        </div>

        {/* ── Right: the AI Co-pilot terminal (vision-driven adb control) ── */}
        <AIChatSidebar
          online={online}
          deviceLabel={device ? `${device.screenW}×${device.screenH}` : "real device"}
          debugLog={canvasDebug}
          onClearDebug={() => setCanvasDebug([])}
        />
      </div>

      {/* ── Cockpit (full width, below the split) ── */}
      <div className="grid gap-4 md:grid-cols-2">
          {/* Device facts */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <h3 className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              <Cpu className="h-3.5 w-3.5" /> Device facts
            </h3>
            <dl className="space-y-1.5 text-[11px]">
              {[
                ["model", device?.model ?? "—"],
                ["android", device?.androidVersion ? `${device.androidVersion} (SDK ${device.sdk})` : "—"],
                ["screen", device ? `${device.screenW}×${device.screenH} @${device.density}dpi` : "—"],
                ["battery", device ? `${device.battery}%` : "—"],
                ["uptime", device?.uptimeSec ? `${Math.floor(device.uptimeSec / 60)}m ${device.uptimeSec % 60}s` : "—"],
                ["foreground", device?.foregroundApp ?? (online ? "home" : "—")],
                ["packages", device ? String(packages.length) : "—"],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-2">
                  <dt className="text-zinc-500">{k}</dt>
                  <dd className="truncate font-mono text-zinc-300">{v}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-3 flex gap-1.5">
              <Button size="sm" variant="outline" className="h-7 flex-1 border-zinc-700 text-[10px] text-zinc-300" onClick={() => void refresh()}>
                <RotateCcw className="mr-1 h-3 w-3" /> refresh
              </Button>
              <Button size="sm" variant="outline" className="h-7 flex-1 border-red-500/30 text-[10px] text-red-300 hover:bg-red-950/40" disabled={!online || busy === "reset"} onClick={() => void factoryReset()}>
                {busy === "reset" ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Power className="mr-1 h-3 w-3" />} factory reset
              </Button>
            </div>
          </section>

          {/* Installed packages (real) */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <h3 className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              <PackageOpen className="h-3.5 w-3.5" /> Installed packages
              <span className="ml-auto font-mono text-[9px] text-zinc-600">{packages.length} third-party</span>
            </h3>
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1 [scrollbar-color:theme(colors.zinc.700)_transparent] [scrollbar-width:thin]">
              {packages.length === 0 && <p className="py-3 text-center text-[10px] text-zinc-600">no third-party packages — install an APK below</p>}
              {packages.map((p) => (
                <div key={p.pkg} className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-medium text-zinc-200">{p.name}</span>
                    <span className="block truncate font-mono text-[9px] text-zinc-600">{p.pkg}</span>
                  </span>
                  <Button size="sm" variant="outline" className="h-6 border-zinc-700 px-2 text-[10px] text-zinc-300" disabled={!online || launching === p.pkg} onClick={() => void launchPkg(p.pkg)}>
                    {launching === p.pkg ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 border-red-500/30 px-2 text-[10px] text-red-300 hover:bg-red-950/40"
                    disabled={!online || busy === `uninstall:${p.pkg}`}
                    onClick={() => void uninstallPkg(p.pkg)}
                  >
                    {busy === `uninstall:${p.pkg}` ? <Loader2 className="h-3 w-3 animate-spin" /> : "✕"}
                  </Button>
                </div>
              ))}
            </div>
          </section>

          {/* APK installer */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <h3 className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              <ArrowDownToLine className="h-3.5 w-3.5" /> APK installer
            </h3>
            <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1 [scrollbar-color:theme(colors.zinc.700)_transparent] [scrollbar-width:thin]">
              {catalog.map((apk) => (
                <div key={apk.file} className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2 py-1.5" title={apk.blurb ?? apk.file}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-medium text-zinc-200">{apk.label}</span>
                    <span className="block truncate text-[9px] text-zinc-600">
                      {(apk.bytes / 1024 / 1024).toFixed(1)} MB{apk.pkg ? ` · ${apk.pkg}` : ""}
                    </span>
                  </span>
                  <Button size="sm" className="h-6 bg-emerald-600 px-2 text-[10px] hover:bg-emerald-500" disabled={!online || busy === `install:${apk.file}`} onClick={() => void installApk(apk.file)}>
                    {busy === `install:${apk.file}` ? <Loader2 className="h-3 w-3 animate-spin" /> : "install"}
                  </Button>
                </div>
              ))}
              {catalog.length === 0 && <p className="py-3 text-center text-[10px] text-zinc-600">catalog empty</p>}
            </div>
            <input ref={fileRef} type="file" accept=".apk" className="hidden" onChange={(e) => void onUpload(e.target.files?.[0])} />
            <Button size="sm" variant="outline" className="mt-2 h-7 w-full border-dashed border-zinc-700 text-[10px] text-zinc-400" disabled={uploading} onClick={() => fileRef.current?.click()}>
              {uploading ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <ArrowDownToLine className="mr-1 h-3 w-3" />}
              {uploading ? "uploading + installing…" : "upload your own .apk"}
            </Button>
          </section>

          {/* Quick-run templates on the device */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <h3 className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              <Bot className="h-3.5 w-3.5" /> Run a workflow on the phone
            </h3>
            <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1 [scrollbar-color:theme(colors.zinc.700)_transparent] [scrollbar-width:thin]">
              {templates.slice(0, 10).map((t) => {
                const run = runs.find((r) => r.templateSlug === t.slug && (r.status === "running" || r.status === "queued"));
                return (
                  <div key={t.id} className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[11px] font-medium text-zinc-200">{t.name}</span>
                      <span className="block truncate text-[9px] text-zinc-600">{t.category}</span>
                    </span>
                    {run ? (
                      <Badge variant="outline" className="border-violet-500/40 text-[9px] text-violet-300">
                        <Zap className="mr-1 h-2.5 w-2.5" /> {Math.round((run.progress ?? 0) * 100)}%
                      </Badge>
                    ) : (
                      <Button size="sm" variant="outline" className="h-6 border-zinc-700 px-2 text-[10px] text-zinc-300" disabled={busy === `run:${t.slug}`} onClick={() => void quickRun(t.slug)}>
                        {busy === `run:${t.slug}` ? <Loader2 className="h-3 w-3 animate-spin" /> : <ChevronRight className="h-3 w-3" />}
                      </Button>
                    )}
                  </div>
                );
              })}
              {templates.length === 0 && <p className="py-3 text-center text-[10px] text-zinc-600">templates load here — open the Templates view to build them</p>}
            </div>
            {onNavigate && (
              <Button size="sm" variant="ghost" className="mt-2 h-7 w-full text-[10px] text-zinc-500 hover:text-zinc-300" onClick={() => onNavigate("templates")}>
                open templates →
              </Button>
            )}
          </section>

          {/* Honest event feed (spans both columns) */}
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 md:col-span-2">
            <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              <Zap className="h-3.5 w-3.5" /> Live device feed
              <span className="ml-auto text-[9px] normal-case text-zinc-600">every action on the real phone, user + agent</span>
            </h3>
            <div ref={feedRef} className="max-h-64 space-y-1 overflow-y-auto pr-1 [scrollbar-color:theme(colors.zinc.700)_transparent] [scrollbar-width:thin]">
              {events.length === 0 && <p className="py-4 text-center text-[10px] text-zinc-600">no events yet — interact with the phone or run a workflow</p>}
              {events.map((e) => (
                <div key={e.id} className="flex items-start gap-2 rounded-md px-1.5 py-1 hover:bg-zinc-800/40">
                  <span className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", SOURCE_DOT[e.source] ?? "bg-zinc-500")} />
                  <span className="min-w-0 flex-1">
                    <span className={cn("block truncate text-[11px]", e.source === "agent" ? "text-violet-200" : e.source === "user" ? "text-zinc-200" : "text-sky-200")}>
                      <span className="mr-1.5 font-mono text-[9px] text-zinc-600">{e.type}</span>
                      {e.label}
                    </span>
                    {e.data && Object.keys(e.data).length > 0 && (
                      <span className="block truncate font-mono text-[9px] text-zinc-600">
                        {Object.entries(e.data)
                          .slice(0, 3)
                          .map(([k, v]) => `${k}=${typeof v === "object" ? "…" : String(v).slice(0, 24)}`)
                          .join("  ")}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-[9px] text-zinc-600">{timeAgo(e.ts)}</span>
                </div>
              ))}
            </div>
          </section>
      </div>
    </div>
  );
}

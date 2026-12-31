// POST /api/device/action — drive the REAL Android phone as the USER.
// Every manual interaction the Phone view offers funnels through this route
// onto the actual device via the device-service (adb-backed): taps, swipes,
// keystrokes, hardware keys, APK installs (catalog + upload), guarded shell,
// screenshots, UI dumps and element lookups. `source: "user"` is always
// honest here — the agent's traffic goes through the workflow engine instead.

import { NextResponse } from "next/server";
import { auditGateway } from "@/lib/gateway";
import { getPhoneRuntime, type HwKey } from "@/lib/device/runtime";
import { deviceBridge } from "@/lib/device/bridge";
import { decorateCatalog } from "@/lib/device/apps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HW_KEYS = new Set<HwKey>(["home", "back", "recents", "power", "volume_up", "volume_down"]);

interface ActionBody {
  type: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  durMs?: number;
  pkg?: string;
  key?: string;
  text?: string;
  command?: string;
  apkId?: string;
  actionId?: string;
  subject?: string;
  mailBody?: string;
  timeoutSec?: number;
  ns?: string;
  setting?: string;
  value?: string;
  on?: boolean;
  valueNum?: number;
  desc?: string;
}

/** Audit one device action into the gateway's audit log (best-effort). */
function audit(rt: ReturnType<typeof getPhoneRuntime>, type: string, summary: string, detail?: Record<string, unknown>): void {
  auditGateway({
    actionName: summary.slice(0, 180),
    method: "DEVICE",
    path: `/device/${type}`,
    statusCode: 200,
    paramsMasked: detail ?? {},
    event: "execute",
  });
  void rt;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function extractUiText(xml: string, focusedOnly: boolean, trim = true): string {
  const nodes = xml.match(/<node\b[^>]*>/g) ?? [];
  const out: string[] = [];
  for (const node of nodes) {
    const focused = /\bfocused="true"/.test(node);
    if (focusedOnly && !focused) continue;
    const textMatch = node.match(/\btext="([^"]*)"/);
    const descMatch = node.match(/\bcontent-desc="([^"]*)"/);
    const rawText = decodeXmlEntities(textMatch?.[1] ?? "");
    const rawDesc = decodeXmlEntities(descMatch?.[1] ?? "");
    const text = trim ? rawText.trim() : rawText;
    const desc = trim ? rawDesc.trim() : rawDesc;
    if (trim ? text : text.trim()) out.push(text);
    else if (!focusedOnly && (trim ? desc : desc.trim())) out.push(desc);
  }
  return out.join("\n");
}

function clampPct(v: number | undefined): number | null {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return n;
}

export async function POST(req: Request) {
  const rt = getPhoneRuntime();
  let body: ActionBody;
  try {
    body = (await req.json()) as ActionBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body.type !== "string") {
    return NextResponse.json({ error: "missing action type" }, { status: 400 });
  }

  try {
    switch (body.type) {
      // ── Touch & keys (real input injection) ──
      case "tap": {
        const x = clampPct(body.x);
        const y = clampPct(body.y);
        if (x === null || y === null) return NextResponse.json({ error: "x/y must be 0–100" }, { status: 400 });
        await rt.userTap(x, y);
        audit(rt, "tap", `user tap ${x.toFixed(1)}%,${y.toFixed(1)}%`);
        return NextResponse.json({ ok: true });
      }
      case "swipe": {
        const [x1, y1, x2, y2] = [clampPct(body.x1), clampPct(body.y1), clampPct(body.x2), clampPct(body.y2)];
        if (x1 === null || y1 === null || x2 === null || y2 === null) return NextResponse.json({ error: "x1/y1/x2/y2 must be 0–100" }, { status: 400 });
        await rt.userSwipe(x1, y1, x2, y2, Number(body.durMs ?? 400));
        audit(rt, "swipe", `user swipe (${x1},${y1})→(${x2},${y2})`);
        return NextResponse.json({ ok: true });
      }
      case "key": {
        if (!body.key || !HW_KEYS.has(body.key as HwKey)) return NextResponse.json({ error: "unknown key" }, { status: 400 });
        await rt.userKey(body.key as HwKey);
        audit(rt, "key", `hardware key ${body.key}`);
        return NextResponse.json({ ok: true });
      }
      case "type": {
        const text = String(body.text ?? "");
        if (!text) return NextResponse.json({ error: "text required" }, { status: 400 });
        if (text.length > 4_000) {
          return NextResponse.json({ error: "text exceeds 4000 characters" }, { status: 400 });
        }
        await rt.userType(text);
        audit(rt, "type", `user typed ${text.length} chars`);
        return NextResponse.json({ ok: true });
      }
      case "enter": {
        await rt.userEnter();
        return NextResponse.json({ ok: true });
      }
      case "clipboard_paste": {
        const text = String(body.text ?? "");
        if (!text) return NextResponse.json({ error: "text required" }, { status: 400 });
        if (text.length > 4_000) {
          return NextResponse.json({ error: "text exceeds 4000 characters" }, { status: 400 });
        }
        await rt.userType(text);
        return NextResponse.json({ ok: true });
      }
      case "clipboard_copy": {
        const xml = await rt.uiDump(true);
        const focused = extractUiText(xml, true, false);
        const all = extractUiText(xml, false, false);
        return NextResponse.json({ ok: true, text: focused || all });
      }

      // ── Apps (real launches / stops) ──
      case "launch": {
        if (!body.pkg) return NextResponse.json({ error: "pkg required" }, { status: 400 });
        await rt.userLaunch(body.pkg);
        audit(rt, "launch", `user launched ${body.pkg}`);
        return NextResponse.json({ ok: true });
      }
      case "close": {
        if (!body.pkg) return NextResponse.json({ error: "pkg required" }, { status: 400 });
        await deviceBridge.control({ type: "close", pkg: body.pkg, source: "user" });
        return NextResponse.json({ ok: true });
      }

      // ── Chat on the real surface ──
      case "chat_send": {
        const text = String(body.text ?? "").trim().slice(0, 4_000);
        if (!text) return NextResponse.json({ error: "text required" }, { status: 400 });
        await rt.userChatSend(text);
        return NextResponse.json({ ok: true });
      }

      // ── Real device shell ──
      case "shell": {
        const command = String(body.command ?? "").trim().slice(0, 2_000);
        if (!command) return NextResponse.json({ error: "command required" }, { status: 400 });
        const out = await rt.userShell(command);
        audit(rt, "shell", `device shell: ${command.slice(0, 120)} → exit ${out.code}`);
        return NextResponse.json({ ok: true, ...out });
      }

      // ── Install / uninstall (real APKs) ──
      case "install": {
        if (!body.apkId) return NextResponse.json({ error: "apkId required" }, { status: 400 });
        const result = await rt.userInstallCatalog(body.apkId);
        audit(rt, "install", `APK ${body.apkId}: ${result.ok ? "installed" : result.error}`, { apkId: body.apkId });
        return NextResponse.json(result, { status: result.ok ? 200 : 400 });
      }
      case "uninstall": {
        if (!body.pkg) return NextResponse.json({ error: "pkg required" }, { status: 400 });
        const result = await rt.userUninstall(body.pkg);
        audit(rt, "uninstall", `package ${body.pkg}: ${result.ok ? "removed" : result.error}`);
        return NextResponse.json(result, { status: result.ok ? 200 : 400 });
      }

      // ── Intent-driven verbs (real Android intents) ──
      case "mail_compose": {
        await rt.userMailCompose(String(body.subject ?? "(no subject)").slice(0, 160), String(body.mailBody ?? body.text ?? "").slice(0, 500));
        return NextResponse.json({ ok: true });
      }
      case "camera_shot": {
        await rt.userCameraShot();
        return NextResponse.json({ ok: true });
      }
      case "select_action": {
        if (!body.pkg || !body.actionId) return NextResponse.json({ error: "pkg and actionId required" }, { status: 400 });
        await rt.userSelectAction(body.pkg, body.actionId);
        return NextResponse.json({ ok: true });
      }

      // ── Quick controls (real device settings) ──
      case "charging": {
        await rt.setCharging(body.on === true);
        return NextResponse.json({ ok: true });
      }
      case "brightness": {
        await rt.setBrightness(Number(body.valueNum ?? body.value ?? 72));
        return NextResponse.json({ ok: true });
      }
      case "volume": {
        await rt.setVolume(Number(body.valueNum ?? body.value ?? 60));
        return NextResponse.json({ ok: true });
      }

      // ── Power / reset ──
      case "power_off": {
        await rt.factoryPowerOff();
        return NextResponse.json({ ok: true });
      }
      case "factory_reset": {
        const res = await rt.factoryReset();
        audit(rt, "factory_reset", `reset removed ${res.removed} package(s)`);
        return NextResponse.json({ ...res });
      }
      case "boot": {
        await rt.boot();
        return NextResponse.json({ ok: true });
      }

      // ── Introspection (real reads) ──
      case "screenshot": {
        const shot = await rt.screenshot();
        audit(rt, "screenshot", `screenshot ${shot.ref}`);
        return NextResponse.json({ ok: true, ...shot });
      }
      case "ui_dump": {
        const xml = await rt.uiDump();
        return NextResponse.json({ ok: true, xml });
      }
      case "find": {
        const q = { text: body.text, desc: body.desc, contains: true } as { text?: string; desc?: string; contains?: boolean };
        if (body.text) q.text = body.text;
        else if (body.desc) q.desc = body.desc;
        else return NextResponse.json({ error: "text or desc required" }, { status: 400 });
        const res = await rt.find(q);
        return NextResponse.json({ ok: res.found, ...res });
      }
      case "settings": {
        if (!body.ns || !body.setting || body.value === undefined) return NextResponse.json({ error: "ns, setting and value required" }, { status: 400 });
        await deviceBridge.control({ type: "settings", ns: body.ns, setting: body.setting, value: body.value, source: "user" });
        return NextResponse.json({ ok: true });
      }
      case "catalog": {
        const apks = await deviceBridge.apkCatalog();
        return NextResponse.json({ ok: true, apks: decorateCatalog(apks) });
      }

      default:
        return NextResponse.json({ error: `unknown action type "${body.type}"` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "device action failed" }, { status: 500 });
  }
}

/** POST /api/device/action?upload=1 — multipart APK upload → real install. */
export async function PUT(req: Request) {
  const rt = getPhoneRuntime();
  try {
    const form = await req.formData();
    const file = form.get("apk");
    if (!(file instanceof File)) return NextResponse.json({ error: "apk file required" }, { status: 400 });
    if (!file.name.toLowerCase().endsWith(".apk")) return NextResponse.json({ error: "only .apk files are accepted" }, { status: 400 });
    if (file.size > 250 * 1024 * 1024) return NextResponse.json({ error: "APK exceeds 250MB" }, { status: 413 });

    const bytes = Buffer.from(await file.arrayBuffer());
    const res = await fetch(`http://127.0.0.1:17313/install-upload?filename=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(360_000),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; saved?: string; pkg?: string | null };
    audit(rt, "install_upload", `${file.name} (${(bytes.length / 1024 / 1024).toFixed(1)}MB): ${data.ok ? "installed" : data.error ?? "stored"}`);
    return NextResponse.json({ ok: res.ok, saved: data.saved, pkg: data.pkg ?? null, error: data.error }, { status: res.status });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "upload failed" }, { status: 500 });
  }
}


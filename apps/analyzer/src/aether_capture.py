"""Full dynamic capture via the live Aether AI Phone APK Lab MCP fleet.

Reuses the existing 11-server, 223-tool Rust daemon at 127.0.0.1:8793
(`aether-apk-lab-mcp.service`) instead of reimplementing device capture.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from apps.analyzer.src.ui_device import resolve_adb_path

DEFAULT_MCP_URL = "http://127.0.0.1:8793"
DEFAULT_STAGING_DIR = Path("/opt/vcloud-skill-artifacts/apk_lab/uploads")
DEFAULT_FRIDA_SERVER = Path("/root/frida-server-17.7.3")
DEFAULT_FRIDA_REMOTE = "/data/local/tmp/frida-server"
DEFAULT_PROXY_PORT = 18891

_PROXY_PORT_LOCK = threading.Lock()
_PROXY_PORTS_IN_USE: set[int] = set()


def _allocate_proxy_port(base: int) -> int:
    with _PROXY_PORT_LOCK:
        for offset in range(100):
            port = base + offset
            if port not in _PROXY_PORTS_IN_USE:
                _PROXY_PORTS_IN_USE.add(port)
                return port
    raise RuntimeError("No free proxy port available")


def _release_proxy_port(port: int) -> None:
    with _PROXY_PORT_LOCK:
        _PROXY_PORTS_IN_USE.discard(port)


def _load_token() -> str:
    tok = os.environ.get("APK_LAB_API_TOKEN", "").strip()
    if tok:
        return tok
    env_path = Path("/etc/aether-apk-lab/apk-lab.env")
    if env_path.is_file():
        for line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.strip().startswith("APK_LAB_API_TOKEN="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


@dataclass
class AetherCaptureConfig:
    base_url: str = DEFAULT_MCP_URL
    token: str = ""
    device_serial: str = ""
    staging_dir: Path = DEFAULT_STAGING_DIR
    frida_server_bin: Path = DEFAULT_FRIDA_SERVER
    frida_remote_path: str = DEFAULT_FRIDA_REMOTE
    frida_scripts_dir: Path = Path(__file__).resolve().parent.parent / "frida_scripts"
    enable_frida: bool = True
    enable_proxy: bool = True
    enable_screen_record: bool = True
    proxy_port: int = DEFAULT_PROXY_PORT
    request_timeout: float = 60.0
    settle_seconds: float = 3.0
    frida_capture_seconds: float = 4.0
    screen_record_seconds: int = 5


@dataclass
class AetherCaptureResult:
    ok: bool = False
    device_serial: str = ""
    package_name: str = ""
    foreground: str = ""
    attributed: bool = False
    artifacts: dict[str, str] = field(default_factory=dict)
    steps: list[dict[str, Any]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    ui_xml: str = ""
    screenshot_path: str = ""
    logcat: str = ""
    static_analysis: dict[str, Any] = field(default_factory=dict)
    package_info: dict[str, Any] = field(default_factory=dict)
    frida_messages: list[dict[str, Any]] = field(default_factory=list)
    proxy_flows: list[dict[str, Any]] = field(default_factory=list)
    screen_record_path: str = ""
    duration_ms: int = 0
    output_dir: str = ""

    def to_dict(self) -> dict[str, Any]:
        relpaths: dict[str, str] = {}
        if self.output_dir:
            base = Path(self.output_dir)
            for name, path in self.artifacts.items():
                with contextlib.suppress(Exception):
                    relpaths[name] = str(Path(path).relative_to(base))
        return {
            "ok": self.ok,
            "device_serial": self.device_serial,
            "package_name": self.package_name,
            "foreground": self.foreground,
            "attributed": self.attributed,
            "artifacts": dict(self.artifacts),
            "artifact_relpaths": relpaths,
            "steps": list(self.steps),
            "warnings": list(self.warnings),
            "ui_xml_chars": len(self.ui_xml),
            "screenshot_path": self.screenshot_path,
            "logcat_chars": len(self.logcat),
            "static_analysis": self.static_analysis,
            "package_info": self.package_info,
            "frida_message_count": len(self.frida_messages),
            "proxy_flow_count": len(self.proxy_flows),
            "screen_record_path": self.screen_record_path,
            "duration_ms": self.duration_ms,
        }


class AetherMcpClient:
    """Thin async client for the live Aether APK Lab MCP HTTP daemon."""

    def __init__(self, base_url: str, token: str, timeout: float = 60.0):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout

    async def call(
        self,
        server: str,
        tool: str,
        args: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}/mcp/{server}/call"
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
        }
        payload = {"tool": tool, "args": args or {}}
        async with httpx.AsyncClient(timeout=timeout or self.timeout) as client:
            resp = await client.post(url, headers=headers, json=payload)
        try:
            body = resp.json()
        except Exception:
            body = {"ok": False, "error": f"HTTP {resp.status_code}: {resp.text[:300]}"}
        if resp.status_code >= 400 or not body.get("ok"):
            detail = body.get("error") or f"{server}/{tool} failed (HTTP {resp.status_code})"
            raise RuntimeError(detail)
        return body.get("structured") or body


class AetherCapture:
    """Runs the full live Aether capture flow for one uploaded APK."""

    def __init__(self, config: AetherCaptureConfig | None = None):
        self.config = config or AetherCaptureConfig()
        if not self.config.token:
            self.config.token = _load_token()
        self.client = AetherMcpClient(
            self.config.base_url, self.config.token, self.config.request_timeout
        )

    async def run(
        self,
        apk_path: str,
        package_name: str,
        output_dir: str | Path,
        *,
        launcher_activity: str | None = None,
        device_serial: str | None = None,
        split_apk_paths: list[str] | None = None,
    ) -> AetherCaptureResult:
        out_dir = Path(output_dir) / "aether_capture"
        out_dir.mkdir(parents=True, exist_ok=True)
        result = AetherCaptureResult(package_name=package_name, output_dir=str(output_dir))
        started = time.monotonic()

        if not self.config.token:
            result.warnings.append("APK Lab MCP token unavailable; Aether capture skipped")
            result.duration_ms = int((time.monotonic() - started) * 1000)
            self._save_summary(out_dir, result)
            return result

        serial = (
            device_serial
            or self.config.device_serial
            or os.environ.get("AETHER_DEVICE_SERIAL", "").strip()
            or os.environ.get("GATEWAY_RUNTIME_DEVICE", "").strip()
        )
        if not serial:
            try:
                devices = await self.client.call("android-mcp", "device_list", {})
                for dev in devices.get("devices") or []:
                    if dev.get("state") == "device" and dev.get("serial"):
                        serial = str(dev["serial"])
                        break
            except Exception as exc:
                result.warnings.append(f"device_list failed: {exc}")
        if not serial:
            result.warnings.append("No live Android device available for Aether capture")
            result.duration_ms = int((time.monotonic() - started) * 1000)
            self._save_summary(out_dir, result)
            return result
        result.device_serial = serial

        async def step(name: str, fn):
            t0 = time.monotonic()
            try:
                value = await fn()
                result.steps.append(
                    {"stage": name, "ok": True, "ms": int((time.monotonic() - t0) * 1000)}
                )
                return value
            except Exception as exc:
                result.steps.append(
                    {
                        "stage": name,
                        "ok": False,
                        "ms": int((time.monotonic() - t0) * 1000),
                        "error": str(exc)[:300],
                    }
                )
                result.warnings.append(f"{name}: {str(exc)[:240]}")
                return None

        session_started = False
        screen_record_started = False
        try:
            started_session = await step(
                "start_session",
                lambda: self.client.call("android-mcp", "start_session", {"serial": serial}),
            )
            session_started = started_session is not None

            device_info = await step(
                "device_info",
                lambda: self.client.call("android-mcp", "device_info", {"serial": serial}),
            )
            if device_info:
                self._write_json(out_dir / "device_info.json", device_info)
                result.artifacts["device_info"] = str(out_dir / "device_info.json")

            staged = await self._stage_apks(
                [apk_path, *(split_apk_paths or [])], out_dir, result
            )
            if staged is None:
                return result

            installed = await step(
                "app_install",
                lambda: self._install_apks(serial, staged),
            )
            if installed is None:
                return result

            await step(
                "app_start",
                lambda: self._start_app(serial, package_name, launcher_activity),
            )
            if self.config.enable_screen_record:
                record_started = await step(
                    "screen_record_start",
                    lambda: self.client.call(
                        "android-mcp",
                        "screen_record_start",
                        {"serial": serial, "seconds": self.config.screen_record_seconds},
                    ),
                )
                screen_record_started = record_started is not None
            await asyncio.sleep(self.config.settle_seconds)

            current = await step(
                "app_current",
                lambda: self.client.call("android-mcp", "app_current", {"serial": serial}),
            )
            if current:
                result.foreground = str(current.get("foreground") or "")
                self._write_json(out_dir / "foreground.json", current)
                result.artifacts["foreground"] = str(out_dir / "foreground.json")
            if result.foreground:
                result.attributed = package_name.lower() in result.foreground.lower()
            if not result.attributed:
                result.warnings.append(
                    "Capture attribution warning: foreground "
                    f"'{result.foreground or 'unknown'}' does not match package '{package_name}'"
                )

            package_info = await step(
                "package_info",
                lambda: self.client.call(
                    "apkmcp-adb",
                    "get_package_info",
                    {"serial": serial, "package": package_name},
                ),
            )
            if package_info:
                result.package_info = package_info
                self._write_json(out_dir / "package_info.json", package_info)
                result.artifacts["package_info"] = str(out_dir / "package_info.json")

            ui = await step(
                "ui_dump",
                lambda: self.client.call(
                    "android-mcp", "ui_dump", {"serial": serial}, timeout=90.0
                ),
            )
            if ui and ui.get("xml"):
                result.ui_xml = str(ui["xml"])
                (out_dir / "ui_dump.xml").write_text(result.ui_xml, encoding="utf-8")
                result.artifacts["ui_dump"] = str(out_dir / "ui_dump.xml")
            else:
                fallback = await self._ui_dump_fallback(serial)
                if fallback:
                    result.ui_xml = fallback
                    (out_dir / "ui_dump_compressed.xml").write_text(
                        fallback, encoding="utf-8"
                    )
                    result.artifacts["ui_dump"] = str(out_dir / "ui_dump_compressed.xml")

            shot = await step(
                "screenshot",
                lambda: self.client.call("android-mcp", "screenshot", {"serial": serial}),
            )
            if shot and shot.get("path"):
                src = Path(str(shot["path"]))
                if src.is_file():
                    dest = out_dir / "screenshot.png"
                    shutil.copy2(src, dest)
                    result.screenshot_path = str(dest)
                    result.artifacts["screenshot"] = str(dest)
                self._write_json(out_dir / "screenshot.json", shot)

            logcat = await step(
                "get_logcat",
                lambda: self.client.call(
                    "apkmcp-adb",
                    "get_logcat",
                    {"serial": serial, "lines": 500},
                ),
            )
            if logcat and logcat.get("logcat"):
                result.logcat = str(logcat["logcat"])
                (out_dir / "logcat.txt").write_text(result.logcat, encoding="utf-8")
                result.artifacts["logcat"] = str(out_dir / "logcat.txt")

            static = await step(
                "static_analysis",
                lambda: self.client.call(
                    "apkmcp-static-analyzer",
                    "full_analysis",
                    {"apk_path": str(staged[0])},
                ),
            )
            if static:
                result.static_analysis = static
                self._write_json(out_dir / "static_analysis.json", static)
                result.artifacts["static_analysis"] = str(out_dir / "static_analysis.json")

            if self.config.enable_screen_record:
                await self._finish_screen_record(serial, out_dir, result, step)
                screen_record_started = False

            if self.config.enable_frida:
                await self._capture_frida(serial, package_name, out_dir, result, step)

            if self.config.enable_proxy:
                await self._capture_proxy(
                    serial, package_name, launcher_activity, out_dir, result, step
                )

            await step(
                "stop_session",
                lambda: self.client.call("android-mcp", "stop_session", {}),
            )
            session_started = False

            result.ok = bool(result.ui_xml or result.screenshot_path or result.logcat)
            return result
        finally:
            if screen_record_started:
                with contextlib.suppress(Exception):
                    await self.client.call(
                        "android-mcp", "screen_record_stop", {"serial": serial}
                    )
            if session_started:
                with contextlib.suppress(Exception):
                    await self.client.call("android-mcp", "stop_session", {})
            result.duration_ms = int((time.monotonic() - started) * 1000)
            self._save_summary(out_dir, result)

    async def _stage_apks(
        self, apk_paths: list[str], out_dir: Path, result: AetherCaptureResult
    ) -> list[Path] | None:
        staged: list[Path] = []
        try:
            self.config.staging_dir.mkdir(parents=True, exist_ok=True)
            for index, apk_path in enumerate(apk_paths):
                src = Path(apk_path)
                if not src.is_file():
                    result.warnings.append(f"APK not found for Aether capture: {apk_path}")
                    return None
                suffix = src.suffix or ".apk"
                dest = self.config.staging_dir / f"gateway_{uuid.uuid4().hex[:12]}_{index}{suffix}"
                shutil.copy2(src, dest)
                staged.append(dest)
            if staged:
                result.artifacts["staged_apk"] = str(staged[0])
                if len(staged) > 1:
                    result.artifacts["staged_apks"] = json.dumps([str(p) for p in staged])
            return staged
        except Exception as exc:
            result.warnings.append(f"APK staging failed: {exc}")
            return None

    async def _install_apks(self, serial: str, staged: list[Path]) -> dict[str, Any]:
        if len(staged) == 1:
            return await self.client.call(
                "android-mcp",
                "app_install",
                {"apk_path": str(staged[0]), "serial": serial},
            )
        proc = await asyncio.to_thread(
            subprocess.run,
            [
                resolve_adb_path(),
                "-s",
                serial,
                "install-multiple",
                "-r",
                *[str(path) for path in staged],
            ],
            capture_output=True,
            text=True,
            timeout=180,
            check=False,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()[:300]
            raise RuntimeError(f"adb install-multiple failed: {detail}")
        return {"ok": True, "output": proc.stdout.strip()[:300], "apk_count": len(staged)}

    async def _start_app(
        self, serial: str, package_name: str, launcher_activity: str | None
    ) -> dict[str, Any]:
        if launcher_activity:
            component = (
                launcher_activity
                if "/" in launcher_activity
                else f"{package_name}/{launcher_activity}"
            )
            try:
                return await self.client.call(
                    "apkmcp-adb",
                    "start_activity",
                    {"serial": serial, "component": component},
                )
            except Exception:
                pass
        return await self.client.call(
            "android-mcp",
            "app_start",
            {"serial": serial, "package": package_name, "force_stop": True},
        )

    async def _ui_dump_fallback(self, serial: str) -> str:
        try:
            out = await self.client.call(
                "android-mcp",
                "shell_exec",
                {
                    "serial": serial,
                    "command": (
                        "uiautomator dump --compressed /data/local/tmp/ui_comp.xml "
                        ">/dev/null 2>&1; cat /data/local/tmp/ui_comp.xml"
                    ),
                },
                timeout=60.0,
            )
            return str(out.get("stdout") or "")
        except Exception:
            return ""

    async def _frida_ps_ok(self, serial: str) -> bool:
        try:
            proc = await asyncio.to_thread(
                subprocess.run,
                ["frida-ps", "-D", serial],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            return proc.returncode == 0 and bool(proc.stdout.strip())
        except Exception:
            return False

    async def _restart_frida_server(self, serial: str) -> None:
        await self.client.call(
            "android-mcp",
            "shell_exec",
            {
                "serial": serial,
                "command": (
                    "su -c 'kill -9 $(pidof frida-server) $(pidof re.frida.helper) "
                    "2>/dev/null; sleep 1; nohup "
                    f"{self.config.frida_remote_path} -D "
                    ">/data/local/tmp/frida.log 2>&1 &'"
                ),
            },
        )

    async def _ensure_frida_server(self, serial: str, result: AetherCaptureResult) -> bool:
        running = False
        try:
            ps = await self.client.call(
                "android-mcp",
                "shell_exec",
                {"serial": serial, "command": "ps -A | grep frida-server"},
            )
            running = "frida-server" in str(ps.get("stdout") or "")
        except Exception:
            running = False
        if running and await self._frida_ps_ok(serial):
            return True
        binary = self.config.frida_server_bin
        if not binary.is_file():
            result.warnings.append(f"Frida server binary not found: {binary}")
            return False
        try:
            if not running:
                await asyncio.to_thread(
                    subprocess.run,
                    [
                        resolve_adb_path(),
                        "-s",
                        serial,
                        "push",
                        str(binary),
                        self.config.frida_remote_path,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
            await self._restart_frida_server(serial)
            await asyncio.sleep(2.0)
            if await self._frida_ps_ok(serial):
                return True
            await asyncio.sleep(2.0)
            if await self._frida_ps_ok(serial):
                return True
            result.warnings.append("Frida server started but frida-ps is not responding")
            return False
        except Exception as exc:
            result.warnings.append(f"Frida server start failed: {exc}")
            return False

    async def _finish_screen_record(
        self,
        serial: str,
        out_dir: Path,
        result: AetherCaptureResult,
        step,
    ) -> None:
        await step(
            "screen_record_stop",
            lambda: self.client.call(
                "android-mcp", "screen_record_stop", {"serial": serial}
            ),
        )
        await asyncio.sleep(1.0)
        dest = out_dir / "screen_record.mp4"
        try:
            proc = await asyncio.to_thread(
                subprocess.run,
                [
                    resolve_adb_path(),
                    "-s",
                    serial,
                    "pull",
                    "/sdcard/apklab_rec.mp4",
                    str(dest),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        except Exception as exc:
            result.warnings.append(f"Screen recording pull failed: {str(exc)[:160]}")
            return
        if proc.returncode == 0 and dest.is_file() and dest.stat().st_size > 0:
            result.screen_record_path = str(dest)
            result.artifacts["screen_record"] = str(dest)
        else:
            result.warnings.append("Screen recording pull failed")

    async def _capture_frida(
        self,
        serial: str,
        package_name: str,
        out_dir: Path,
        result: AetherCaptureResult,
        step,
    ) -> None:
        if not await self._ensure_frida_server(serial, result):
            return
        check = await step(
            "frida_check",
            lambda: self.client.call("apkmcp-frida", "check_frida", {}),
        )
        if not check or not check.get("frida_available"):
            result.warnings.append("Frida is not available on the live device")
            return
        await step(
            "frida_force_stop",
            lambda: self.client.call(
                "apkmcp-adb",
                "force_stop_package",
                {"serial": serial, "package": package_name},
            ),
        )
        spawn = await step(
            "frida_spawn",
            lambda: self.client.call(
                "apkmcp-frida",
                "spawn",
                {"target": package_name, "device_id": serial},
            ),
        )
        if not spawn or not spawn.get("session_id"):
            return
        session_id = str(spawn["session_id"])
        await step(
            "frida_resume",
            lambda: self.client.call(
                "apkmcp-frida", "resume", {"session_id": session_id}
            ),
        )
        scripts_dir = self.config.frida_scripts_dir
        if scripts_dir.is_dir():
            for script_file in sorted(scripts_dir.glob("*.js")):
                try:
                    source = script_file.read_text(encoding="utf-8")
                    await self.client.call(
                        "apkmcp-frida",
                        "create-script",
                        {"session_id": session_id, "source": source, "name": script_file.name},
                    )
                except Exception as exc:
                    result.warnings.append(f"Frida script {script_file.name}: {str(exc)[:160]}")
        await asyncio.sleep(self.config.frida_capture_seconds)
        messages = await step(
            "frida_recv",
            lambda: self.client.call(
                "apkmcp-frida", "recv-messages", {"session_id": session_id}
            ),
        )
        if messages and messages.get("messages"):
            result.frida_messages = list(messages["messages"])
            self._write_json(out_dir / "frida_messages.json", result.frida_messages)
            result.artifacts["frida_messages"] = str(out_dir / "frida_messages.json")
        await step(
            "frida_detach",
            lambda: self.client.call(
                "apkmcp-frida", "detach", {"session_id": session_id}
            ),
        )

    async def _capture_proxy(
        self,
        serial: str,
        package_name: str,
        launcher_activity: str | None,
        out_dir: Path,
        result: AetherCaptureResult,
        step,
    ) -> None:
        port = _allocate_proxy_port(self.config.proxy_port)
        proxy_name = f"gateway-{uuid.uuid4().hex[:8]}"
        proxy_started = False
        reverse_added = False
        proxy_set = False
        try:
            start_result = await step(
                "proxy_start",
                lambda: self.client.call(
                    "yorishiro-proxy",
                    "proxy_start",
                    {"name": proxy_name, "port": port},
                ),
            )
            proxy_started = bool(start_result)
            if not proxy_started:
                return
            reverse_proc = await asyncio.to_thread(
                subprocess.run,
                [
                    resolve_adb_path(),
                    "-s",
                    serial,
                    "reverse",
                    f"tcp:{port}",
                    f"tcp:{port}",
                ],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            reverse_added = reverse_proc.returncode == 0
            if not reverse_added:
                detail = (reverse_proc.stderr or reverse_proc.stdout or "").strip()[:160]
                result.warnings.append(f"Proxy reverse tunnel failed: {detail}")
                return
            await self.client.call(
                "android-mcp",
                "shell_exec",
                {
                    "serial": serial,
                    "command": f"settings put global http_proxy 127.0.0.1:{port}",
                },
            )
            proxy_set = True
            await self.client.call(
                "apkmcp-adb",
                "force_stop_package",
                {"serial": serial, "package": package_name},
            )
            await asyncio.sleep(0.5)
            await self._start_app(serial, package_name, launcher_activity)
            await asyncio.sleep(self.config.settle_seconds)
            flows = await step(
                "proxy_query",
                lambda: self.client.call(
                    "yorishiro-proxy",
                    "query",
                    {"kind": "flows", "limit": 100},
                ),
            )
            if flows and flows.get("flows"):
                result.proxy_flows = list(flows["flows"])
                self._write_json(out_dir / "proxy_flows.json", result.proxy_flows)
                result.artifacts["proxy_flows"] = str(out_dir / "proxy_flows.json")
        except Exception as exc:
            result.warnings.append(f"Proxy capture: {str(exc)[:200]}")
        finally:
            if proxy_set:
                with contextlib.suppress(Exception):
                    await self.client.call(
                        "android-mcp",
                        "shell_exec",
                        {"serial": serial, "command": "settings put global http_proxy :0"},
                    )
            if reverse_added:
                with contextlib.suppress(Exception):
                    await asyncio.to_thread(
                        subprocess.run,
                        [
                            resolve_adb_path(),
                            "-s",
                            serial,
                            "reverse",
                            "--remove",
                            f"tcp:{port}",
                        ],
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=False,
                    )
            if proxy_started:
                with contextlib.suppress(Exception):
                    await self.client.call(
                        "yorishiro-proxy", "proxy_stop", {"name": proxy_name}
                    )
            _release_proxy_port(port)

    def _save_summary(self, out_dir: Path, result: AetherCaptureResult) -> None:
        self._write_json(out_dir / "aether_capture.json", result.to_dict())

    @staticmethod
    def _write_json(path: Path, payload: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")

"""Device abstraction shared by the dynamic UI prober and runtime controller."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Protocol, runtime_checkable


class DeviceError(Exception):
    """Raised when a device operation fails."""


@runtime_checkable
class UIDevice(Protocol):
    """Minimal device surface needed to probe and drive an AI-chat app."""

    serial: str

    def dump_hierarchy(self) -> str: ...
    def screenshot(self, path: str) -> str: ...
    def tap(self, x: int, y: int) -> None: ...
    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 300) -> None: ...
    def input_text(self, text: str) -> None: ...
    def set_clipboard(self, text: str) -> None: ...
    def get_clipboard(self) -> str: ...
    def press(self, key: str) -> None: ...
    def start_app(self, package: str, activity: str | None = None) -> None: ...
    def current_activity(self) -> str | None: ...
    def screen_size(self) -> tuple[int, int]: ...
    def install_apks(self, paths: list[str]) -> None: ...
    def push_file(self, local_path: str, remote_path: str) -> None: ...


def _adb_binary_names() -> tuple[str, ...]:
    return ("adb.exe", "adb") if os.name == "nt" else ("adb", "adb.exe")


def resolve_adb_path() -> str:
    """Resolve the adb binary from explicit env vars, the Android SDK, or PATH."""
    for env_name in ("GATEWAY_ADB_PATH", "ADB_PATH"):
        configured = os.environ.get(env_name, "").strip()
        if configured:
            candidate = Path(configured).expanduser()
            if candidate.is_file():
                return str(candidate)
            resolved = shutil.which(configured)
            if resolved:
                return resolved

    sdk_roots: list[Path] = []
    for env_name in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        root = os.environ.get(env_name, "").strip()
        if root:
            sdk_roots.append(Path(root).expanduser())
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            sdk_roots.append(Path(local_app_data) / "Android" / "Sdk")
        user_profile = os.environ.get("USERPROFILE", "").strip()
        if user_profile:
            sdk_roots.append(Path(user_profile) / "AppData" / "Local" / "Android" / "Sdk")
        sdk_roots.append(Path("C:/Android/Sdk"))
    else:
        sdk_roots.extend(
            [
                Path.home() / "Android" / "Sdk",
                Path("/usr/lib/android-sdk"),
                Path("/opt/android-sdk"),
            ]
        )

    for root in sdk_roots:
        for binary_name in _adb_binary_names():
            candidate = root / "platform-tools" / binary_name
            if candidate.is_file():
                return str(candidate)

    for binary_name in _adb_binary_names():
        resolved = shutil.which(binary_name)
        if resolved:
            return resolved

    return "adb"


def list_adb_devices(adb_path: str | None = None) -> list[str]:
    """Return serials of attached devices in the ``device`` state."""
    adb = adb_path or resolve_adb_path()
    try:
        result = subprocess.run(
            [adb, "devices"], capture_output=True, text=True, timeout=10, check=False
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return []
    if result.returncode != 0:
        return []
    serials: list[str] = []
    for line in result.stdout.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device":
            serials.append(parts[0])
    return serials


def default_serial() -> str | None:
    """Return the configured or first attached device serial."""
    configured = os.environ.get("GATEWAY_RUNTIME_DEVICE", "").strip()
    if configured:
        return configured
    devices = list_adb_devices()
    return devices[0] if devices else None


def create_device(serial: str | None = None, *, prefer_uiautomator2: bool = True) -> UIDevice:
    """Create the best available device implementation for *serial*."""
    resolved = serial or default_serial()
    if not resolved:
        raise DeviceError(
            "No Android device available. Attach a device/emulator or set GATEWAY_RUNTIME_DEVICE."
        )
    if prefer_uiautomator2:
        try:
            import uiautomator2  # noqa: F401
        except ImportError:
            pass
        else:
            return Uiautomator2Device(resolved)
    return AdbDevice(resolved)


class AdbDevice:
    """UIDevice backed by raw adb commands."""

    def __init__(self, serial: str, adb_path: str | None = None):
        self.serial = serial
        self.adb_path = adb_path or resolve_adb_path()
        self._screen_size: tuple[int, int] | None = None

    def _run(self, args: list[str], timeout: int = 30, *, binary: bool = False) -> bytes | str:
        cmd = [self.adb_path, "-s", self.serial, *args]
        try:
            result = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
        except FileNotFoundError:
            raise DeviceError(
                f"adb not found: {self.adb_path}. "
                "Set GATEWAY_ADB_PATH or install Android platform-tools."
            ) from None
        except subprocess.TimeoutExpired as exc:
            raise DeviceError(f"adb command timed out: {' '.join(args)}") from exc
        if result.returncode != 0:
            stderr = result.stderr.decode("utf-8", errors="replace").strip()
            raise DeviceError(f"adb {' '.join(args)} failed: {stderr}")
        if binary:
            return result.stdout
        return result.stdout.decode("utf-8", errors="replace")

    def dump_hierarchy(self) -> str:
        path = "/sdcard/window_dump.xml"
        try:
            self._run(["shell", "uiautomator", "dump", path], timeout=60)
        except DeviceError:
            path = "/sdcard/window_dump_comp.xml"
            self._run(["shell", "uiautomator", "dump", "--compressed", path], timeout=60)
        return str(self._run(["exec-out", "cat", path], timeout=30))

    def screenshot(self, path: str) -> str:
        data = self._run(["exec-out", "screencap", "-p"], timeout=30, binary=True)
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(bytes(data))
        return str(target)

    def tap(self, x: int, y: int) -> None:
        self._run(["shell", "input", "tap", str(int(x)), str(int(y))])

    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 300) -> None:
        self._run(
            [
                "shell", "input", "swipe",
                str(int(x1)), str(int(y1)), str(int(x2)), str(int(y2)), str(int(duration_ms)),
            ]
        )

    def input_text(self, text: str) -> None:
        escaped = _escape_input_text(text)
        self._run(["shell", "input", "text", escaped])

    def set_clipboard(self, text: str) -> None:
        self._run(["shell", "cmd", "clipboard", "set-text", text])

    def get_clipboard(self) -> str:
        try:
            value = str(self._run(["shell", "cmd", "clipboard", "get-text"])).strip()
        except DeviceError:
            return ""
        if value.strip() == "No shell command implementation found.":
            return ""
        return value

    def press(self, key: str) -> None:
        self._run(["shell", "input", "keyevent", key])

    def start_app(self, package: str, activity: str | None = None) -> None:
        if activity:
            component = activity if "/" in activity else f"{package}/{activity}"
            self._run(["shell", "am", "start", "-W", "-n", component], timeout=30)
        else:
            self._run(
                [
                    "shell", "monkey", "-p", package, "-c",
                    "android.intent.category.LAUNCHER", "1",
                ],
                timeout=30,
            )

    def current_activity(self) -> str | None:
        try:
            output = str(self._run(["shell", "dumpsys", "activity", "activities"], timeout=20))
        except DeviceError:
            return None
        match = re.search(
            r"(?:mResumedActivity|topResumedActivity)[^\n]*?\s([\w.]+/[\w.$]+)", output
        )
        return match.group(1) if match else None

    def screen_size(self) -> tuple[int, int]:
        if self._screen_size is not None:
            return self._screen_size
        try:
            output = str(self._run(["shell", "wm", "size"], timeout=10))
        except DeviceError:
            return (1080, 2400)
        override = re.search(r"Override size:\s*(\d+)x(\d+)", output)
        physical = re.search(r"Physical size:\s*(\d+)x(\d+)", output)
        match = override or physical
        if match:
            self._screen_size = (int(match.group(1)), int(match.group(2)))
        else:
            self._screen_size = (1080, 2400)
        return self._screen_size

    def install_apks(self, paths: list[str]) -> None:
        if not paths:
            return
        if len(paths) == 1:
            self._run(["install", "-r", "-g", paths[0]], timeout=120)
        else:
            self._run(["install-multiple", "-r", "-g", *paths], timeout=180)

    def push_file(self, local_path: str, remote_path: str) -> None:
        self._run(["push", local_path, remote_path], timeout=60)


class Uiautomator2Device:
    """UIDevice backed by the optional ``uiautomator2`` package."""

    def __init__(self, serial: str):
        try:
            import uiautomator2 as u2

            self._d = u2.connect(serial)
        except Exception as exc:
            raise DeviceError(f"uiautomator2 connection failed: {exc}") from exc
        self.serial = serial

    def _call(self, fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except DeviceError:
            raise
        except Exception as exc:
            raise DeviceError(f"uiautomator2 operation failed: {exc}") from exc

    def dump_hierarchy(self) -> str:
        return str(self._call(self._d.dump_hierarchy))

    def screenshot(self, path: str) -> str:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        self._call(self._d.screenshot, str(target))
        return str(target)

    def tap(self, x: int, y: int) -> None:
        self._call(self._d.click, int(x), int(y))

    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 300) -> None:
        self._call(self._d.swipe, int(x1), int(y1), int(x2), int(y2), duration_ms / 1000.0)

    def input_text(self, text: str) -> None:
        self._call(self._d.send_keys, text)

    def set_clipboard(self, text: str) -> None:
        self._call(self._d.set_clipboard, text)

    def get_clipboard(self) -> str:
        return str(self._call(lambda: self._d.clipboard) or "")

    def press(self, key: str) -> None:
        self._call(self._d.press, key)

    def start_app(self, package: str, activity: str | None = None) -> None:
        self._call(self._d.app_start, package, activity)

    def current_activity(self) -> str | None:
        try:
            current = self._d.app_current()
        except Exception:
            return None
        if isinstance(current, dict):
            return current.get("activity")
        return None

    def screen_size(self) -> tuple[int, int]:
        width, height = self._call(self._d.window_size)
        return (int(width), int(height))

    def install_apks(self, paths: list[str]) -> None:
        for path in paths:
            self._call(self._d.app_install, path)

    def push_file(self, local_path: str, remote_path: str) -> None:
        self._call(self._d.push, local_path, remote_path)


class FakeDevice:
    """Scripted in-memory device used by tests."""

    def __init__(
        self,
        serial: str = "fake-device",
        snapshots: list[str] | None = None,
        *,
        clipboard: str = "",
        screen: tuple[int, int] = (1080, 2400),
        activity: str | None = "com.example.chat/.MainActivity",
    ):
        self.serial = serial
        self.snapshots = list(snapshots or [])
        self.clipboard = clipboard
        self.screen = screen
        self.activity = activity
        self.taps: list[tuple[int, int]] = []
        self.swipes: list[tuple[int, int, int, int, int]] = []
        self.texts: list[str] = []
        self.presses: list[str] = []
        self.started_apps: list[tuple[str, str | None]] = []
        self.installed: list[list[str]] = []
        self.pushed: list[tuple[str, str]] = []
        self.screenshots: list[str] = []
        self.on_tap = None
        self.on_text = None

    def dump_hierarchy(self) -> str:
        if not self.snapshots:
            return "<hierarchy rotation='0'></hierarchy>"
        if len(self.snapshots) > 1:
            return self.snapshots.pop(0)
        return self.snapshots[0]

    def screenshot(self, path: str) -> str:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"PNG")
        self.screenshots.append(str(target))
        return str(target)

    def tap(self, x: int, y: int) -> None:
        self.taps.append((int(x), int(y)))
        if callable(self.on_tap):
            self.on_tap(int(x), int(y))

    def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 300) -> None:
        self.swipes.append((int(x1), int(y1), int(x2), int(y2), int(duration_ms)))

    def input_text(self, text: str) -> None:
        self.texts.append(text)
        if callable(self.on_text):
            self.on_text(text)

    def set_clipboard(self, text: str) -> None:
        self.clipboard = text

    def get_clipboard(self) -> str:
        return self.clipboard

    def press(self, key: str) -> None:
        self.presses.append(key)

    def start_app(self, package: str, activity: str | None = None) -> None:
        self.started_apps.append((package, activity))

    def current_activity(self) -> str | None:
        return self.activity

    def screen_size(self) -> tuple[int, int]:
        return self.screen

    def install_apks(self, paths: list[str]) -> None:
        self.installed.append(list(paths))

    def push_file(self, local_path: str, remote_path: str) -> None:
        self.pushed.append((local_path, remote_path))


def _escape_input_text(text: str) -> str:
    """Escape text for ``adb shell input text``."""
    escaped = text.replace(" ", "%s")
    for char in "\\()<>|;&*~\"'`$":
        escaped = escaped.replace(char, "\\" + char)
    return escaped

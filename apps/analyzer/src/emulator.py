"""Emulator lifecycle management.

Manages Android Virtual Device (AVD) start, boot, install, snapshot, and stop operations
using adb and emulator command-line tools.
"""

from __future__ import annotations

import contextlib
import os
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path


class EmulatorError(Exception):
    """Raised when emulator operations fail."""


@dataclass
class EmulatorConfig:
    """Configuration for the Android emulator."""

    avd_name: str = "shadow_apk_avd"
    api_level: int = 30
    abi: str = "x86_64"
    system_image: str = "system-images;android-30;google_apis;x86_64"
    ram_mb: int = 2048
    heap_mb: int = 512
    disk_mb: int = 4096
    headless: bool = True
    gpu: str = "swiftshader_indirect"
    android_home: str = field(default_factory=lambda: os.environ.get("ANDROID_HOME", ""))
    boot_timeout: int = 120
    port: int = 5554


class EmulatorManager:
    """Manages Android emulator lifecycle.

    Provides methods to start, stop, install APKs, and manage snapshots.
    All operations use subprocess calls to adb and emulator binaries.
    """

    def __init__(self, config: EmulatorConfig | None = None):
        self.config = config or EmulatorConfig()
        self._process: subprocess.Popen | None = None
        self._serial = f"emulator-{self.config.port}"

    @property
    def adb_path(self) -> str:
        """Path to adb binary."""
        from apps.analyzer.src.ui_device import resolve_adb_path

        if self.config.android_home:
            root = Path(self.config.android_home) / "platform-tools"
            for name in ("adb.exe", "adb"):
                candidate = root / name
                if candidate.is_file():
                    return str(candidate)
        return resolve_adb_path()

    @property
    def emulator_path(self) -> str:
        """Path to emulator binary."""
        if self.config.android_home:
            return str(Path(self.config.android_home) / "emulator" / "emulator")
        return "emulator"

    @property
    def avdmanager_path(self) -> str:
        """Path to avdmanager binary."""
        if self.config.android_home:
            return str(
                Path(self.config.android_home) / "cmdline-tools" / "latest" / "bin" / "avdmanager"
            )
        return "avdmanager"

    def create_avd(self) -> None:
        """Create an Android Virtual Device if it doesn't exist."""
        # Check if AVD already exists
        result = self._run_cmd([self.avdmanager_path, "list", "avd", "-c"])
        if self.config.avd_name in result.stdout:
            return

        cmd = [
            self.avdmanager_path, "create", "avd",
            "-n", self.config.avd_name,
            "-k", self.config.system_image,
            "-d", "pixel_4",
            "--force",
        ]
        self._run_cmd(cmd, input_text="no\n")

    def start_avd(self) -> None:
        """Start the Android emulator in the background."""
        cmd = [
            self.emulator_path,
            "-avd", self.config.avd_name,
            "-port", str(self.config.port),
            "-gpu", self.config.gpu,
            "-memory", str(self.config.ram_mb),
        ]

        if self.config.headless:
            cmd.extend(["-no-window", "-no-audio", "-no-boot-anim"])

        # Launch in background
        self._process = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    def wait_for_boot(self, timeout: int | None = None) -> bool:
        """Wait for the emulator to finish booting.

        Returns True if boot completed, False if timeout.
        """
        timeout = timeout or self.config.boot_timeout
        start = time.time()

        while time.time() - start < timeout:
            try:
                result = self._run_cmd(
                    [self.adb_path, "-s", self._serial, "shell", "getprop", "sys.boot_completed"],
                    timeout=5,
                )
                if result.stdout.strip() == "1":
                    return True
            except (subprocess.TimeoutExpired, EmulatorError):
                pass

            time.sleep(2)

        return False

    def install_apk(self, apk_path: str | Path) -> None:
        """Install an APK on the running emulator."""
        self.install_apks([apk_path])

    def install_apks(self, apk_paths: list[str | Path]) -> None:
        """Install a base APK plus split APKs (``install-multiple`` when > 1)."""
        paths = [Path(p) for p in apk_paths]
        if not paths:
            raise EmulatorError("No APK paths provided")
        for apk_path in paths:
            if not apk_path.exists():
                raise EmulatorError(f"APK not found: {apk_path}")

        if len(paths) == 1:
            cmd = [
                self.adb_path, "-s", self._serial, "install", "-r", "-g", str(paths[0]),
            ]
            timeout = 120
        else:
            cmd = [
                self.adb_path, "-s", self._serial, "install-multiple", "-r", "-g",
                *[str(p) for p in paths],
            ]
            timeout = 180
        self._run_cmd(cmd, timeout=timeout)

    def screenshot(self, local_path: str | Path) -> Path:
        """Capture a PNG screenshot from the emulator to *local_path*."""
        target = Path(local_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        cmd = [self.adb_path, "-s", self._serial, "exec-out", "screencap", "-p"]
        try:
            result = subprocess.run(cmd, capture_output=True, timeout=30, check=False)
        except FileNotFoundError:
            raise EmulatorError(f"Binary not found: {cmd[0]}") from None
        except subprocess.TimeoutExpired as exc:
            raise EmulatorError("screencap timed out") from exc
        if result.returncode != 0:
            raise EmulatorError(
                f"screencap failed (exit {result.returncode}): "
                f"{result.stderr.decode('utf-8', errors='replace')}"
            )
        target.write_bytes(result.stdout)
        return target

    def dump_ui(self) -> str:
        """Dump the current UI hierarchy XML from the emulator."""
        self._run_cmd(
            [
                self.adb_path, "-s", self._serial, "shell", "uiautomator", "dump",
                "/sdcard/window_dump.xml",
            ],
            timeout=30,
        )
        cmd = [self.adb_path, "-s", self._serial, "exec-out", "cat", "/sdcard/window_dump.xml"]
        try:
            result = subprocess.run(cmd, capture_output=True, timeout=30, check=False)
        except FileNotFoundError:
            raise EmulatorError(f"Binary not found: {cmd[0]}") from None
        except subprocess.TimeoutExpired as exc:
            raise EmulatorError("uiautomator dump read timed out") from exc
        if result.returncode != 0:
            raise EmulatorError(
                f"uiautomator dump read failed (exit {result.returncode})"
            )
        return result.stdout.decode("utf-8", errors="replace")

    def start_app(self, package_name: str, activity: str = ".MainActivity") -> None:
        """Launch an app on the emulator."""
        component = f"{package_name}/{activity}"
        self._run_cmd(
            [self.adb_path, "-s", self._serial, "shell", "am", "start", "-n", component],
            timeout=15,
        )

    def stop_app(self, package_name: str) -> None:
        """Force-stop an app on the emulator."""
        self._run_cmd(
            [self.adb_path, "-s", self._serial, "shell", "am", "force-stop", package_name],
            timeout=10,
        )

    def take_snapshot(self, name: str = "clean") -> None:
        """Save a snapshot of the current emulator state."""
        self._run_cmd(
            [self.adb_path, "-s", self._serial, "emu", "avd", "snapshot", "save", name],
            timeout=30,
        )

    def restore_snapshot(self, name: str = "clean") -> None:
        """Restore emulator to a saved snapshot."""
        self._run_cmd(
            [self.adb_path, "-s", self._serial, "emu", "avd", "snapshot", "load", name],
            timeout=30,
        )

    def push_file(self, local_path: str | Path, remote_path: str) -> None:
        """Push a file to the emulator."""
        self._run_cmd(
            [self.adb_path, "-s", self._serial, "push", str(local_path), remote_path],
            timeout=30,
        )

    def pull_file(self, remote_path: str, local_path: str | Path) -> None:
        """Pull a file from the emulator."""
        self._run_cmd(
            [self.adb_path, "-s", self._serial, "pull", remote_path, str(local_path)],
            timeout=30,
        )

    def shell(self, command: str) -> str:
        """Execute a shell command on the emulator and return stdout."""
        result = self._run_cmd(
            [self.adb_path, "-s", self._serial, "shell", command],
            timeout=30,
        )
        return result.stdout.strip()

    def stop_avd(self) -> None:
        """Stop the running emulator."""
        with contextlib.suppress(EmulatorError):
            self._run_cmd(
                [self.adb_path, "-s", self._serial, "emu", "kill"],
                timeout=15,
            )

        if self._process:
            self._process.terminate()
            try:
                self._process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self._process.kill()
            self._process = None

    def is_running(self) -> bool:
        """Check if the emulator is running."""
        try:
            result = self._run_cmd(
                [self.adb_path, "devices"],
                timeout=5,
            )
            return self._serial in result.stdout
        except EmulatorError:
            return False

    def _run_cmd(
        self,
        cmd: list[str],
        timeout: int = 60,
        input_text: str | None = None,
    ) -> subprocess.CompletedProcess:
        """Execute a subprocess command with error handling."""
        try:
            result = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout,
                input=input_text,
                check=False,
            )
        except FileNotFoundError:
            raise EmulatorError(f"Binary not found: {cmd[0]}") from None
        except subprocess.TimeoutExpired as exc:
            raise EmulatorError(
                f"Command timed out after {timeout}s: {' '.join(cmd)}"
            ) from exc

        if result.returncode != 0:
            raise EmulatorError(
                f"Command failed (exit {result.returncode}): {' '.join(cmd)}\n{result.stderr}"
            )

        return result

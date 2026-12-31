"""Device pool — resolves devices and serializes access per serial."""

from __future__ import annotations

import asyncio
from collections.abc import Callable

from apps.analyzer.src.ui_device import (
    DeviceError,
    UIDevice,
    create_device,
    default_serial,
    list_adb_devices,
)


class DevicePool:
    """Owns device instances and one asyncio lock per device serial."""

    def __init__(
        self,
        adb_path: str | None = None,
        default_serial: str | None = None,
        device_factory: Callable[[str], UIDevice] | None = None,
    ):
        self.adb_path = adb_path
        self._default_serial = default_serial
        self._factory = device_factory or (lambda serial: create_device(serial))
        self._devices: dict[str, UIDevice] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    def list_devices(self) -> list[str]:
        """List attached device serials."""
        return list_adb_devices(self.adb_path)

    def default_serial(self) -> str | None:
        """Return the configured or first attached device serial."""
        if self._default_serial:
            return self._default_serial
        return default_serial()

    def set_default(self, serial: str | None) -> None:
        """Set the default device serial."""
        self._default_serial = serial

    def register_device(self, device: UIDevice) -> None:
        """Register an existing device instance (used by tests)."""
        self._devices[device.serial] = device

    def get_device(self, serial: str | None = None) -> UIDevice:
        """Return a device for *serial* (or the default device)."""
        resolved = serial or self.default_serial()
        if not resolved:
            raise DeviceError(
                "No Android device available. Attach a device/emulator or set "
                "GATEWAY_RUNTIME_DEVICE."
            )
        device = self._devices.get(resolved)
        if device is None:
            device = self._factory(resolved)
            self._devices[resolved] = device
        return device

    def lock(self, serial: str | None = None) -> asyncio.Lock:
        """Return the exclusive lock for *serial*."""
        resolved = serial or self.default_serial() or "default"
        lock = self._locks.get(resolved)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[resolved] = lock
        return lock

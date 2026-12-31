"""Tests for the device adapters' error handling and parsing."""

import pytest

from apps.analyzer.src.ui_device import AdbDevice, DeviceError, Uiautomator2Device


def test_adb_screen_size_prefers_override(monkeypatch):
    device = AdbDevice("serial", adb_path="adb")
    monkeypatch.setattr(
        device,
        "_run",
        lambda args, timeout=30, binary=False: (
            "Physical size: 1080x2400\nOverride size: 720x1600\n"
        ),
    )
    assert device.screen_size() == (720, 1600)


def test_adb_screen_size_falls_back_to_physical(monkeypatch):
    device = AdbDevice("serial", adb_path="adb")
    monkeypatch.setattr(
        device,
        "_run",
        lambda args, timeout=30, binary=False: "Physical size: 1080x2400\n",
    )
    assert device.screen_size() == (1080, 2400)


def test_adb_set_clipboard_raises_on_failure(monkeypatch):
    device = AdbDevice("serial", adb_path="adb")

    def fail(args, timeout=30, binary=False):
        raise DeviceError("adb failed")

    monkeypatch.setattr(device, "_run", fail)
    with pytest.raises(DeviceError):
        device.set_clipboard("hello")
    assert device.get_clipboard() == ""


def test_uiautomator2_wraps_library_errors():
    device = object.__new__(Uiautomator2Device)
    device.serial = "serial"

    class Broken:
        def dump_hierarchy(self):
            raise RuntimeError("device offline")

    device._d = Broken()
    with pytest.raises(DeviceError):
        device.dump_hierarchy()

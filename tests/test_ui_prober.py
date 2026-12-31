"""Tests for the dynamic UI prober (Probes 1-6) using a scripted FakeDevice."""

import json

import pytest

from apps.analyzer.src.ui_device import FakeDevice
from apps.analyzer.src.ui_prober import ProbeConfig, UIProber
from apps.extractor.src.ui_static import run_ui_static_analysis
from packages.core_schema.models.ui_taxonomy import ElementRole
from tests.ui_helpers import FakeClock, make_chat_device, make_manifest, xml


def _config() -> ProbeConfig:
    return ProbeConfig(
        poll_interval_ms=250,
        idle_timeout_ms=2000,
        ttft_timeout_ms=2000,
        max_generation_timeout_ms=5000,
        stability_window_ms=500,
        stop_verify_wait_ms=500,
        copy_verify_timeout_ms=500,
    )


@pytest.mark.asyncio
async def test_prober_runs_all_probes(tmp_path):
    device = make_chat_device()
    clock = FakeClock()
    prober = UIProber(device, _config(), sleep=clock.sleep, clock=clock.clock)
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)

    findings = await prober.run(manifest, static_candidates, tmp_path)

    assert findings.package_name == "com.example.chat"
    assert "probe_1_idle" in findings.probes_run
    assert "probe_2_composing" in findings.probes_run
    assert "probe_3_streaming" in findings.probes_run
    assert "probe_4_copy_verify" in findings.probes_run
    assert "probe_5_stop_verify" in findings.probes_run
    assert "probe_6_new_chat" in findings.probes_run

    roles = set(findings.role_selectors)
    assert ElementRole.INPUT_PROMPT.value in roles
    assert ElementRole.ACTION_SEND.value in roles
    assert ElementRole.CONTAINER_LATEST_RESPONSE.value in roles
    assert ElementRole.ACTION_STOP_GENERATION.value in roles
    assert ElementRole.ACTION_COPY_RESPONSE.value in roles
    assert ElementRole.ACTION_NEW_CHAT.value in roles

    assert findings.ttft_ms is not None
    assert findings.generation_ms is not None
    assert "copy_verified" in findings.notes
    assert "stop_verified" in findings.notes
    assert "new_chat_verified" in findings.notes
    assert findings.needs_human is False
    assert findings.unresolved_roles == []

    assert (tmp_path / "ui_dynamic_findings.json").is_file()
    assert (tmp_path / "ui_snapshots" / "01_idle.xml").is_file()
    saved = json.loads((tmp_path / "ui_dynamic_findings.json").read_text(encoding="utf-8"))
    assert saved["package_name"] == "com.example.chat"


@pytest.mark.asyncio
async def test_prober_pauses_on_auth_required(tmp_path):
    device = FakeDevice(serial="fake", snapshots=[xml("auth")])
    clock = FakeClock()
    prober = UIProber(device, _config(), sleep=clock.sleep, clock=clock.clock)
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)

    findings = await prober.run(manifest, static_candidates, tmp_path)

    assert findings.needs_human is True
    assert "AUTH_REQUIRED" in findings.observed_states
    assert findings.probes_run == ["probe_1_idle"]


@pytest.mark.asyncio
async def test_prober_dismisses_modal(tmp_path):
    device = FakeDevice(serial="fake", snapshots=[xml("modal")])

    def on_tap(x: int, y: int) -> None:
        if 100 <= x <= 980 and 1000 <= y <= 1120:
            device.snapshots = [xml("idle")]

    device.on_tap = on_tap
    clock = FakeClock()
    prober = UIProber(device, _config(), sleep=clock.sleep, clock=clock.clock)
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)

    findings = await prober.run(manifest, static_candidates, tmp_path)

    assert "MODAL_BLOCKED" in findings.observed_states
    assert device.taps

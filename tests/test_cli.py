"""Tests for the apk2skill CLI."""

import json
from pathlib import Path

from click.testing import CliRunner

from apps.runtime.src.cli import cli
from packages.core_schema.models.skill_spec import SkillSpec
from tests.ui_helpers import FIXTURES

DECOMPILED_FIXTURE = FIXTURES / "decompiled"


def test_compile_from_decompiled_static_only(tmp_path):
    runner = CliRunner()
    out_dir = tmp_path / "skills"
    result = runner.invoke(
        cli,
        [
            "compile",
            str(DECOMPILED_FIXTURE),
            "--from-decompiled",
            "--static-only",
            "--out",
            str(out_dir),
        ],
    )
    assert result.exit_code == 0, result.output
    skill_path = out_dir / "chat-android" / "SKILL.md"
    assert skill_path.is_file()
    spec = SkillSpec.from_markdown(skill_path.read_text(encoding="utf-8"))
    assert spec.frontmatter.package_name == "com.example.chat"
    assert spec.frontmatter.verified_dynamically is False
    assert (out_dir / "_work" / "ui_static_candidates.json").is_file()


def test_compile_json_output(tmp_path):
    runner = CliRunner()
    result = runner.invoke(
        cli,
        [
            "compile",
            str(DECOMPILED_FIXTURE),
            "--from-decompiled",
            "--static-only",
            "--out",
            str(tmp_path / "skills"),
            "--json",
        ],
    )
    assert result.exit_code == 0, result.output
    payload = json.loads(result.stdout)
    assert payload["frontmatter"]["skill_id"] == "chat-android"


def test_compile_json_keeps_status_off_stdout(tmp_path):
    runner = CliRunner()
    result = runner.invoke(
        cli,
        [
            "compile",
            str(DECOMPILED_FIXTURE),
            "--from-decompiled",
            "--static-only",
            "--out",
            str(tmp_path / "skills"),
            "--json",
        ],
    )
    assert result.exit_code == 0, result.output
    assert "Skill written:" in result.stderr
    assert "Skill written:" not in result.stdout
    assert json.loads(result.stdout)["frontmatter"]["skill_id"] == "chat-android"


def test_compile_passes_probe_snapshot_to_vision(tmp_path, monkeypatch):
    from packages.core_schema.models.ui_snapshot import DynamicFindings

    captured: dict = {}

    class FakeProber:
        def __init__(self, device, config=None):
            self.device = device

        async def run(self, manifest, static_candidates, output_dir, apk_path=None):
            snap_dir = Path(output_dir) / "ui_snapshots"
            snap_dir.mkdir(parents=True, exist_ok=True)
            (snap_dir / "01_idle.xml").write_text(
                (DECOMPILED_FIXTURE.parent / "idle.xml").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            (snap_dir / "01_idle.png").write_bytes(b"PNG")
            return DynamicFindings(package_name=manifest.package_name)

    def fake_resolve(snapshot, candidates, config):
        captured["snapshot"] = snapshot
        return {}

    monkeypatch.setattr("apps.runtime.src.cli.create_device", lambda serial=None: object())
    monkeypatch.setattr("apps.runtime.src.cli.UIProber", FakeProber)
    monkeypatch.setattr(
        "apps.gateway.src.skill_compiler.resolve_with_vision", fake_resolve
    )
    monkeypatch.setenv("OPENPROXY_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("OPENPROXY_API_KEY", "test-key")
    monkeypatch.setenv("OPENPROXY_VISION_MODEL", "auto")

    runner = CliRunner()
    result = runner.invoke(
        cli,
        [
            "compile",
            str(DECOMPILED_FIXTURE),
            "--from-decompiled",
            "--out",
            str(tmp_path / "skills"),
            "--vision-model",
            "test-vision",
        ],
    )
    assert result.exit_code == 0, result.output
    snapshot = captured["snapshot"]
    assert snapshot is not None
    assert snapshot.screenshot_path and snapshot.screenshot_path.endswith("01_idle.png")
    assert snapshot.nodes


def test_verify_static_only(tmp_path):
    runner = CliRunner()
    compile_result = runner.invoke(
        cli,
        [
            "compile",
            str(DECOMPILED_FIXTURE),
            "--from-decompiled",
            "--static-only",
            "--out",
            str(tmp_path / "skills"),
        ],
    )
    assert compile_result.exit_code == 0, compile_result.output
    skill_path = tmp_path / "skills" / "chat-android" / "SKILL.md"

    verify_result = runner.invoke(
        cli, ["verify", str(skill_path), "--static-only"]
    )
    assert verify_result.exit_code == 0, verify_result.output
    report = json.loads(verify_result.output)
    assert report["ok"] is True
    assert report["issues"] == []

"""Tests for the apk2skill CLI."""

import json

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
    json_start = result.output.index("{")
    payload = json.loads(result.output[json_start:])
    assert payload["frontmatter"]["skill_id"] == "chat-android"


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

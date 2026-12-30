"""Tests for non-interactive review and Postman/curl export."""

import json
import subprocess
from pathlib import Path

from click.testing import CliRunner

from apps.gateway.src.review_cli import (
    _export_curl,
    _export_postman,
    cli,
)
from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import ActionObject, AuthType, ParamSchema


def _catalog() -> ActionCatalog:
    actions = []
    for i in range(10):
        actions.append(
            ActionObject(
                action_id=f"action-{i:02d}",
                source="static",
                app_id="review-test",
                package_name="com.review.test",
                version_name="1.0.0",
                version_code=1,
                method="POST" if i % 2 else "GET",
                url_template=f"/api/v1/items/{{item_id}}" if i % 2 else f"/api/v1/items/{i}",
                base_url="https://api.example.com",
                params=[
                    ParamSchema(name="item_id", location="path", required=True, type="string"),
                    ParamSchema(name="q", location="query", required=False, type="string"),
                    ParamSchema(name="payload", location="body", required=False, type="object"),
                ],
                auth_requirements=[AuthType.BEARER],
                confidence_score=0.8,
                approved=False,
            )
        )
    return ActionCatalog(
        app_id="review-test",
        package_name="com.review.test",
        version_name="1.0.0",
        version_code=1,
        actions=actions,
    )


def _write_catalog(tmp_path: Path) -> Path:
    path = tmp_path / "catalog.json"
    path.write_text(json.dumps(_catalog().model_dump(mode="json")), encoding="utf-8")
    return path


class TestNonInteractiveReview:
    """Test review --non-interactive --decisions-file."""

    def test_approves_five_and_rejects_five(self, tmp_path):
        catalog_path = _write_catalog(tmp_path)
        decisions = {
            "decisions": [
                {"action_id": f"action-{i:02d}", "decision": "approve" if i < 5 else "reject",
                 "note": "ok" if i < 5 else "not needed"}
                for i in range(10)
            ]
        }
        decisions_path = tmp_path / "decisions.json"
        decisions_path.write_text(json.dumps(decisions), encoding="utf-8")

        runner = CliRunner()
        result = runner.invoke(
            cli,
            [
                "review",
                str(catalog_path),
                "--reviewer",
                "tester",
                "--non-interactive",
                "--decisions-file",
                str(decisions_path),
            ],
        )
        assert result.exit_code == 0, result.output

        saved = json.loads(catalog_path.read_text(encoding="utf-8"))
        approved = [a for a in saved["actions"] if a["approved"]]
        rejected = [a for a in saved["actions"] if not a["approved"]]
        assert len(approved) == 5
        assert len(rejected) == 5
        assert all(a["approved_by"] == "tester" for a in approved)
        assert all(a["notes"].startswith("REJECTED") for a in rejected)

    def test_non_interactive_requires_decisions_file(self, tmp_path):
        catalog_path = _write_catalog(tmp_path)
        runner = CliRunner()
        result = runner.invoke(
            cli, ["review", str(catalog_path), "--reviewer", "tester", "--non-interactive"]
        )
        assert result.exit_code == 2

    def test_unknown_action_id_counted_not_crashing(self, tmp_path):
        catalog_path = _write_catalog(tmp_path)
        decisions_path = tmp_path / "decisions.json"
        decisions_path.write_text(
            json.dumps([{"action_id": "missing-id", "decision": "approve"}]),
            encoding="utf-8",
        )
        runner = CliRunner()
        result = runner.invoke(
            cli,
            [
                "review",
                str(catalog_path),
                "--reviewer",
                "tester",
                "--non-interactive",
                "--decisions-file",
                str(decisions_path),
            ],
        )
        assert result.exit_code == 0
        saved = json.loads(catalog_path.read_text(encoding="utf-8"))
        assert all(not a["approved"] for a in saved["actions"])


class TestPostmanExport:
    """Test Postman Collection v2.1 export."""

    def test_postman_structure(self, tmp_path):
        catalog = _catalog()
        for action in catalog.actions:
            action.approved = True

        path = _export_postman(catalog, tmp_path)
        assert path.exists()
        collection = json.loads(path.read_text(encoding="utf-8"))

        assert collection["info"]["schema"] == (
            "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        )
        assert len(collection["item"]) == 10
        first = collection["item"][0]
        assert first["request"]["method"] in ("GET", "POST")
        assert "url" in first["request"]
        assert any(v["key"] == "baseUrl" for v in collection["variable"])

    def test_postman_excludes_unapproved_by_default(self, tmp_path):
        catalog = _catalog()
        catalog.actions[0].approved = True

        path = _export_postman(catalog, tmp_path)
        collection = json.loads(path.read_text(encoding="utf-8"))
        assert len(collection["item"]) == 1


class TestCurlExport:
    """Test curl script export."""

    def test_curl_script_is_valid_bash(self, tmp_path):
        catalog = _catalog()
        for action in catalog.actions:
            action.approved = True

        path = _export_curl(catalog, tmp_path)
        assert path.exists()
        script = path.read_text(encoding="utf-8")
        assert script.startswith("#!/usr/bin/env bash")
        assert "curl -sS -X" in script
        assert "AUTH_TOKEN" in script

        # Syntax-check the generated script with bash -n
        result = subprocess.run(
            ["bash", "-n", str(path)], capture_output=True, text=True, check=False
        )
        assert result.returncode == 0, result.stderr

    def test_curl_excludes_unapproved_by_default(self, tmp_path):
        catalog = _catalog()
        catalog.actions[0].approved = True
        path = _export_curl(catalog, tmp_path)
        script = path.read_text(encoding="utf-8")
        assert script.count("curl -sS -X") == 1


class TestExportCommandFormats:
    """Test the export CLI command with --format."""

    def test_export_all_formats(self, tmp_path):
        catalog_path = _write_catalog(tmp_path)
        # Approve all actions so exports are non-empty
        data = json.loads(catalog_path.read_text(encoding="utf-8"))
        for action in data["actions"]:
            action["approved"] = True
        catalog_path.write_text(json.dumps(data), encoding="utf-8")

        out_dir = tmp_path / "out"
        runner = CliRunner()
        result = runner.invoke(
            cli,
            ["export", str(catalog_path), "--out-dir", str(out_dir), "--format", "all"],
        )
        assert result.exit_code == 0, result.output

        files = {p.name for p in out_dir.iterdir()}
        assert "com.review.test_1.0.0.openapi.json" in files
        assert "com.review.test_1.0.0.openapi.yaml" in files
        assert "com.review.test_1.0.0.postman_collection.json" in files
        assert "com.review.test_1.0.0.curl.sh" in files

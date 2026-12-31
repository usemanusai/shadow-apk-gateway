"""Tests for M9 — Multi-APK API surface diffing."""

import json

from click.testing import CliRunner

from packages.api_diff.src.cli import main as diff_cli
from packages.api_diff.src.differ import diff_catalogs
from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import ActionObject, AuthType, ParamSchema


def _action(
    action_id: str,
    method: str = "GET",
    url_template: str = "/api/users",
    params: list[ParamSchema] | None = None,
    auth: list[AuthType] | None = None,
    confidence: float = 0.8,
    risk_tags: list[str] | None = None,
    approved: bool = True,
) -> ActionObject:
    return ActionObject(
        action_id=action_id,
        source="static",
        app_id="app",
        package_name="com.example",
        version_name="1.0",
        version_code=1,
        method=method,
        url_template=url_template,
        base_url="https://api.example.com",
        params=params or [],
        auth_requirements=auth or [AuthType.NONE],
        confidence_score=confidence,
        risk_tags=risk_tags or [],
        approved=approved,
    )


def _catalog(app_id: str, version: str, actions: list[ActionObject]) -> ActionCatalog:
    return ActionCatalog(
        app_id=app_id,
        package_name="com.example",
        version_name=version,
        version_code=1,
        actions=actions,
    )


class TestCatalogDiff:
    """Test diff_catalogs."""

    def test_added_and_removed_actions(self):
        old = _catalog("old", "1.0", [
            _action("a1", url_template="/api/old"),
            _action("a2", url_template="/api/keep"),
        ])
        new = _catalog("new", "2.0", [
            _action("a2", url_template="/api/keep"),
            _action("a3", url_template="/api/new"),
        ])

        diff = diff_catalogs(old, new)
        assert [a.action_id for a in diff.added] == ["a3"]
        assert [a.action_id for a in diff.removed] == ["a1"]
        assert diff.unchanged_count == 1
        assert diff.has_breaking_changes is True

    def test_param_type_change_is_breaking(self):
        old = _catalog("old", "1.0", [
            _action("a1", params=[ParamSchema(name="id", location="path", required=True, type="string")]),
        ])
        new = _catalog("new", "2.0", [
            _action("a1", params=[ParamSchema(name="id", location="path", required=True, type="integer")]),
        ])

        diff = diff_catalogs(old, new)
        assert len(diff.changed) == 1
        change = diff.changed[0]
        assert change.is_breaking is True
        assert any(c.field == "param:id.type" for c in change.changes)

    def test_optional_param_becoming_required_is_breaking(self):
        old = _catalog("old", "1.0", [
            _action("a1", params=[ParamSchema(name="q", location="query", required=False, type="string")]),
        ])
        new = _catalog("new", "2.0", [
            _action("a1", params=[ParamSchema(name="q", location="query", required=True, type="string")]),
        ])
        diff = diff_catalogs(old, new)
        assert diff.changed[0].is_breaking is True

    def test_confidence_and_risk_changes_are_non_breaking(self):
        old = _catalog("old", "1.0", [_action("a1", confidence=0.8, risk_tags=[])])
        new = _catalog("new", "2.0", [_action("a1", confidence=0.6, risk_tags=["login"])])
        diff = diff_catalogs(old, new)
        assert len(diff.changed) == 1
        assert diff.changed[0].is_breaking is False
        fields = {c.field for c in diff.changed[0].changes}
        assert "confidence_score" in fields
        assert "risk_tags" in fields

    def test_auth_change_is_breaking(self):
        old = _catalog("old", "1.0", [_action("a1", auth=[AuthType.NONE])])
        new = _catalog("new", "2.0", [_action("a1", auth=[AuthType.BEARER])])
        diff = diff_catalogs(old, new)
        assert diff.changed[0].is_breaking is True

    def test_fallback_match_by_method_and_url(self):
        old = _catalog("old", "1.0", [_action("old-id", url_template="/api/same")])
        new = _catalog("new", "2.0", [_action("new-id", url_template="/api/same")])
        diff = diff_catalogs(old, new)
        assert diff.added == []
        assert diff.removed == []
        assert diff.unchanged_count == 1

    def test_to_dict_and_markdown(self):
        old = _catalog("old", "1.0", [_action("a1", url_template="/api/old")])
        new = _catalog("new", "2.0", [_action("a2", url_template="/api/new")])
        diff = diff_catalogs(old, new)

        data = diff.to_dict()
        assert data["summary"]["added"] == 1
        assert data["summary"]["removed"] == 1
        assert data["summary"]["breaking"] == 1

        markdown = diff.to_markdown()
        assert "# API Surface Diff" in markdown
        assert "/api/new" in markdown
        assert "/api/old" in markdown


class TestApiDiffCli:
    """Test the api_diff CLI."""

    def _write(self, tmp_path, name, catalog):
        path = tmp_path / name
        path.write_text(json.dumps(catalog.model_dump(mode="json")), encoding="utf-8")
        return str(path)

    def test_cli_json_output(self, tmp_path):
        old = _catalog("old", "1.0", [_action("a1", url_template="/api/old")])
        new = _catalog("new", "2.0", [_action("a2", url_template="/api/new")])
        old_path = self._write(tmp_path, "old.json", old)
        new_path = self._write(tmp_path, "new.json", new)

        runner = CliRunner()
        result = runner.invoke(diff_cli, [old_path, new_path, "--format", "json"])
        assert result.exit_code == 0
        payload = json.loads(result.output)
        assert payload["summary"]["added"] == 1

    def test_cli_fail_on_breaking(self, tmp_path):
        old = _catalog("old", "1.0", [_action("a1", url_template="/api/old")])
        new = _catalog("new", "2.0", [_action("a2", url_template="/api/new")])
        old_path = self._write(tmp_path, "old.json", old)
        new_path = self._write(tmp_path, "new.json", new)

        runner = CliRunner()
        result = runner.invoke(diff_cli, [old_path, new_path, "--fail-on-breaking"])
        assert result.exit_code == 1

    def test_cli_writes_markdown_file(self, tmp_path):
        old = _catalog("old", "1.0", [_action("a1", url_template="/api/same")])
        new = _catalog("new", "2.0", [_action("a1", url_template="/api/same")])
        old_path = self._write(tmp_path, "old.json", old)
        new_path = self._write(tmp_path, "new.json", new)
        out_path = tmp_path / "diff.md"

        runner = CliRunner()
        result = runner.invoke(
            diff_cli, [old_path, new_path, "--format", "markdown", "--out", str(out_path)]
        )
        assert result.exit_code == 0
        assert out_path.exists()
        assert "API Surface Diff" in out_path.read_text(encoding="utf-8")

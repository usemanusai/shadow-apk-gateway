"""Tests for replay differ schema regression and value drift detection."""

import json

from packages.replay_engine.src.differ import Differ
from packages.replay_engine.src.replayer import ReplayResult


def _har(entries: list[dict]) -> dict:
    return {"log": {"entries": entries}}


def _entry(url: str, body: str, status: int = 200) -> dict:
    return {
        "request": {"method": "GET", "url": url},
        "response": {"status": status, "content": {"text": body}},
    }


def _result(index: int, url: str, body: str, status: int = 200) -> ReplayResult:
    return ReplayResult(
        entry_index=index,
        original_url=url,
        original_method="GET",
        original_status=status,
        replayed_status=status,
        status_match=True,
        body_similarity=1.0,
        latency_ms=10,
        replayed_body=body,
    )


class TestSchemaRegression:
    """Test missing-key detection in replayed responses."""

    def test_missing_top_level_key_detected(self):
        har = _har([_entry("https://api.example.com/u", '{"id": 1, "name": "a", "email": "e"}')])
        results = [_result(0, "https://api.example.com/u", '{"id": 1, "name": "a"}')]

        report = Differ().compare(results, har)
        schema_diffs = [d for d in report.diffs if d.diff_type == "schema_regression"]
        assert len(schema_diffs) == 1
        assert "email" in schema_diffs[0].message
        assert report.warnings >= 1

    def test_missing_nested_key_detected(self):
        har = _har([_entry("https://api.example.com/u", '{"user": {"id": 1, "name": "a"}}')])
        results = [_result(0, "https://api.example.com/u", '{"user": {"id": 1}}')]

        report = Differ().compare(results, har)
        schema_diffs = [d for d in report.diffs if d.diff_type == "schema_regression"]
        assert any("user.name" in d.message for d in schema_diffs)

    def test_no_regression_when_keys_match(self):
        har = _har([_entry("https://api.example.com/u", '{"id": 1, "name": "a"}')])
        results = [_result(0, "https://api.example.com/u", '{"id": 2, "name": "b"}')]

        report = Differ().compare(results, har)
        assert not any(d.diff_type == "schema_regression" for d in report.diffs)

    def test_non_json_bodies_skipped(self):
        har = _har([_entry("https://api.example.com/u", "plain text")])
        results = [_result(0, "https://api.example.com/u", "other text")]

        report = Differ().compare(results, har)
        assert not any(d.diff_type == "schema_regression" for d in report.diffs)


class TestValueDrift:
    """Test numeric value drift detection across 3 consecutive replays."""

    def test_drift_detected_across_three_runs(self):
        har = _har([_entry("https://api.example.com/stats", '{"count": 100, "name": "x"}')])
        runs = [
            [_result(0, "https://api.example.com/stats", '{"count": 110, "name": "x"}')],
            [_result(0, "https://api.example.com/stats", '{"count": 120, "name": "x"}')],
            [_result(0, "https://api.example.com/stats", '{"count": 130, "name": "x"}')],
        ]

        report = Differ().compare_runs(runs, har)
        drift = [d for d in report.diffs if d.diff_type == "value_drift"]
        assert len(drift) == 1
        assert "count" in drift[0].message

    def test_no_drift_when_values_stable(self):
        har = _har([_entry("https://api.example.com/stats", '{"count": 100}')])
        runs = [
            [_result(0, "https://api.example.com/stats", '{"count": 100}')],
            [_result(0, "https://api.example.com/stats", '{"count": 101}')],
            [_result(0, "https://api.example.com/stats", '{"count": 102}')],
        ]

        report = Differ().compare_runs(runs, har)
        assert not any(d.diff_type == "value_drift" for d in report.diffs)

    def test_requires_three_runs(self):
        har = _har([_entry("https://api.example.com/stats", '{"count": 100}')])
        runs = [
            [_result(0, "https://api.example.com/stats", '{"count": 500}')],
            [_result(0, "https://api.example.com/stats", '{"count": 600}')],
        ]
        assert Differ().detect_value_drift(runs, har) == []

    def test_zero_original_value_skipped(self):
        har = _har([_entry("https://api.example.com/stats", '{"count": 0}')])
        runs = [
            [_result(0, "https://api.example.com/stats", '{"count": 5}')],
            [_result(0, "https://api.example.com/stats", '{"count": 6}')],
            [_result(0, "https://api.example.com/stats", '{"count": 7}')],
        ]
        assert Differ().detect_value_drift(runs, har) == []

    def test_non_numeric_values_skipped(self):
        har = _har([_entry("https://api.example.com/stats", '{"name": "a"}')])
        runs = [
            [_result(0, "https://api.example.com/stats", '{"name": "b"}')],
            [_result(0, "https://api.example.com/stats", '{"name": "c"}')],
            [_result(0, "https://api.example.com/stats", '{"name": "d"}')],
        ]
        assert Differ().detect_value_drift(runs, har) == []


class TestReplayResultBody:
    """Test that ReplayResult carries the replayed body."""

    def test_replayed_body_defaults_to_empty(self):
        result = ReplayResult(0, "u", "GET", 200, 200, True, 1.0, 1)
        assert result.replayed_body == ""

    def test_replayed_body_serializable(self):
        result = _result(0, "u", json.dumps({"a": 1}))
        assert json.loads(result.replayed_body) == {"a": 1}

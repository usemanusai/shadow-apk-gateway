"""Differ — Compare replayed responses to original HAR responses.

Implements status code matching, body structural similarity,
value drift detection, and schema regression checks.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Optional

from packages.replay_engine.src.replayer import ReplayResult, _extract_keys


@dataclass
class DiffEntry:
    """A single difference detected between original and replayed response."""

    entry_index: int
    url: str
    severity: str  # "hard_failure", "warning", "info"
    diff_type: str  # "status_mismatch", "body_drift", "schema_regression", "value_drift"
    message: str
    original_value: Optional[str] = None
    replayed_value: Optional[str] = None


@dataclass
class DiffReport:
    """Comprehensive diff report from a replay session."""

    total_entries: int = 0
    successful_replays: int = 0
    hard_failures: int = 0
    warnings: int = 0
    diffs: list[DiffEntry] = field(default_factory=list)
    overall_similarity: float = 1.0

    @property
    def has_hard_failures(self) -> bool:
        return self.hard_failures > 0

    def to_dict(self) -> dict:
        return {
            "total_entries": self.total_entries,
            "successful_replays": self.successful_replays,
            "hard_failures": self.hard_failures,
            "warnings": self.warnings,
            "overall_similarity": round(self.overall_similarity, 4),
            "diffs": [
                {
                    "entry_index": d.entry_index,
                    "url": d.url,
                    "severity": d.severity,
                    "diff_type": d.diff_type,
                    "message": d.message,
                    "original_value": d.original_value,
                    "replayed_value": d.replayed_value,
                }
                for d in self.diffs
            ],
        }


class Differ:
    """Compares original and replayed responses with multiple diff strategies.

    Strategies:
    - Status code match: exact match; mismatch is a hard failure
    - Body structural similarity: Jaccard similarity of JSON keys (threshold: 0.85)
    - Value drift detection: >5% drift on numeric values across 3 replays
    - Schema regression: missing keys in replayed response
    """

    def __init__(
        self,
        similarity_threshold: float = 0.85,
        drift_threshold: float = 0.05,
    ):
        self.similarity_threshold = similarity_threshold
        self.drift_threshold = drift_threshold

    def compare(
        self,
        replay_results: list[ReplayResult],
        original_har: dict,
    ) -> DiffReport:
        """Generate a DiffReport comparing replay results to original HAR."""
        entries = original_har.get("log", {}).get("entries", [])
        report = DiffReport(total_entries=len(replay_results))

        similarities = []

        for result in replay_results:
            if result.entry_index >= len(entries):
                continue

            original_entry = entries[result.entry_index]
            original_response = original_entry.get("response", {})

            # Check for errors
            if result.error:
                report.diffs.append(
                    DiffEntry(
                        entry_index=result.entry_index,
                        url=result.original_url,
                        severity="hard_failure",
                        diff_type="execution_error",
                        message=f"Replay failed: {result.error}",
                    )
                )
                report.hard_failures += 1
                continue

            # Status code match
            if not result.status_match:
                report.diffs.append(
                    DiffEntry(
                        entry_index=result.entry_index,
                        url=result.original_url,
                        severity="hard_failure",
                        diff_type="status_mismatch",
                        message=(
                            f"Status code mismatch: expected {result.original_status}, "
                            f"got {result.replayed_status}"
                        ),
                        original_value=str(result.original_status),
                        replayed_value=str(result.replayed_status),
                    )
                )
                report.hard_failures += 1
            else:
                report.successful_replays += 1

            # Body similarity check
            if result.body_similarity < self.similarity_threshold:
                severity = "hard_failure" if result.body_similarity < 0.5 else "warning"
                report.diffs.append(
                    DiffEntry(
                        entry_index=result.entry_index,
                        url=result.original_url,
                        severity=severity,
                        diff_type="body_drift",
                        message=(
                            f"Response body similarity {result.body_similarity:.2f} "
                            f"below threshold {self.similarity_threshold}"
                        ),
                        original_value=f"similarity={result.body_similarity:.4f}",
                    )
                )
                if severity == "hard_failure":
                    report.hard_failures += 1
                else:
                    report.warnings += 1

            similarities.append(result.body_similarity)

            # Schema regression check
            schema_diffs = self._check_schema_regression(
                result.entry_index,
                result.original_url,
                original_response,
                result,
            )
            for diff in schema_diffs:
                report.diffs.append(diff)
                report.warnings += 1

        # Compute overall similarity
        if similarities:
            report.overall_similarity = sum(similarities) / len(similarities)

        return report

    def compare_runs(
        self,
        runs: list[list[ReplayResult]],
        original_har: dict,
    ) -> DiffReport:
        """Compare multiple consecutive replay runs and detect value drift.

        Runs the standard comparison on the most recent run and adds
        ``value_drift`` entries for numeric fields whose value drifted more
        than ``drift_threshold`` across three consecutive replays.
        """
        if not runs:
            return DiffReport()

        report = self.compare(runs[-1], original_har)
        drift_entries = self.detect_value_drift(runs, original_har)
        for entry in drift_entries:
            report.diffs.append(entry)
            report.warnings += 1
        return report

    def detect_value_drift(
        self,
        runs: list[list[ReplayResult]],
        original_har: dict,
    ) -> list[DiffEntry]:
        """Detect numeric value drift across three consecutive replays.

        For each entry, numeric fields present in the original response and in
        all three replayed responses are compared. A field is flagged when its
        value drifts more than ``drift_threshold`` (5%) relative to the
        original across three consecutive runs.
        """
        entries = original_har.get("log", {}).get("entries", [])
        if len(runs) < 3:
            return []

        recent_runs = runs[-3:]
        diffs: list[DiffEntry] = []

        # Index results by entry_index for each run
        indexed_runs: list[dict[int, ReplayResult]] = []
        for run in recent_runs:
            indexed_runs.append({r.entry_index: r for r in run})

        for entry_index, original_entry in enumerate(entries):
            results = [run.get(entry_index) for run in indexed_runs]
            if any(r is None for r in results):
                continue

            original_text = original_entry.get("response", {}).get("content", {}).get("text", "")
            if not original_text:
                continue
            try:
                original_json = json.loads(original_text)
            except (json.JSONDecodeError, ValueError):
                continue
            if not isinstance(original_json, dict):
                continue

            replayed_jsons: list[dict] = []
            for result in results:
                body = result.replayed_body if result else ""
                if not body:
                    break
                try:
                    parsed = json.loads(body)
                except (json.JSONDecodeError, ValueError):
                    break
                if not isinstance(parsed, dict):
                    break
                replayed_jsons.append(parsed)

            if len(replayed_jsons) < 3:
                continue

            for key, original_value in original_json.items():
                if isinstance(original_value, bool) or not isinstance(original_value, (int, float)):
                    continue
                if original_value == 0:
                    continue

                values: list[float] = []
                for parsed in replayed_jsons:
                    value = parsed.get(key)
                    if isinstance(value, bool) or not isinstance(value, (int, float)):
                        values = []
                        break
                    values.append(float(value))

                if len(values) < 3:
                    continue

                drifts = [abs(v - original_value) / abs(original_value) for v in values]
                if all(d > self.drift_threshold for d in drifts):
                    diffs.append(
                        DiffEntry(
                            entry_index=entry_index,
                            url=results[0].original_url if results[0] else "",
                            severity="warning",
                            diff_type="value_drift",
                            message=(
                                f"Numeric value for '{key}' drifted more than "
                                f"{self.drift_threshold:.0%} across 3 consecutive replays"
                            ),
                            original_value=str(original_value),
                            replayed_value=", ".join(str(v) for v in values),
                        )
                    )

        return diffs

    def _check_schema_regression(
        self,
        entry_index: int,
        url: str,
        original_response: dict,
        result: ReplayResult,
    ) -> list[DiffEntry]:
        """Check for missing keys in replayed response (schema regression).

        Compares the recursive key paths of the original JSON response with the
        replayed JSON body. Keys present in the original but absent from the
        replay are flagged as a potential API change.
        """
        diffs: list[DiffEntry] = []

        original_text = original_response.get("content", {}).get("text", "")
        if not original_text or not result.replayed_body:
            return diffs

        try:
            original_json = json.loads(original_text)
            replayed_json = json.loads(result.replayed_body)
        except (json.JSONDecodeError, ValueError):
            return diffs

        if not isinstance(original_json, (dict, list)) or not isinstance(
            replayed_json, (dict, list)
        ):
            return diffs

        original_keys = _extract_keys(original_json)
        replayed_keys = _extract_keys(replayed_json)
        missing = sorted(original_keys - replayed_keys)

        for key in missing:
            diffs.append(
                DiffEntry(
                    entry_index=entry_index,
                    url=url,
                    severity="warning",
                    diff_type="schema_regression",
                    message=f"Key '{key}' present in original response is missing from replay",
                    original_value=key,
                    replayed_value=None,
                )
            )

        return diffs

    def generate_summary(self, report: DiffReport) -> str:
        """Generate a human-readable summary of the diff report."""
        lines = [
            "Replay Diff Report",
            "==================",
            f"Total entries: {report.total_entries}",
            f"Successful: {report.successful_replays}",
            f"Hard failures: {report.hard_failures}",
            f"Warnings: {report.warnings}",
            f"Overall similarity: {report.overall_similarity:.2%}",
            "",
        ]

        if report.diffs:
            lines.append("Differences:")
            for diff in report.diffs:
                lines.append(
                    f"  [{diff.severity}] Entry {diff.entry_index}: "
                    f"{diff.diff_type} — {diff.message}"
                )

        return "\n".join(lines)

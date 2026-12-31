#!/usr/bin/env python3
"""CI analysis entrypoint (M10 — CI/CD Integration).

Runs the full static analysis pipeline for an APK in CI, exports OpenAPI,
Postman, and curl artifacts, optionally diffs the API surface against a
baseline catalog, and writes a Markdown + JSON summary.

Exit codes:
    0 — analysis completed with no breaking changes (or breaking allowed)
    1 — analysis failed or breaking changes detected with --fail-on-breaking
    2 — invalid arguments
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

import httpx

from apps.gateway.src.orchestrator import Orchestrator, PipelineStage
from apps.gateway.src.review_cli import (
    _export_curl,
    _export_openapi,
    _export_postman,
    _load_catalog,
)
from packages.api_diff.src.differ import diff_catalogs


def _download_apk(url: str, dest_dir: Path) -> Path:
    """Download an APK from an HTTP(S) URL."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Unsupported APK URL: {url}")

    dest = dest_dir / "target.apk"
    with httpx.Client(timeout=120.0, follow_redirects=True) as client:
        response = client.get(url)
        response.raise_for_status()
        dest.write_bytes(response.content)
    return dest


def _write_summary(
    out_dir: Path,
    job_dict: dict,
    diff_dict: dict | None,
    exported: list[Path],
) -> Path:
    """Write a Markdown summary of the CI analysis run."""
    lines = [
        "# Shadow APK Gateway — CI Analysis Summary",
        "",
        f"- **Job ID:** `{job_dict.get('job_id')}`",
        f"- **Package:** `{job_dict.get('package_name')}`",
        f"- **App ID:** `{job_dict.get('app_id')}`",
        f"- **Profile:** `{job_dict.get('profile', 'api')}`",
        f"- **Stage:** `{job_dict.get('stage')}`",
        f"- **Actions discovered:** {job_dict.get('actions_discovered', 0)}",
        f"- **Elapsed:** {job_dict.get('elapsed_seconds', 0)}s",
        "",
    ]

    if job_dict.get("skill_id"):
        lines.extend([
            "## Runtime Skill",
            "",
            f"- **Skill ID:** `{job_dict.get('skill_id')}`",
            f"- **SKILL.md:** `{job_dict.get('skill_path')}`",
            f"- **UI framework:** `{job_dict.get('ui_framework')}`",
            "",
        ])

    if job_dict.get("error"):
        lines.extend(["## Error", "", "```", str(job_dict["error"]), "```", ""])

    if diff_dict:
        summary = diff_dict.get("summary", {})
        lines.extend([
            "## API Surface Diff",
            "",
            f"- Added: **{summary.get('added', 0)}**",
            f"- Removed: **{summary.get('removed', 0)}**",
            f"- Changed: **{summary.get('changed', 0)}**",
            f"- Breaking: **{summary.get('breaking', 0)}**",
            "",
        ])

    if exported:
        lines.extend(["## Artifacts", ""])
        for path in exported:
            lines.append(f"- `{path.name}`")
        lines.append("")

    summary_path = out_dir / "summary.md"
    summary_path.write_text("\n".join(lines), encoding="utf-8")
    return summary_path


async def _run(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    apk_path = args.apk
    temp_dir: tempfile.TemporaryDirectory | None = None
    try:
        if apk_path.startswith("http://") or apk_path.startswith("https://"):
            temp_dir = tempfile.TemporaryDirectory()
            apk_path = str(_download_apk(apk_path, Path(temp_dir.name)))

        orchestrator = Orchestrator(
            output_base_dir=str(out_dir / "jobs"),
            skills_dir=out_dir / "skills",
        )
        job = await orchestrator.run_pipeline(
            apk_path=apk_path,
            skip_dynamic=args.skip_dynamic or args.static_only,
            skip_review=args.skip_review,
            webhook_url=args.webhook_url,
            reference_har=args.reference_har,
            profile=args.profile,
        )

        job_dict = job.to_dict()
        (out_dir / "job.json").write_text(json.dumps(job_dict, indent=2), encoding="utf-8")

        if job.stage != PipelineStage.COMPLETE:
            _write_summary(out_dir, job_dict, None, [])
            print(f"Analysis failed: {job.error}", file=sys.stderr)
            return 1

        exported: list[Path] = []
        if job.skill_path:
            exported.append(Path(job.skill_path))

        catalog = _load_catalog(job.catalog_path) if job.catalog_path else None
        if catalog is not None:
            json_path, yaml_path = _export_openapi(catalog, out_dir, include_unapproved=False)
            exported.extend([json_path, yaml_path])
            exported.append(_export_postman(catalog, out_dir))
            exported.append(_export_curl(catalog, out_dir))

        diff_dict: dict | None = None
        breaking = False
        if args.baseline and catalog is not None:
            baseline = _load_catalog(args.baseline)
            diff = diff_catalogs(baseline, catalog)
            diff_dict = diff.to_dict()
            (out_dir / "diff.json").write_text(
                json.dumps(diff_dict, indent=2), encoding="utf-8"
            )
            (out_dir / "diff.md").write_text(diff.to_markdown(), encoding="utf-8")
            exported.extend([out_dir / "diff.json", out_dir / "diff.md"])
            breaking = diff.has_breaking_changes

        summary_path = _write_summary(out_dir, job_dict, diff_dict, exported)
        print(f"Summary written to {summary_path}")

        if breaking and args.fail_on_breaking:
            print("Breaking API changes detected against baseline", file=sys.stderr)
            return 1
        return 0
    finally:
        if temp_dir is not None:
            temp_dir.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description="Shadow APK Gateway CI analysis")
    parser.add_argument("--apk", required=True, help="Path or HTTP(S) URL to the APK")
    parser.add_argument("--out-dir", default="artifacts", help="Output directory for artifacts")
    parser.add_argument("--baseline", default=None, help="Baseline catalog.json for diffing")
    parser.add_argument(
        "--fail-on-breaking",
        action="store_true",
        help="Exit 1 when breaking changes are detected against the baseline",
    )
    parser.add_argument("--skip-dynamic", action="store_true", help="Skip dynamic analysis")
    parser.add_argument(
        "--profile",
        choices=["api", "uichat", "both"],
        default="api",
        help="Pipeline profile: api catalog (default), uichat runtime SKILL.md, or both",
    )
    parser.add_argument(
        "--static-only",
        action="store_true",
        help="Skip dynamic probing/analysis (implies --skip-dynamic)",
    )
    parser.add_argument(
        "--skip-review", action="store_true", help="Skip auto-approval review stage"
    )
    parser.add_argument("--webhook-url", default=None, help="Webhook URL for job notifications")
    parser.add_argument("--reference-har", default=None, help="Reference HAR for replay regression")
    args = parser.parse_args()

    try:
        exit_code = asyncio.run(_run(args))
    except Exception as exc:
        print(f"CI analysis crashed: {exc}", file=sys.stderr)
        exit_code = 1
    sys.exit(exit_code)


if __name__ == "__main__":
    main()

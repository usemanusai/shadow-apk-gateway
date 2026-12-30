"""API Diff CLI — Compare two ActionCatalog JSON files (M9).

Usage:
    python -m packages.api_diff.src.cli old_catalog.json new_catalog.json
    python -m packages.api_diff.src.cli old.json new.json --format markdown --out diff.md
    python -m packages.api_diff.src.cli old.json new.json --fail-on-breaking
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Optional

import click

from packages.api_diff.src.differ import diff_catalogs
from packages.core_schema.models.action_catalog import ActionCatalog


def _load_catalog(path: str) -> ActionCatalog:
    with open(path, encoding="utf-8") as f:
        return ActionCatalog.model_validate(json.load(f))


@click.command()
@click.argument("old_catalog", type=click.Path(exists=True))
@click.argument("new_catalog", type=click.Path(exists=True))
@click.option(
    "--format",
    "output_format",
    type=click.Choice(["json", "markdown"]),
    default="json",
    help="Output format",
)
@click.option("--out", type=click.Path(), default=None, help="Write report to file")
@click.option(
    "--fail-on-breaking",
    is_flag=True,
    help="Exit with status 1 when breaking changes are detected",
)
def main(
    old_catalog: str,
    new_catalog: str,
    output_format: str,
    out: Optional[str],
    fail_on_breaking: bool,
) -> None:
    """Diff two ActionCatalog files and report API surface changes."""
    old = _load_catalog(old_catalog)
    new = _load_catalog(new_catalog)
    diff = diff_catalogs(old, new)

    if output_format == "markdown":
        rendered = diff.to_markdown()
    else:
        rendered = json.dumps(diff.to_dict(), indent=2)

    if out:
        Path(out).write_text(rendered, encoding="utf-8")
        click.echo(f"Diff report written to {out}")
    else:
        click.echo(rendered)

    if fail_on_breaking and diff.has_breaking_changes:
        sys.exit(1)


if __name__ == "__main__":
    main()

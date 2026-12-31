"""apk2skill CLI — compile, verify, serve-mcp, serve-api."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import click

from apps.analyzer.src.ui_device import DeviceError, create_device
from apps.analyzer.src.ui_diff import parse_hierarchy
from apps.analyzer.src.ui_prober import UIProber
from apps.analyzer.src.vision_fallback import vision_config_from_env
from apps.extractor.src.ingest import IngestError, ingest_apk, ingest_from_decompiled
from apps.extractor.src.ui_static import run_ui_static_analysis
from apps.gateway.src.skill_compiler import compile_skill, verify_skill, write_skill
from apps.runtime.src.device_pool import DevicePool
from apps.runtime.src.mcp_server import run_mcp
from apps.runtime.src.rest_api import create_app
from apps.runtime.src.skill_registry import SkillRegistry
from packages.core_schema.models.skill_spec import SkillSchemaError, SkillSpec
from packages.core_schema.models.ui_snapshot import UISnapshot


@click.group()
def cli() -> None:
    """apk2skill — compile and serve Android AI-chat runtime skills."""


@cli.command("compile")
@click.argument("input_path", type=click.Path(exists=True))
@click.option("--out", default="skills", show_default=True, help="Skills output directory")
@click.option("--from-decompiled", is_flag=True, help="Treat input as an apktool output directory")
@click.option("--device", default=None, help="Device serial for dynamic probing")
@click.option("--static-only", is_flag=True, help="Skip dynamic probing")
@click.option("--vision-model", default=None, help="Vision model for Set-of-Mark fallback")
@click.option("--apktool-path", default="apktool", show_default=True)
@click.option("--json", "as_json", is_flag=True, help="Print the compiled SkillSpec JSON")
def compile_command(
    input_path: str,
    out: str,
    from_decompiled: bool,
    device: str | None,
    static_only: bool,
    vision_model: str | None,
    apktool_path: str,
    as_json: bool,
) -> None:
    """Compile an APK-family container into skills/<skill_id>/SKILL.md."""
    out_dir = Path(out)
    work_dir = out_dir / "_work"
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        if from_decompiled:
            manifest = ingest_from_decompiled(input_path)
        else:
            manifest = ingest_apk(input_path, work_dir / "unpacked", apktool_path=apktool_path)
    except IngestError as exc:
        raise click.ClickException(str(exc)) from exc

    static_candidates = run_ui_static_analysis(manifest)
    (work_dir / "ui_static_candidates.json").write_text(
        static_candidates.model_dump_json(indent=2), encoding="utf-8"
    )

    dynamic_findings = None
    snapshot = None
    if not static_only:
        try:
            ui_device = create_device(device)
            prober = UIProber(ui_device)
            dynamic_findings = asyncio.run(
                prober.run(manifest, static_candidates, work_dir / "ui", apk_path=input_path)
            )
            snapshot = _load_probe_snapshot(work_dir / "ui" / "ui_snapshots")
        except Exception as exc:
            click.echo(f"Dynamic probing skipped: {exc}", err=True)

    vision_config = vision_config_from_env()
    if vision_model:
        vision_config.model = vision_model
    spec = compile_skill(
        manifest,
        static_candidates,
        dynamic_findings,
        output_dir=work_dir,
        vision_config=vision_config,
        snapshot=snapshot,
    )
    skill_path = write_skill(spec, out_dir)
    click.echo(f"Skill written: {skill_path}", err=as_json)
    if as_json:
        click.echo(spec.to_json())


def _load_probe_snapshot(snap_dir: Path) -> UISnapshot | None:
    xml_path = snap_dir / "01_idle.xml"
    if not xml_path.is_file():
        return None
    try:
        xml = xml_path.read_text(encoding="utf-8")
    except OSError:
        return None
    nodes = parse_hierarchy(xml)
    width = max((node.bounds[2] for node in nodes if node.bounds), default=0)
    height = max((node.bounds[3] for node in nodes if node.bounds), default=0)
    png_path = snap_dir / "01_idle.png"
    return UISnapshot(
        snapshot_id="cli_idle",
        timestamp_ms=0,
        screen_width=width,
        screen_height=height,
        nodes=nodes,
        raw_xml_path=str(xml_path),
        screenshot_path=str(png_path) if png_path.is_file() else None,
    )


@cli.command("verify")
@click.argument("skill_md", type=click.Path(exists=True))
@click.option("--device", default=None, help="Device serial for live verification")
@click.option("--static-only", is_flag=True, help="Skip live device verification")
def verify_command(skill_md: str, device: str | None, static_only: bool) -> None:
    """Verify a compiled SKILL.md (static checks + optional live resolution)."""
    try:
        spec = SkillSpec.from_markdown(Path(skill_md).read_text(encoding="utf-8"))
    except SkillSchemaError as exc:
        raise click.ClickException(str(exc)) from exc

    ui_device = None
    if not static_only:
        try:
            ui_device = create_device(device)
        except DeviceError as exc:
            click.echo(f"Live verification skipped: {exc}", err=True)

    report = verify_skill(spec, ui_device, static_only=ui_device is None)
    click.echo(json.dumps(report.to_dict(), indent=2))
    if not report.ok:
        raise SystemExit(1)


@cli.command("serve-mcp")
@click.option("--skills-dir", default="skills", show_default=True)
@click.option(
    "--transport",
    default="stdio",
    show_default=True,
    type=click.Choice(["stdio", "http"]),
)
@click.option("--port", default=17382, show_default=True, type=int)
def serve_mcp_command(skills_dir: str, transport: str, port: int) -> None:
    """Serve compiled skills over MCP (stdio or streamable HTTP)."""
    registry = SkillRegistry(skills_dir)
    registry.load_all()
    run_mcp(registry, transport=transport, port=port)


@cli.command("serve-api")
@click.option("--skills-dir", default="skills", show_default=True)
@click.option("--host", default="127.0.0.1", show_default=True)
@click.option("--port", default=18474, show_default=True, type=int)
def serve_api_command(skills_dir: str, host: str, port: int) -> None:
    """Serve compiled skills over the OpenAI-compatible REST API."""
    import uvicorn

    app = create_app(skills_dir=skills_dir, pool=DevicePool())
    uvicorn.run(app, host=host, port=port)


if __name__ == "__main__":
    cli()

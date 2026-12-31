"""Container unpacking for APK-family packages.

Supports plain ``.apk`` files, ``.apks`` / ``.xapk`` / ``.apkm`` archives, and
directories containing a base APK plus split APKs.
"""

from __future__ import annotations

import json
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

CONTAINER_SUFFIXES = frozenset({".apk", ".apks", ".xapk", ".apkm"})
ARCHIVE_SUFFIXES = frozenset({".apks", ".xapk", ".apkm"})


class ContainerError(Exception):
    """Raised when a container cannot be unpacked or has no base APK."""


@dataclass
class ContainerInfo:
    """Result of unpacking an APK-family container."""

    container_type: str
    base_apk: Path
    split_apks: list[Path] = field(default_factory=list)
    manifest_json: dict | None = None
    obb_files: list[Path] = field(default_factory=list)
    workspace_dir: Path | None = None

    @property
    def install_paths(self) -> list[Path]:
        """APKs to pass to ``adb install-multiple`` (base first)."""
        return [self.base_apk, *self.split_apks]


def is_container_input(path: str | Path) -> bool:
    """Return True when *path* is a supported APK-family input."""
    p = Path(path)
    if p.is_dir():
        return any(p.glob("*.apk"))
    return p.suffix.lower() in CONTAINER_SUFFIXES


def unpack_container(input_path: str | Path, workspace_dir: str | Path) -> ContainerInfo:
    """Resolve *input_path* into a base APK plus optional split APKs.

    Archives are extracted into ``workspace_dir``. Plain APKs and split
    directories are used in place.
    """
    path = Path(input_path).resolve()
    workspace = Path(workspace_dir).resolve()

    if not path.exists():
        raise ContainerError(f"Input not found: {path}")

    if path.is_dir():
        return _from_directory(path)

    suffix = path.suffix.lower()
    if suffix == ".apk":
        return ContainerInfo(container_type="apk", base_apk=path, workspace_dir=workspace)

    if suffix not in ARCHIVE_SUFFIXES:
        raise ContainerError(f"Unsupported container extension: {path.suffix}")

    workspace.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(path) as archive:
            archive.extractall(workspace)
    except zipfile.BadZipFile as exc:
        raise ContainerError(f"Invalid container archive: {path}") from exc

    manifest_json = _read_manifest_json(workspace)
    apks = sorted(workspace.rglob("*.apk"))
    if not apks:
        raise ContainerError(f"No APK files found inside container: {path}")

    package_name = ""
    if isinstance(manifest_json, dict):
        package_name = str(
            manifest_json.get("package_name")
            or manifest_json.get("packageName")
            or manifest_json.get("package")
            or ""
        )
    base, splits = _pick_base_and_splits(apks, package_name)
    obb_files = sorted(workspace.rglob("*.obb"))
    return ContainerInfo(
        container_type=suffix.lstrip("."),
        base_apk=base,
        split_apks=splits,
        manifest_json=manifest_json,
        obb_files=obb_files,
        workspace_dir=workspace,
    )


def _from_directory(directory: Path) -> ContainerInfo:
    apks = sorted(directory.glob("*.apk"))
    if not apks:
        raise ContainerError(f"No APK files found in directory: {directory}")
    base, splits = _pick_base_and_splits(apks, "")
    return ContainerInfo(
        container_type="split_dir",
        base_apk=base,
        split_apks=splits,
        workspace_dir=directory,
    )


def _read_manifest_json(workspace: Path) -> dict | None:
    for name in ("manifest.json", "info.json", "meta.json"):
        candidate = workspace / name
        if not candidate.is_file():
            continue
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        if isinstance(data, dict):
            return data
    return None


def _pick_base_and_splits(apks: list[Path], package_name: str) -> tuple[Path, list[Path]]:
    """Choose the base APK and return the remaining split APKs."""
    by_name = {apk.name.lower(): apk for apk in apks}

    if "base.apk" in by_name:
        base = by_name["base.apk"]
    elif package_name and f"{package_name.lower()}.apk" in by_name:
        base = by_name[f"{package_name.lower()}.apk"]
    else:
        non_splits = [
            apk
            for apk in apks
            if not apk.name.lower().startswith(("split_", "split-", "config."))
        ]
        candidates = non_splits or apks
        base = max(candidates, key=lambda apk: apk.stat().st_size)

    splits = [apk for apk in apks if apk != base]
    return base, splits

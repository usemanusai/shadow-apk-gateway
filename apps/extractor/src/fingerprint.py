"""UI framework fingerprinting and launcher activity detection."""

from __future__ import annotations

from pathlib import Path

from packages.core_schema.models.ingest_manifest import IngestManifest
from packages.core_schema.models.ui_taxonomy import UIFramework

MAIN_ACTION = "android.intent.action.MAIN"
LAUNCHER_CATEGORY = "android.intent.category.LAUNCHER"


def find_launcher_activity(manifest: IngestManifest) -> str | None:
    """Return the fully-qualified launcher activity, or None when not declared."""
    package = manifest.package_name or ""
    for component in manifest.components:
        if component.component_type != "activity":
            continue
        for intent_filter in component.intent_filters:
            actions = intent_filter.get("actions", []) or []
            categories = intent_filter.get("categories", []) or []
            if MAIN_ACTION in actions and LAUNCHER_CATEGORY in categories:
                return _qualify(component.name, package)
    return None


def detect_ui_framework(manifest: IngestManifest) -> UIFramework:
    """Fingerprint the app's UI toolkit from native libs, assets, and smali."""
    if _has_flutter(manifest):
        return UIFramework.FLUTTER
    if _has_react_native(manifest):
        return UIFramework.REACT_NATIVE
    if _has_compose(manifest):
        return UIFramework.JETPACK_COMPOSE
    return UIFramework.NATIVE_VIEW


def _qualify(name: str, package: str) -> str:
    if not name:
        return package
    if name.startswith("."):
        return f"{package}{name}"
    if "." not in name and package:
        return f"{package}.{name}"
    return name


def _lib_names(manifest: IngestManifest) -> set[str]:
    names: set[str] = set()
    for lib_dir in manifest.lib_dirs:
        root = Path(lib_dir)
        if not root.is_dir():
            continue
        for so_file in root.glob("*/*.so"):
            names.add(so_file.name.lower())
    return names


def _has_flutter(manifest: IngestManifest) -> bool:
    libs = _lib_names(manifest)
    return "libflutter.so" in libs or "libapp.so" in libs


def _has_react_native(manifest: IngestManifest) -> bool:
    libs = _lib_names(manifest)
    if {"libreactnativejni.so", "libhermes.so", "libhermes-executor.so"} & libs:
        return True
    for asset_dir in manifest.asset_dirs:
        root = Path(asset_dir)
        if (root / "index.android.bundle").exists():
            return True
    return False


def _has_compose(manifest: IngestManifest) -> bool:
    for smali_dir in manifest.smali_dirs:
        root = Path(smali_dir)
        if (root / "androidx" / "compose").is_dir():
            return True
        if (root / "androidx" / "compose" / "ui").is_dir():
            return True
    return False

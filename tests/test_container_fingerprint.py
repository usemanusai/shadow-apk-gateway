"""Tests for container unpacking and UI framework fingerprinting."""

import json
import zipfile

from apps.extractor.src.container import (
    ContainerError,
    is_container_input,
    unpack_container,
)
from apps.extractor.src.fingerprint import detect_ui_framework, find_launcher_activity
from apps.extractor.src.ingest import IngestError, ingest_apk, ingest_from_decompiled
from packages.core_schema.models.ingest_manifest import ComponentInfo, IngestManifest
from packages.core_schema.models.ui_taxonomy import UIFramework
from tests.ui_helpers import FIXTURES, make_manifest


def _write_zip(path, entries):
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return path


def test_is_container_input(tmp_path):
    apk = tmp_path / "app.apk"
    apk.write_bytes(b"PK")
    assert is_container_input(apk) is True
    assert is_container_input(tmp_path / "app.xapk") is True
    assert is_container_input(tmp_path / "app.txt") is False
    split_dir = tmp_path / "splits"
    split_dir.mkdir()
    (split_dir / "base.apk").write_bytes(b"PK")
    assert is_container_input(split_dir) is True


def test_unpack_plain_apk(tmp_path):
    apk = tmp_path / "app.apk"
    apk.write_bytes(b"PK")
    info = unpack_container(apk, tmp_path / "work")
    assert info.container_type == "apk"
    assert info.base_apk == apk.resolve()
    assert info.split_apks == []


def test_unpack_xapk(tmp_path):
    xapk = _write_zip(
        tmp_path / "app.xapk",
        {
            "manifest.json": json.dumps({"package_name": "com.example.chat"}),
            "com.example.chat.apk": b"base-bytes",
            "split_config.arm64_v8a.apk": b"split-bytes",
            "Android/obb/com.example.chat/main.obb": b"obb",
        },
    )
    info = unpack_container(xapk, tmp_path / "work")
    assert info.container_type == "xapk"
    assert info.base_apk.name == "com.example.chat.apk"
    assert [p.name for p in info.split_apks] == ["split_config.arm64_v8a.apk"]
    assert len(info.obb_files) == 1
    assert info.manifest_json["package_name"] == "com.example.chat"
    assert len(info.install_paths) == 2


def test_unpack_apks(tmp_path):
    apks = _write_zip(
        tmp_path / "app.apks",
        {
            "splits/base-master.apk": b"base",
            "splits/split_config.arm64_v8a.apk": b"split",
            "toc.pb": b"toc",
        },
    )
    info = unpack_container(apks, tmp_path / "work")
    assert info.container_type == "apks"
    assert info.base_apk.name == "base-master.apk"
    assert [p.name for p in info.split_apks] == ["split_config.arm64_v8a.apk"]


def test_unpack_split_dir(tmp_path):
    split_dir = tmp_path / "splits"
    split_dir.mkdir()
    (split_dir / "base.apk").write_bytes(b"base")
    (split_dir / "split_config.en.apk").write_bytes(b"split")
    info = unpack_container(split_dir, tmp_path / "work")
    assert info.container_type == "split_dir"
    assert info.base_apk.name == "base.apk"
    assert [p.name for p in info.split_apks] == ["split_config.en.apk"]


def test_unpack_invalid_archive(tmp_path):
    bad = tmp_path / "bad.xapk"
    bad.write_bytes(b"not a zip")
    try:
        unpack_container(bad, tmp_path / "work")
    except ContainerError as exc:
        assert "Invalid container archive" in str(exc)
    else:
        raise AssertionError("expected ContainerError")


def test_unpack_xapk_skips_non_utf8_manifest_json(tmp_path):
    xapk = _write_zip(
        tmp_path / "app.xapk",
        {
            "manifest.json": b"\xff\xfe\x00not-utf8",
            "com.example.chat.apk": b"base-bytes",
            "split_config.arm64_v8a.apk": b"split-bytes",
        },
    )
    info = unpack_container(xapk, tmp_path / "work")
    assert info.manifest_json is None
    assert info.base_apk.name == "com.example.chat.apk"
    assert [p.name for p in info.split_apks] == ["split_config.arm64_v8a.apk"]


def test_ingest_invalid_archive_raises_ingest_error(tmp_path):
    bad = tmp_path / "bad.xapk"
    bad.write_bytes(b"not a zip")
    try:
        ingest_apk(bad, tmp_path / "out")
    except IngestError as exc:
        assert "Invalid container archive" in str(exc)
    else:
        raise AssertionError("expected IngestError")


def test_find_launcher_activity():
    manifest = make_manifest()
    assert find_launcher_activity(manifest) == "com.example.chat.MainActivity"


def test_find_launcher_activity_relative_name():
    manifest = IngestManifest(
        apk_sha256="0" * 64,
        package_name="com.example.app",
        decompiled_root=".",
        components=[
            ComponentInfo(
                name=".MainActivity",
                component_type="activity",
                intent_filters=[
                    {
                        "actions": ["android.intent.action.MAIN"],
                        "categories": ["android.intent.category.LAUNCHER"],
                    }
                ],
            )
        ],
    )
    assert find_launcher_activity(manifest) == "com.example.app.MainActivity"


def test_detect_ui_framework_native(tmp_path):
    manifest = make_manifest()
    assert detect_ui_framework(manifest) == UIFramework.NATIVE_VIEW


def test_detect_ui_framework_flutter(tmp_path):
    lib_dir = tmp_path / "lib" / "arm64-v8a"
    lib_dir.mkdir(parents=True)
    (lib_dir / "libflutter.so").write_bytes(b"so")
    manifest = IngestManifest(
        apk_sha256="0" * 64,
        package_name="com.example.flutter",
        decompiled_root=str(tmp_path),
        lib_dirs=[str(tmp_path / "lib")],
    )
    assert detect_ui_framework(manifest) == UIFramework.FLUTTER


def test_detect_ui_framework_react_native(tmp_path):
    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "index.android.bundle").write_text("js", encoding="utf-8")
    manifest = IngestManifest(
        apk_sha256="0" * 64,
        package_name="com.example.rn",
        decompiled_root=str(tmp_path),
        asset_dirs=[str(assets)],
    )
    assert detect_ui_framework(manifest) == UIFramework.REACT_NATIVE


def test_detect_ui_framework_compose(tmp_path):
    compose_dir = tmp_path / "smali" / "androidx" / "compose" / "ui"
    compose_dir.mkdir(parents=True)
    manifest = IngestManifest(
        apk_sha256="0" * 64,
        package_name="com.example.compose",
        decompiled_root=str(tmp_path),
        smali_dirs=[str(tmp_path / "smali")],
    )
    assert detect_ui_framework(manifest) == UIFramework.JETPACK_COMPOSE


def test_ingest_from_decompiled_populates_ui_fields():
    manifest = ingest_from_decompiled(FIXTURES / "decompiled")
    assert manifest.package_name == "com.example.chat"
    assert manifest.launcher_activity == "com.example.chat.MainActivity"
    assert manifest.ui_framework == "NATIVE_VIEW"
    assert manifest.container_type == "apk"
    assert manifest.split_apk_paths == []

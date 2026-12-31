"""Static UI lexicon analyzer for AI-chat apps.

Mines strings.xml, layout XML, smali string constants, and JS assets for
signals that map to the 17 semantic :class:`ElementRole` values.
"""

from __future__ import annotations

import contextlib
import re
import xml.etree.ElementTree as ET
from datetime import UTC, datetime
from pathlib import Path

from apps.extractor.src.ui_lexicon import (
    best_role_for_text,
    is_obfuscated_id,
    score_text,
)
from packages.core_schema.models.ingest_manifest import IngestManifest
from packages.core_schema.models.ui_candidate import StaticCandidate, StaticCandidates
from packages.core_schema.models.ui_taxonomy import ElementRole, UIFramework

ANDROID_NS = "http://schemas.android.com/apk/res/android"

EDITABLE_TAGS = frozenset(
    {
        "EditText",
        "AppCompatEditText",
        "TextInputEditText",
        "MultiAutoCompleteTextView",
        "AutoCompleteTextView",
    }
)
SCROLL_TAGS = frozenset(
    {"RecyclerView", "ListView", "ScrollView", "NestedScrollView", "ComposeView"}
)
BUTTON_TAGS = frozenset(
    {"Button", "ImageButton", "ImageView", "TextView", "CheckBox", "Switch", "Chip"}
)

MAX_CANDIDATES_PER_ROLE = 12
MAX_SMALI_FILES = 400
MAX_SMALI_BYTES = 2 * 1024 * 1024
MAX_JS_BYTES = 1024 * 1024

_SMALI_STRING_RE = re.compile(r'const-string(?:/jumbo)?\s+v\d+,\s+"((?:[^"\\]|\\.)*)"')
_TEST_TAG_CONTEXT_RE = re.compile(
    r"(?i)(testTag|contentDescription|setContentDescription|accessibilityLabel|testID)"
)
_JS_ATTR_RE = re.compile(
    r"""["']?(?:aria-label|accessibilityLabel|testID|placeholder|contentDescription|title)["']?\s*[:=]\s*["'`]([^"'`]{2,80})["'`]"""
)
_STRING_NAME_RE = re.compile(r"^[a-z0-9_]+$")


def run_ui_static_analysis(manifest: IngestManifest) -> StaticCandidates:
    """Run the static UI lexicon over a decompiled manifest."""
    candidates: list[StaticCandidate] = []
    candidates.extend(_scan_strings(manifest))
    candidates.extend(_scan_layouts(manifest))
    candidates.extend(_scan_smali(manifest))
    candidates.extend(_scan_js_assets(manifest))

    deduped: dict[tuple[str, str, str], StaticCandidate] = {}
    for candidate in candidates:
        key = (candidate.role.value, candidate.source, candidate.value)
        existing = deduped.get(key)
        if existing is None or candidate.score > existing.score:
            deduped[key] = candidate

    by_role: dict[ElementRole, list[StaticCandidate]] = {}
    for candidate in deduped.values():
        by_role.setdefault(candidate.role, []).append(candidate)

    final: list[StaticCandidate] = []
    role_scores: dict[str, float] = {}
    for role, items in by_role.items():
        items.sort(key=lambda c: c.score, reverse=True)
        trimmed = items[:MAX_CANDIDATES_PER_ROLE]
        final.extend(trimmed)
        role_scores[role.value] = round(trimmed[0].score, 4)

    final.sort(key=lambda c: (c.role.value, -c.score, c.value))
    return StaticCandidates(
        package_name=manifest.package_name,
        ui_framework=UIFramework(manifest.ui_framework),
        candidates=final,
        role_scores=role_scores,
        generated_at=datetime.now(UTC).isoformat(),
    )


def _android_attr(element: ET.Element, name: str) -> str | None:
    return element.get(f"{{{ANDROID_NS}}}{name}") or element.get(name)


def _normalize_resource_id(raw: str | None) -> str | None:
    if not raw:
        return None
    value = raw.strip()
    if value.startswith("@+id/"):
        return value[len("@+id/") :]
    if value.startswith("@id/"):
        return value[len("@id/") :]
    if value.startswith("@android:id/"):
        return "android:id/" + value[len("@android:id/") :]
    return value or None


def _full_resource_id(package_name: str, name: str) -> str:
    if ":" in name:
        return name
    if package_name and package_name != "unknown":
        return f"{package_name}:id/{name}"
    return name


def _add_candidate(
    out: list[StaticCandidate],
    *,
    role: ElementRole,
    source: str,
    value: str,
    score: float,
    resource_name: str | None = None,
    file_path: str | None = None,
    line_number: int | None = None,
    matched_pattern: str | None = None,
) -> None:
    if not value or score <= 0:
        return
    if resource_name and is_obfuscated_id(resource_name):
        score = max(0.0, score - 0.3)
    out.append(
        StaticCandidate(
            role=role,
            source=source,  # type: ignore[arg-type]
            value=value,
            resource_name=resource_name,
            file_path=file_path,
            line_number=line_number,
            score=round(min(1.0, score), 4),
            matched_pattern=matched_pattern,
        )
    )


def _scan_strings(manifest: IngestManifest) -> list[StaticCandidate]:
    out: list[StaticCandidate] = []
    for res_dir in manifest.res_dirs:
        res_root = Path(res_dir)
        if not res_root.is_dir():
            continue
        for values_dir in sorted(res_root.glob("values*")):
            strings_file = values_dir / "strings.xml"
            if not strings_file.is_file():
                continue
            with contextlib.suppress(ET.ParseError, OSError):
                root = ET.parse(strings_file).getroot()
                for element in root.findall("string"):
                    name = element.get("name") or ""
                    text = (element.text or "").strip()
                    if not text:
                        continue
                    role, score, pattern = best_role_for_text(text)
                    if name and _STRING_NAME_RE.match(name):
                        name_role, name_score, name_pattern = best_role_for_text(name)
                        if name_role is not None and name_score > score:
                            role, score, pattern = name_role, name_score, name_pattern
                    if role is None or score < 0.55:
                        continue
                    _add_candidate(
                        out,
                        role=role,
                        source="string",
                        value=text,
                        score=score,
                        resource_name=name or None,
                        file_path=str(strings_file),
                        matched_pattern=pattern,
                    )
    return out


def _scan_layouts(manifest: IngestManifest) -> list[StaticCandidate]:
    out: list[StaticCandidate] = []
    for res_dir in manifest.res_dirs:
        res_root = Path(res_dir)
        if not res_root.is_dir():
            continue
        layout_files = sorted(res_root.glob("layout*/*.xml"))
        for layout_file in layout_files:
            with contextlib.suppress(ET.ParseError, OSError):
                root = ET.parse(layout_file).getroot()
                for element in root.iter():
                    tag = element.tag.split("}")[-1].split(".")[-1]
                    id_name = _normalize_resource_id(_android_attr(element, "id"))
                    content_desc = _android_attr(element, "contentDescription")
                    hint = _android_attr(element, "hint")
                    text = _android_attr(element, "text")
                    resource_id = (
                        _full_resource_id(manifest.package_name, id_name) if id_name else None
                    )

                    if tag in EDITABLE_TAGS:
                        score = 0.65
                        pattern = None
                        for signal in (hint, content_desc, id_name):
                            if not signal:
                                continue
                            signal_score, signal_pattern = score_text(
                                signal, ElementRole.INPUT_PROMPT
                            )
                            if signal_score > score:
                                score, pattern = signal_score, signal_pattern
                        _add_candidate(
                            out,
                            role=ElementRole.INPUT_PROMPT,
                            source="layout_node",
                            value=resource_id or content_desc or hint or tag,
                            score=score,
                            resource_name=id_name,
                            file_path=str(layout_file),
                            matched_pattern=pattern,
                        )
                        continue

                    if tag in SCROLL_TAGS:
                        for signal in (id_name, content_desc):
                            if not signal:
                                continue
                            score, pattern = score_text(
                                signal, ElementRole.CONTAINER_MESSAGE_LIST
                            )
                            if score >= 0.5:
                                _add_candidate(
                                    out,
                                    role=ElementRole.CONTAINER_MESSAGE_LIST,
                                    source="layout_node",
                                    value=resource_id or signal,
                                    score=score,
                                    resource_name=id_name,
                                    file_path=str(layout_file),
                                    matched_pattern=pattern,
                                )
                        continue

                    if tag not in BUTTON_TAGS:
                        continue
                    for signal in (id_name, content_desc, text):
                        if not signal:
                            continue
                        role, score, pattern = best_role_for_text(signal)
                        if role is None or score < 0.55:
                            continue
                        _add_candidate(
                            out,
                            role=role,
                            source="layout_node",
                            value=resource_id or content_desc or text or signal,
                            score=score,
                            resource_name=id_name,
                            file_path=str(layout_file),
                            matched_pattern=pattern,
                        )
    return out


def _unescape_smali_string(value: str) -> str:
    return (
        value.replace('\\"', '"')
        .replace("\\n", "\n")
        .replace("\\t", "\t")
        .replace("\\\\", "\\")
    )


def _scan_smali(manifest: IngestManifest) -> list[StaticCandidate]:
    out: list[StaticCandidate] = []
    files_seen = 0
    for smali_dir in manifest.smali_dirs:
        root = Path(smali_dir)
        if not root.is_dir():
            continue
        for smali_file in root.rglob("*.smali"):
            if files_seen >= MAX_SMALI_FILES:
                return out
            files_seen += 1
            try:
                if smali_file.stat().st_size > MAX_SMALI_BYTES:
                    continue
                content = smali_file.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            lines = content.splitlines()
            for line_number, line in enumerate(lines, start=1):
                match = _SMALI_STRING_RE.search(line)
                if not match:
                    continue
                value = _unescape_smali_string(match.group(1)).strip()
                if len(value) < 2 or len(value) > 120:
                    continue
                role, score, pattern = best_role_for_text(value)
                if role is None or score < 0.6:
                    continue
                context = "\n".join(lines[max(0, line_number - 3) : line_number + 2])
                source = "test_tag" if _TEST_TAG_CONTEXT_RE.search(context) else "dex_string"
                _add_candidate(
                    out,
                    role=role,
                    source=source,
                    value=value,
                    score=score + (0.05 if source == "test_tag" else 0.0),
                    file_path=str(smali_file),
                    line_number=line_number,
                    matched_pattern=pattern,
                )
    return out


def _scan_js_assets(manifest: IngestManifest) -> list[StaticCandidate]:
    out: list[StaticCandidate] = []
    for asset_dir in manifest.asset_dirs:
        root = Path(asset_dir)
        if not root.is_dir():
            continue
        for asset_file in root.rglob("*"):
            if asset_file.suffix.lower() not in {".js", ".mjs", ".json"}:
                continue
            try:
                if asset_file.stat().st_size > MAX_JS_BYTES:
                    continue
                content = asset_file.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for match in _JS_ATTR_RE.finditer(content):
                value = match.group(1).strip()
                role, score, pattern = best_role_for_text(value)
                if role is None or score < 0.6:
                    continue
                _add_candidate(
                    out,
                    role=role,
                    source="test_tag",
                    value=value,
                    score=score,
                    file_path=str(asset_file),
                    matched_pattern=pattern,
                )
    return out

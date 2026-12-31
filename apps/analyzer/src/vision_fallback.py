"""Optional Set-of-Mark vision fallback for unresolved UI roles.

Calls an OpenAI-compatible vision endpoint (OpenProxy Gate 1 by default) with a
numbered screenshot and the parsed UI hierarchy, asking the model to map
semantic roles to node indices.
"""

from __future__ import annotations

import base64
import contextlib
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path

import httpx

from apps.analyzer.src.ui_prober import build_selector_candidates
from packages.core_schema.models.ui_candidate import StaticCandidates
from packages.core_schema.models.ui_snapshot import UISnapshot
from packages.core_schema.models.ui_taxonomy import ElementRole, SelectorCandidate

_ROLE_NAMES = [role.value for role in ElementRole]
_JSON_RE = re.compile(r"\{.*\}", re.S)


@dataclass
class VisionConfig:
    """Configuration for the optional vision fallback."""

    model: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    provider: str = "openproxy"
    min_confidence: float = 0.75
    timeout: float = 60.0


def vision_config_from_env() -> VisionConfig:
    """Build a VisionConfig from environment variables."""
    return VisionConfig(
        model=os.environ.get("GATEWAY_VISION_MODEL") or os.environ.get("OPENPROXY_VISION_MODEL"),
        base_url=os.environ.get("OPENPROXY_BASE_URL"),
        api_key=os.environ.get("OPENPROXY_API_KEY"),
        provider=os.environ.get("GATEWAY_VISION_PROVIDER", "openproxy"),
    )


def is_vision_available(config: VisionConfig | None = None) -> bool:
    """Return True when a vision model and endpoint are configured."""
    cfg = config or vision_config_from_env()
    return bool(cfg.model and cfg.base_url and cfg.api_key)


def resolve_with_vision(
    snapshot: UISnapshot,
    candidates: StaticCandidates,
    config: VisionConfig | None = None,
) -> dict[ElementRole, SelectorCandidate]:
    """Ask a vision model to map unresolved roles to snapshot nodes."""
    cfg = config or vision_config_from_env()
    if not is_vision_available(cfg):
        return {}
    if not snapshot.nodes:
        return {}

    content: list[dict] = [{"type": "text", "text": _build_prompt(snapshot, candidates)}]
    image_path = snapshot.screenshot_path
    if image_path and Path(image_path).is_file():
        marked = _render_set_of_mark(image_path, snapshot)
        data_url = _encode_image_data_url(marked or image_path)
        if data_url:
            content.append({"type": "image_url", "image_url": {"url": data_url}})

    messages = [
        {
            "role": "system",
            "content": (
                "You map Android UI elements to semantic roles for an AI-chat app. "
                "Reply with a single JSON object mapping role names to node indices."
            ),
        },
        {"role": "user", "content": content},
    ]
    try:
        text = _call_model(cfg, messages)
    except Exception:
        return {}

    mapping = _parse_mapping(text)
    results: dict[ElementRole, SelectorCandidate] = {}
    for role_name, node_index in mapping.items():
        try:
            role = ElementRole(role_name)
        except ValueError:
            continue
        if not isinstance(node_index, int) or node_index < 0 or node_index >= len(snapshot.nodes):
            continue
        node = snapshot.nodes[node_index]
        selectors = build_selector_candidates(
            node, snapshot.nodes, snapshot.screen_width, snapshot.screen_height, 0.7
        )
        if selectors:
            results[role] = selectors[0]
    return results


def _build_prompt(snapshot: UISnapshot, candidates: StaticCandidates) -> str:
    lines = [
        f"Package: {candidates.package_name}",
        f"UI framework: {candidates.ui_framework.value}",
        "Nodes (index, class, text, content-desc, resource-id, clickable, bounds):",
    ]
    for node in snapshot.nodes:
        lines.append(
            f"[{node.index}] class={node.class_name or ''} text={node.text or ''!r} "
            f"desc={node.content_desc or ''!r} id={node.resource_id or ''!r} "
            f"clickable={node.clickable} bounds={node.bounds}"
        )
    lines.append("")
    lines.append("Valid roles: " + ", ".join(_ROLE_NAMES))
    lines.append(
        "Return JSON like {\"INPUT_PROMPT\": 12, \"ACTION_SEND\": 15}. "
        "Only include roles you are confident about."
    )
    return "\n".join(lines)


def _call_model(config: VisionConfig, messages: list[dict]) -> str:
    if config.provider == "litellm":
        try:
            import litellm
        except ImportError:
            pass
        else:
            response = litellm.completion(
                model=config.model,
                messages=messages,
                api_base=config.base_url,
                api_key=config.api_key,
                temperature=0,
                max_tokens=800,
                timeout=config.timeout,
            )
            return str(response.choices[0].message.content or "")

    url = f"{(config.base_url or '').rstrip('/')}/chat/completions"
    response = httpx.post(
        url,
        headers={
            "Authorization": f"Bearer {config.api_key}",
            "Content-Type": "application/json",
        },
        json={
            "model": config.model,
            "messages": messages,
            "temperature": 0,
            "max_tokens": 800,
        },
        timeout=config.timeout,
    )
    response.raise_for_status()
    data = response.json()
    return str(data["choices"][0]["message"]["content"] or "")


def _parse_mapping(text: str) -> dict[str, int]:
    if not text:
        return {}
    match = _JSON_RE.search(text)
    if not match:
        return {}
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError:
        return {}
    if not isinstance(data, dict):
        return {}
    mapping: dict[str, int] = {}
    for key, value in data.items():
        if isinstance(value, bool):
            continue
        if isinstance(value, int):
            mapping[str(key)] = value
        elif isinstance(value, str) and value.strip().isdigit():
            mapping[str(key)] = int(value.strip())
    return mapping


def _render_set_of_mark(screenshot_path: str, snapshot: UISnapshot) -> str | None:
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return None
    try:
        image = Image.open(screenshot_path).convert("RGB")
    except OSError:
        return None
    draw = ImageDraw.Draw(image)
    for node in snapshot.nodes:
        if node.bounds is None:
            continue
        x1, y1, x2, y2 = node.bounds
        draw.rectangle([x1, y1, x2, y2], outline=(255, 64, 64), width=2)
        draw.text((x1 + 4, y1 + 4), str(node.index), fill=(255, 255, 0))
    out_path = str(Path(screenshot_path).with_name(Path(screenshot_path).stem + "_som.png"))
    with contextlib.suppress(OSError):
        image.save(out_path)
        return out_path
    return None


def _encode_image_data_url(path: str) -> str | None:
    try:
        data = Path(path).read_bytes()
    except OSError:
        return None
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:image/png;base64,{encoded}"

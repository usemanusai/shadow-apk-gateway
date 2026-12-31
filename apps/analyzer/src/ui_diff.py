"""Pure UIAutomator hierarchy parsing, snapshot diffing, and role promotion."""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field

from apps.extractor.src.ui_lexicon import best_role_for_text
from packages.core_schema.models.ui_snapshot import UINode
from packages.core_schema.models.ui_taxonomy import ElementRole

_BOUNDS_RE = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")
_EDITABLE_HINTS = ("EditText", "AutoCompleteTextView", "TextInputEditText")


class HierarchyParseError(Exception):
    """Raised when a UIAutomator XML dump cannot be parsed."""


def parse_hierarchy(
    xml: str,
    screen_width: int = 0,
    screen_height: int = 0,
) -> list[UINode]:
    """Parse a UIAutomator XML dump into a flat list of UINodes."""
    if not xml or not xml.strip():
        return []
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise HierarchyParseError(f"Invalid UI hierarchy XML: {exc}") from exc

    nodes: list[UINode] = []
    raw_bounds: list[tuple[int, int, int, int] | None] = []

    def walk(element: ET.Element, parent_index: int | None, depth: int) -> None:
        for child in list(element):
            if child.tag.split("}")[-1] != "node":
                walk(child, parent_index, depth)
                continue
            index = len(nodes)
            bounds = _parse_bounds(child.get("bounds"))
            class_name = child.get("class") or ""
            nodes.append(
                UINode(
                    index=index,
                    parent_index=parent_index,
                    depth=depth,
                    resource_id=child.get("resource-id") or None,
                    content_desc=child.get("content-desc") or None,
                    text=child.get("text") or None,
                    class_name=class_name or None,
                    clickable=child.get("clickable") == "true",
                    enabled=child.get("enabled", "true") == "true",
                    scrollable=child.get("scrollable") == "true",
                    editable=any(hint in class_name for hint in _EDITABLE_HINTS),
                    bounds=bounds,
                )
            )
            raw_bounds.append(bounds)
            walk(child, index, depth + 1)

    walk(root, None, 0)

    width = screen_width
    height = screen_height
    if width <= 0 or height <= 0:
        max_x = max((b[2] for b in raw_bounds if b), default=0)
        max_y = max((b[3] for b in raw_bounds if b), default=0)
        width = width if width > 0 else max(max_x, 1)
        height = height if height > 0 else max(max_y, 1)

    for node in nodes:
        if node.bounds is None:
            continue
        x1, y1, x2, y2 = node.bounds
        node.normalized_bounds = (
            round(x1 / width, 4),
            round(y1 / height, 4),
            round(x2 / width, 4),
            round(y2 / height, 4),
        )
    return nodes


def _parse_bounds(raw: str | None) -> tuple[int, int, int, int] | None:
    if not raw:
        return None
    match = _BOUNDS_RE.search(raw)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)), int(match.group(4)))


def node_center(node: UINode) -> tuple[int, int]:
    """Return the pixel center of a node (0, 0 when bounds are missing)."""
    if node.bounds is None:
        return (0, 0)
    x1, y1, x2, y2 = node.bounds
    return ((x1 + x2) // 2, (y1 + y2) // 2)


def normalized_center(node: UINode) -> tuple[float, float]:
    """Return the normalized center of a node."""
    if node.normalized_bounds is None:
        return (0.0, 0.0)
    x1, y1, x2, y2 = node.normalized_bounds
    return ((x1 + x2) / 2, (y1 + y2) / 2)


def _iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = (ix2 - ix1) * (iy2 - iy1)
    area_a = max(1, (ax2 - ax1) * (ay2 - ay1))
    area_b = max(1, (bx2 - bx1) * (by2 - by1))
    return inter / float(area_a + area_b - inter)


@dataclass
class SnapshotDiff:
    """Differences between two UI snapshots."""

    appeared: list[UINode] = field(default_factory=list)
    disappeared: list[UINode] = field(default_factory=list)
    appeared_clickable: list[UINode] = field(default_factory=list)
    enabled_transitions: list[UINode] = field(default_factory=list)
    text_mutations: list[tuple[UINode, str, str]] = field(default_factory=list)
    grew_text_nodes: list[UINode] = field(default_factory=list)
    shrank_text_nodes: list[UINode] = field(default_factory=list)


def _match_key(node: UINode) -> tuple:
    if node.resource_id:
        return ("id", node.resource_id, node.class_name or "")
    if node.normalized_bounds is not None:
        x1, y1, _, _ = node.normalized_bounds
        return ("geo", node.class_name or "", round(x1, 1), round(y1, 1))
    return ("text", node.class_name or "", node.text or "")


def _group_by_key(nodes: list[UINode]) -> dict[tuple, list[UINode]]:
    groups: dict[tuple, list[UINode]] = {}
    for node in nodes:
        groups.setdefault(_match_key(node), []).append(node)
    return groups


def diff_snapshots(before: list[UINode], after: list[UINode]) -> SnapshotDiff:
    """Compute a structural diff between two parsed snapshots.

    Nodes sharing the same match key (for example repeated RecyclerView rows
    with the same resource id) are paired one-to-one in document order instead
    of overwriting each other in a dictionary.
    """
    before_groups = _group_by_key(before)
    after_groups = _group_by_key(after)

    appeared: list[UINode] = []
    disappeared: list[UINode] = []
    enabled_transitions: list[UINode] = []
    text_mutations: list[tuple[UINode, str, str]] = []
    grew: list[UINode] = []
    shrank: list[UINode] = []

    for key, after_nodes in after_groups.items():
        before_nodes = before_groups.get(key, [])
        for index, node in enumerate(after_nodes):
            if index >= len(before_nodes):
                appeared.append(node)
                continue
            previous = before_nodes[index]
            if not previous.enabled and node.enabled:
                enabled_transitions.append(node)
            old_text = previous.text or ""
            new_text = node.text or ""
            if old_text == new_text:
                continue
            text_mutations.append((node, old_text, new_text))
            if len(new_text) > len(old_text):
                grew.append(node)
            elif len(new_text) < len(old_text):
                shrank.append(node)
        if len(before_nodes) > len(after_nodes):
            disappeared.extend(before_nodes[len(after_nodes) :])

    for key, before_nodes in before_groups.items():
        if key not in after_groups:
            disappeared.extend(before_nodes)

    appeared_clickable = [node for node in appeared if node.clickable]

    return SnapshotDiff(
        appeared=appeared,
        disappeared=disappeared,
        appeared_clickable=appeared_clickable,
        enabled_transitions=enabled_transitions,
        text_mutations=text_mutations,
        grew_text_nodes=grew,
        shrank_text_nodes=shrank,
    )


def scrollable_ancestor(node: UINode, nodes: list[UINode]) -> UINode | None:
    """Return the nearest scrollable ancestor of *node*, if any."""
    current = node
    seen: set[int] = set()
    while current.parent_index is not None and current.parent_index not in seen:
        seen.add(current.parent_index)
        if current.parent_index < 0 or current.parent_index >= len(nodes):
            return None
        parent = nodes[current.parent_index]
        if parent.scrollable:
            return parent
        current = parent
    return None


def promote_roles(
    diff: SnapshotDiff, before: list[UINode], after: list[UINode]
) -> dict[ElementRole, float]:
    """Promote observed UI changes into role confidence scores."""
    scores: dict[ElementRole, float] = {}

    def bump(role: ElementRole, score: float) -> None:
        if score > scores.get(role, 0.0):
            scores[role] = round(min(1.0, score), 4)

    def lexicon_role(node: UINode) -> tuple[ElementRole | None, float]:
        best_role: ElementRole | None = None
        best_score = 0.0
        for signal in (node.text, node.content_desc, node.resource_id):
            if not signal:
                continue
            role, score, _ = best_role_for_text(signal)
            if role is not None and score > best_score:
                best_role, best_score = role, score
        return best_role, best_score

    for node in diff.appeared_clickable:
        role, score = lexicon_role(node)
        if role is not None and score >= 0.6:
            bump(role, score)
        _, cy = normalized_center(node)
        if cy >= 0.6:
            bump(ElementRole.ACTION_SEND, 0.8)

    for node in diff.enabled_transitions:
        if not node.clickable:
            continue
        role, score = lexicon_role(node)
        if role is not None and score >= 0.6:
            bump(role, score)
        _, cy = normalized_center(node)
        if cy >= 0.6:
            bump(ElementRole.ACTION_SEND, 0.8)

    for gone in diff.disappeared:
        if not gone.clickable or gone.bounds is None:
            continue
        _, cy = normalized_center(gone)
        if cy < 0.6:
            continue
        for node in diff.appeared_clickable:
            if node.bounds is None:
                continue
            if _iou(gone.bounds, node.bounds) >= 0.3:
                bump(ElementRole.ACTION_STOP_GENERATION, 0.8)

    latest_response: UINode | None = None
    for node in diff.grew_text_nodes:
        ancestor = scrollable_ancestor(node, after)
        if ancestor is not None:
            bump(ElementRole.CONTAINER_LATEST_RESPONSE, 0.85)
            bump(ElementRole.CONTAINER_MESSAGE_LIST, 0.8)
            latest_response = node
        elif len(node.text or "") > 20:
            bump(ElementRole.CONTAINER_LATEST_RESPONSE, 0.7)
            latest_response = node

    for node in diff.appeared:
        text = node.text or ""
        if text and scrollable_ancestor(node, after) is not None:
            bump(ElementRole.CONTAINER_LATEST_RESPONSE, 0.8)
            bump(ElementRole.CONTAINER_MESSAGE_LIST, 0.8)
            latest_response = latest_response or node
        role, score = lexicon_role(node)
        if role is not None and score >= 0.6:
            bump(role, score)

    if latest_response is not None and latest_response.normalized_bounds is not None:
        response_bottom = latest_response.normalized_bounds[3]
        for node in diff.appeared_clickable:
            _, cy = normalized_center(node)
            if cy <= response_bottom:
                continue
            role, score = lexicon_role(node)
            if role in (ElementRole.ACTION_COPY_RESPONSE, ElementRole.ACTION_REGENERATE):
                bump(role, max(score, 0.85))

    return scores

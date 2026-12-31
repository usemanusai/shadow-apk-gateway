"""Selector resolver — ranked fallback chain over a parsed UI snapshot."""

from __future__ import annotations

import re
from dataclasses import dataclass

from packages.core_schema.models.skill_spec import RoleSelectors
from packages.core_schema.models.ui_snapshot import UINode, UISnapshot
from packages.core_schema.models.ui_taxonomy import ElementRole, SelectorCandidate, SelectorType

_XPATH_GLOBAL_RE = re.compile(r"^//([^\[\s]+)(?:\[@([\w-]+)=(.+)\])?$")
_XPATH_STEP_RE = re.compile(r"^node\[(\d+)\]$")


@dataclass
class ResolvedNode:
    """A node resolved from a selector chain."""

    node: UINode
    selector_type: SelectorType
    selector_value: str | list[float]
    fallback_depth: int


class SelectorResolver:
    """Resolves element roles against a snapshot using ranked selectors."""

    def resolve(
        self,
        snapshot: UISnapshot,
        role_selectors: RoleSelectors,
        *,
        role: ElementRole | None = None,
    ) -> ResolvedNode | None:
        """Return the first node matched by the role's selector chain.

        For ``CONTAINER_LATEST_RESPONSE`` the last matching node wins so that
        repeated message rows sharing a resource id resolve to the newest one.
        """
        for depth, selector in enumerate(role_selectors.selectors):
            node = self._match(snapshot, selector, role=role)
            if node is not None:
                return ResolvedNode(
                    node=node,
                    selector_type=selector.type,
                    selector_value=selector.value,
                    fallback_depth=depth,
                )
        return None

    def _match(
        self,
        snapshot: UISnapshot,
        selector: SelectorCandidate,
        *,
        role: ElementRole | None = None,
    ) -> UINode | None:
        value = selector.value
        last = role == ElementRole.CONTAINER_LATEST_RESPONSE
        if selector.type == SelectorType.RESOURCE_ID and isinstance(value, str):
            return self._match_resource_id(snapshot.nodes, value, last=last)
        if selector.type == SelectorType.CONTENT_DESC_REGEX and isinstance(value, str):
            return self._match_regex(snapshot.nodes, value, attr="content_desc", last=last)
        if selector.type == SelectorType.TEXT_REGEX and isinstance(value, str):
            return self._match_regex(snapshot.nodes, value, attr="text", last=last)
        if selector.type == SelectorType.STRUCTURAL_XPATH and isinstance(value, str):
            return self._match_xpath(snapshot.nodes, value)
        if selector.type == SelectorType.NORMALIZED_BOUNDS and isinstance(value, list):
            return self._match_bounds(snapshot.nodes, value)
        return None

    def _match_resource_id(
        self, nodes: list[UINode], value: str, *, last: bool = False
    ) -> UINode | None:
        ordered = reversed(nodes) if last else nodes
        for node in ordered:
            if not node.resource_id:
                continue
            if node.resource_id == value:
                return node
            if node.resource_id.endswith(f":id/{value}") or node.resource_id.endswith(f"/{value}"):
                return node
        return None

    def _match_regex(
        self, nodes: list[UINode], pattern: str, *, attr: str, last: bool = False
    ) -> UINode | None:
        try:
            regex = re.compile(pattern, re.IGNORECASE)
        except re.error:
            return None
        ordered = reversed(nodes) if last else nodes
        for node in ordered:
            text = getattr(node, attr)
            if text and regex.search(text):
                return node
        return None

    def _match_bounds(self, nodes: list[UINode], value: list[float]) -> UINode | None:
        if len(value) < 2:
            return None
        target_x, target_y = float(value[0]), float(value[1])
        best: UINode | None = None
        best_distance = 0.08
        for node in nodes:
            if node.normalized_bounds is None:
                continue
            x1, y1, x2, y2 = node.normalized_bounds
            cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
            distance = ((cx - target_x) ** 2 + (cy - target_y) ** 2) ** 0.5
            if distance < best_distance:
                best, best_distance = node, distance
        return best

    def _match_xpath(self, nodes: list[UINode], xpath: str) -> UINode | None:
        xpath = xpath.strip()
        if not xpath:
            return None
        if xpath.startswith("//"):
            match = _XPATH_GLOBAL_RE.match(xpath)
            if not match:
                return None
            class_name, attr, raw_value = match.group(1), match.group(2), match.group(3)
            expected = _unquote(raw_value) if raw_value is not None else None
            for node in nodes:
                if class_name != "*" and (node.class_name or "").split(".")[-1] != class_name:
                    continue
                if attr is None:
                    return node
                if _node_attr(node, attr) == expected:
                    return node
            return None
        if xpath.startswith("/"):
            segments = [segment for segment in xpath.split("/") if segment]
            roots = [node for node in nodes if node.parent_index is None]
            if not roots or not segments:
                return None
            first = _XPATH_STEP_RE.match(segments[0])
            if not first:
                return None
            root_position = int(first.group(1))
            if root_position < 1 or root_position > len(roots):
                return None
            current = roots[root_position - 1]
            for segment in segments[1:]:
                step = _XPATH_STEP_RE.match(segment)
                if not step:
                    return None
                position = int(step.group(1))
                children = [node for node in nodes if node.parent_index == current.index]
                if position < 1 or position > len(children):
                    return None
                current = children[position - 1]
            return current
        return None


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def _node_attr(node: UINode, attr: str) -> str | None:
    mapping = {
        "resource-id": node.resource_id,
        "content-desc": node.content_desc,
        "text": node.text,
        "class": node.class_name,
        "clickable": str(node.clickable).lower(),
        "enabled": str(node.enabled).lower(),
        "scrollable": str(node.scrollable).lower(),
    }
    return mapping.get(attr)

"""Response extractor — clipboard-first, DOM fallback, scroll-stitch fallback."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable

from apps.analyzer.src.ui_device import DeviceError, UIDevice
from apps.analyzer.src.ui_diff import node_center, parse_hierarchy
from apps.runtime.src.selector_resolver import SelectorResolver
from packages.core_schema.models.skill_spec import SkillSpec
from packages.core_schema.models.ui_snapshot import UINode, UISnapshot
from packages.core_schema.models.ui_taxonomy import ElementRole

CLIPBOARD_POLL_INTERVAL_S = 0.15
CLIPBOARD_TIMEOUT_S = 1.5
SCROLL_STITCH_STEPS = 3


class ResponseExtractor:
    """Extracts the final assistant response from a live snapshot."""

    def __init__(
        self,
        device: UIDevice,
        skill: SkillSpec,
        *,
        resolver: SelectorResolver | None = None,
        sleep: Callable[[float], Awaitable[None]] | None = None,
        clock: Callable[[], float] | None = None,
    ):
        self.device = device
        self.skill = skill
        self.resolver = resolver or SelectorResolver()
        self._sleep = sleep or asyncio.sleep
        self._clock = clock or time.monotonic

    async def extract(
        self,
        snapshot: UISnapshot,
        *,
        allow_clipboard: bool = True,
    ) -> tuple[str, str]:
        """Return ``(text, method)`` for the latest assistant response."""
        profile = self.skill.wait_profile.response_extraction
        if allow_clipboard and profile.prefer_clipboard_copy:
            text = await self._try_clipboard(snapshot)
            if text:
                return text, "clipboard_copy"
        text = self._dom_text(snapshot)
        if text:
            return text, "dom_text"
        if profile.fallback_scroll_stitch:
            text = await self._scroll_stitch()
            if text:
                return text, "scroll_stitch"
        return "", "none"

    async def _try_clipboard(self, snapshot: UISnapshot) -> str:
        role_selectors = self.skill.selectors.get(ElementRole.ACTION_COPY_RESPONSE)
        if role_selectors is None:
            return ""
        resolved = self.resolver.resolve(
            snapshot, role_selectors, role=ElementRole.ACTION_COPY_RESPONSE
        )
        if resolved is None:
            return ""
        sentinel = f"__APK2SKILL_SENTINEL_{uuid.uuid4().hex}__"
        try:
            self.device.set_clipboard(sentinel)
        except DeviceError:
            return ""
        if self.device.get_clipboard() != sentinel:
            return ""
        x, y = node_center(resolved.node)
        self.device.tap(x, y)
        deadline = self._clock() + CLIPBOARD_TIMEOUT_S
        while self._clock() <= deadline:
            await self._sleep(CLIPBOARD_POLL_INTERVAL_S)
            value = self.device.get_clipboard()
            if value and value != sentinel and not value.startswith(sentinel):
                return value
        return ""

    def _dom_text(self, snapshot: UISnapshot) -> str:
        role_selectors = self.skill.selectors.get(ElementRole.CONTAINER_LATEST_RESPONSE)
        if role_selectors is None:
            return ""
        resolved = self.resolver.resolve(
            snapshot, role_selectors, role=ElementRole.CONTAINER_LATEST_RESPONSE
        )
        if resolved is None:
            return ""
        text = (resolved.node.text or "").strip()
        if text:
            return text
        return self._subtree_text(resolved.node, snapshot.nodes)

    def _subtree_text(self, node: UINode, nodes: list[UINode]) -> str:
        parts: list[str] = []
        for candidate in nodes:
            if candidate.text and _is_descendant(candidate, node, nodes):
                parts.append(candidate.text.strip())
        return "\n".join(part for part in parts if part)

    async def _scroll_stitch(self) -> str:
        role_selectors = self.skill.selectors.get(ElementRole.CONTAINER_MESSAGE_LIST)
        if role_selectors is None:
            return ""
        snapshot = await self._snapshot()
        resolved = self.resolver.resolve(
            snapshot, role_selectors, role=ElementRole.CONTAINER_MESSAGE_LIST
        )
        if resolved is None or resolved.node.bounds is None:
            return ""
        x1, y1, x2, y2 = resolved.node.bounds
        cx = (x1 + x2) // 2
        chunks: list[str] = []
        for _ in range(SCROLL_STITCH_STEPS):
            self.device.swipe(cx, y2 - 50, cx, y1 + 50, 300)
            await self._sleep(0.3)
            snap = await self._snapshot()
            text = self._dom_text(snap)
            if text:
                chunks.append(text)
        return stitch_chunks(chunks)

    async def _snapshot(self) -> UISnapshot:
        xml = self.device.dump_hierarchy()
        width, height = self.device.screen_size()
        nodes = parse_hierarchy(xml, width, height)
        return UISnapshot(
            snapshot_id=uuid.uuid4().hex,
            timestamp_ms=int(time.time() * 1000),
            activity=self.device.current_activity(),
            screen_width=width,
            screen_height=height,
            nodes=nodes,
        )


def _is_descendant(candidate: UINode, ancestor: UINode, nodes: list[UINode]) -> bool:
    current = candidate
    seen: set[int] = set()
    while current.parent_index is not None and current.index not in seen:
        seen.add(current.index)
        if current.parent_index == ancestor.index:
            return True
        if current.parent_index < 0 or current.parent_index >= len(nodes):
            return False
        current = nodes[current.parent_index]
    return False


def stitch_chunks(chunks: list[str]) -> str:
    """Stitch scroll chunks together, removing suffix/prefix overlap."""
    result = ""
    for chunk in chunks:
        chunk = chunk.strip()
        if not chunk:
            continue
        if not result:
            result = chunk
            continue
        if chunk in result:
            continue
        overlap = 0
        max_overlap = min(len(result), len(chunk))
        for size in range(max_overlap, 19, -1):
            if result.endswith(chunk[:size]):
                overlap = size
                break
        if overlap:
            result += chunk[overlap:]
        else:
            result += "\n" + chunk
    return result

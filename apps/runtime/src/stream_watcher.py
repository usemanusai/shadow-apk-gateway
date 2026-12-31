"""Stream watcher — detects streaming deltas and completion signals A-E."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass

from apps.analyzer.src.ui_device import UIDevice
from apps.analyzer.src.ui_diff import parse_hierarchy
from apps.runtime.src.extractor import ResponseExtractor
from apps.runtime.src.selector_resolver import SelectorResolver
from apps.runtime.src.state_machine import StateMachine
from packages.core_schema.models.skill_spec import SkillSpec
from packages.core_schema.models.ui_snapshot import UISnapshot
from packages.core_schema.models.ui_taxonomy import AppState, ElementRole


@dataclass
class StreamEvent:
    """One event emitted while watching a generation stream."""

    type: str  # delta | complete | timeout | error
    text: str = ""
    delta: str = ""
    finish_reason: str | None = None
    response: str | None = None
    extraction_method: str | None = None
    elapsed_ms: int = 0


class StreamWatcher:
    """Polls the UI while a response streams and yields delta/complete events."""

    def __init__(
        self,
        device: UIDevice,
        skill: SkillSpec,
        *,
        resolver: SelectorResolver | None = None,
        state_machine: StateMachine | None = None,
        extractor: ResponseExtractor | None = None,
        sleep: Callable[[float], Awaitable[None]] | None = None,
        clock: Callable[[], float] | None = None,
    ):
        self.device = device
        self.skill = skill
        self.resolver = resolver or SelectorResolver()
        self.state_machine = state_machine or StateMachine(skill, self.resolver)
        self._sleep = sleep or asyncio.sleep
        self._clock = clock or time.monotonic
        self.extractor = extractor or ResponseExtractor(
            device, skill, resolver=self.resolver, sleep=self._sleep, clock=self._clock
        )

    async def watch(
        self,
        prompt_sent_at: float | None = None,
        timeout_ms: int | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """Yield delta events and a final complete/timeout/error event."""
        profile = self.skill.wait_profile
        poll_s = profile.poll_interval_ms / 1000
        ttft_timeout_s = profile.ttft_timeout_ms / 1000
        max_timeout_s = (
            timeout_ms / 1000 if timeout_ms else profile.max_generation_timeout_ms / 1000
        )
        stability_s = profile.text_stability_window_ms / 1000

        start = prompt_sent_at if prompt_sent_at is not None else self._clock()
        previous_text = ""
        last_change = start
        stop_seen = False
        post_action_seen = False

        while True:
            snapshot = await self._snapshot()
            state = self.state_machine.detect(snapshot)
            now = self._clock()
            elapsed_ms = int((now - start) * 1000)

            latest = self._resolve(snapshot, ElementRole.CONTAINER_LATEST_RESPONSE)
            text = (latest.node.text or "") if latest is not None else ""
            if text and text != previous_text:
                delta = (
                    text[len(previous_text) :]
                    if text.startswith(previous_text)
                    else text
                )
                previous_text = text
                last_change = now
                yield StreamEvent(
                    type="delta", text=text, delta=delta, elapsed_ms=elapsed_ms
                )

            stop_present = self._resolve(snapshot, ElementRole.ACTION_STOP_GENERATION) is not None
            if stop_present:
                stop_seen = True
            post_action = (
                self._resolve(snapshot, ElementRole.ACTION_COPY_RESPONSE) is not None
                or self._resolve(snapshot, ElementRole.ACTION_REGENERATE) is not None
            )
            if post_action:
                post_action_seen = True

            if state == AppState.ERROR_RATE_LIMITED:
                yield StreamEvent(
                    type="error",
                    text=previous_text,
                    response=previous_text,
                    finish_reason="error",
                    extraction_method="dom_text" if previous_text else "none",
                    elapsed_ms=elapsed_ms,
                )
                return

            stable_for_s = now - last_change
            completed = False
            if not stop_present:
                if stop_seen and (previous_text or state == AppState.IDLE_ACTIVE_CHAT):
                    completed = True
                if post_action_seen:
                    completed = True
                if previous_text and stable_for_s >= stability_s:
                    completed = True
                if state == AppState.IDLE_ACTIVE_CHAT and (stop_seen or previous_text):
                    completed = True

            if completed:
                response, method = await self.extractor.extract(snapshot)
                if not response:
                    response, method = previous_text, "dom_text" if previous_text else "none"
                yield StreamEvent(
                    type="complete",
                    text=previous_text,
                    response=response,
                    finish_reason="stop",
                    extraction_method=method,
                    elapsed_ms=elapsed_ms,
                )
                return

            if not previous_text and not stop_seen and (now - start) >= ttft_timeout_s:
                yield StreamEvent(
                    type="timeout",
                    text="",
                    response="",
                    finish_reason="timeout",
                    extraction_method="none",
                    elapsed_ms=elapsed_ms,
                )
                return

            if (now - start) >= max_timeout_s:
                response, method = await self.extractor.extract(snapshot)
                if not response:
                    response, method = previous_text, "dom_text" if previous_text else "none"
                yield StreamEvent(
                    type="timeout",
                    text=previous_text,
                    response=response,
                    finish_reason="timeout",
                    extraction_method=method,
                    elapsed_ms=elapsed_ms,
                )
                return

            await self._sleep(poll_s)

    def _resolve(self, snapshot: UISnapshot, role: ElementRole):
        role_selectors = self.skill.selectors.get(role)
        if role_selectors is None:
            return None
        return self.resolver.resolve(snapshot, role_selectors, role=role)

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

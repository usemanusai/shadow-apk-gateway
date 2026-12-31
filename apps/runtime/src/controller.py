"""Skill controller — high-level runtime operations over a compiled skill."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path

from apps.analyzer.src.ui_device import DeviceError, UIDevice
from apps.analyzer.src.ui_diff import node_center, parse_hierarchy
from apps.runtime.src.device_pool import DevicePool
from apps.runtime.src.extractor import ResponseExtractor
from apps.runtime.src.selector_resolver import ResolvedNode, SelectorResolver
from apps.runtime.src.state_machine import StateMachine
from apps.runtime.src.stream_watcher import StreamWatcher
from packages.core_schema.models.skill_spec import SkillSpec
from packages.core_schema.models.ui_snapshot import UISnapshot
from packages.core_schema.models.ui_taxonomy import AppState, ElementRole


class SkillRuntimeError(Exception):
    """Raised when a runtime operation cannot be completed."""


class AuthRequiredError(SkillRuntimeError):
    """Raised when the app requires manual authentication."""


class SkillController:
    """Drives an AI-chat app using a compiled SkillSpec."""

    def __init__(
        self,
        skill: SkillSpec,
        device_pool: DevicePool,
        *,
        serial: str | None = None,
        sleep: Callable[[float], Awaitable[None]] | None = None,
        clock: Callable[[], float] | None = None,
    ):
        self.skill = skill
        self.pool = device_pool
        self.serial = serial
        self._resolver = SelectorResolver()
        self._state_machine = StateMachine(skill, self._resolver)
        self._sleep = sleep or asyncio.sleep
        self._clock = clock or time.monotonic

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    async def get_state(self) -> dict:
        """Return the current AppState and foreground package."""
        async with self._lock():
            device = self._device()
            snapshot = await self._snapshot(device)
            state = self._state_machine.detect(snapshot)
            activity = snapshot.activity
            foreground_package = (
                activity.split("/", 1)[0] if activity and "/" in activity else None
            )
            return {
                "skill_id": self.skill.frontmatter.skill_id,
                "state": state.value,
                "foreground_package": foreground_package,
                "activity": activity,
                "active_model": None,
            }

    async def new_chat(self) -> dict:
        """Start a fresh chat session."""
        async with self._lock():
            device = self._device()
            snapshot = await self._ensure_ready(device)
            snapshot = await self._new_chat_unlocked(device, snapshot)
            state = self._state_machine.detect(snapshot)
            return {"status": "ok", "state": state.value}

    async def send_prompt(
        self,
        prompt: str,
        *,
        new_session: bool = False,
        model: str | None = None,
        timeout_sec: int = 180,
    ) -> dict:
        """Send a prompt and return the final response."""
        final: dict = {
            "type": "complete",
            "response": "",
            "finish_reason": "error",
            "extraction_method": "none",
            "duration_ms": 0,
        }
        async for event in self.send_prompt_stream(
            prompt, new_session=new_session, model=model, timeout_sec=timeout_sec
        ):
            if event.get("type") == "complete":
                final = event
        return final

    async def send_prompt_stream(
        self,
        prompt: str,
        *,
        new_session: bool = False,
        model: str | None = None,
        timeout_sec: int = 180,
    ) -> AsyncIterator[dict]:
        """Send a prompt and yield delta events followed by a complete event."""
        async with self._lock():
            device = self._device()
            snapshot = await self._ensure_ready(device)
            if new_session:
                snapshot = await self._new_chat_unlocked(device, snapshot)
            if model:
                snapshot = await self._select_model_unlocked(device, snapshot, model)

            input_resolved = self._resolve(snapshot, ElementRole.INPUT_PROMPT)
            if input_resolved is None:
                raise SkillRuntimeError("INPUT_PROMPT not found in the current UI")
            self._tap(device, input_resolved.node)
            await self._sleep(0.2)
            try:
                device.set_clipboard(prompt)
                device.press("KEYCODE_PASTE")
            except DeviceError:
                device.input_text(prompt)
            await self._sleep(0.2)

            snapshot = await self._snapshot(device)
            send_resolved = self._resolve(snapshot, ElementRole.ACTION_SEND)
            if send_resolved is None:
                raise SkillRuntimeError("ACTION_SEND not found after composing the prompt")
            self._tap(device, send_resolved.node)

            started = self._clock()
            watcher = StreamWatcher(
                device,
                self.skill,
                resolver=self._resolver,
                state_machine=self._state_machine,
                extractor=self._extractor(device),
                sleep=self._sleep,
                clock=self._clock,
            )
            async for event in watcher.watch(
                prompt_sent_at=started, timeout_ms=timeout_sec * 1000
            ):
                elapsed_ms = int((self._clock() - started) * 1000)
                if event.type == "delta":
                    yield {"type": "delta", "delta": event.delta, "text": event.text}
                elif event.type == "complete":
                    yield {
                        "type": "complete",
                        "response": event.response or "",
                        "finish_reason": event.finish_reason or "stop",
                        "extraction_method": event.extraction_method or "none",
                        "duration_ms": elapsed_ms,
                    }
                elif event.type == "timeout":
                    yield {
                        "type": "complete",
                        "response": event.response or "",
                        "finish_reason": "timeout",
                        "extraction_method": event.extraction_method or "none",
                        "duration_ms": elapsed_ms,
                    }
                else:
                    yield {
                        "type": "complete",
                        "response": event.response or "",
                        "finish_reason": "error",
                        "extraction_method": event.extraction_method or "none",
                        "duration_ms": elapsed_ms,
                    }

    async def stop_generation(self) -> dict:
        """Interrupt an in-flight generation."""
        async with self._lock():
            device = self._device()
            snapshot = await self._snapshot(device)
            resolved = self._resolve(snapshot, ElementRole.ACTION_STOP_GENERATION)
            if resolved is None:
                return {"status": "not_streaming", "partial_response": ""}
            self._tap(device, resolved.node)
            await self._sleep(self.skill.wait_profile.post_stop_settle_ms / 1000)
            snapshot = await self._snapshot(device)
            text, method = await self._extractor(device).extract(snapshot)
            return {
                "status": "stopped",
                "partial_response": text,
                "extraction_method": method,
            }

    async def get_latest_response(self) -> dict:
        """Extract the latest assistant response from the current screen."""
        async with self._lock():
            device = self._device()
            snapshot = await self._snapshot(device)
            text, method = await self._extractor(device).extract(snapshot)
            return {"response": text, "extraction_method": method}

    async def select_model(self, model_query: str) -> dict:
        """Open the model picker and select the model matching *model_query*."""
        async with self._lock():
            device = self._device()
            snapshot = await self._ensure_ready(device)
            await self._select_model_unlocked(device, snapshot, model_query)
            return {"status": "ok", "selected_model": model_query}

    async def attach_file(self, local_file_path: str) -> dict:
        """Push a file to the device and tap the attach-media control."""
        async with self._lock():
            device = self._device()
            snapshot = await self._ensure_ready(device)
            resolved = self._resolve(snapshot, ElementRole.ACTION_ATTACH_MEDIA)
            if resolved is None:
                raise SkillRuntimeError("ACTION_ATTACH_MEDIA not found in the current UI")
            source = Path(local_file_path)
            if not source.is_file():
                raise SkillRuntimeError(f"File not found: {local_file_path}")
            remote_path = f"/sdcard/Download/{source.name}"
            device.push_file(str(source), remote_path)
            self._tap(device, resolved.node)
            await self._sleep(0.5)
            return {"status": "ok", "remote_path": remote_path}

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _device(self) -> UIDevice:
        return self.pool.get_device(self.serial)

    def _lock(self) -> asyncio.Lock:
        return self.pool.lock(self.serial)

    def _extractor(self, device: UIDevice) -> ResponseExtractor:
        return ResponseExtractor(
            device,
            self.skill,
            resolver=self._resolver,
            sleep=self._sleep,
            clock=self._clock,
        )

    def _resolve(self, snapshot: UISnapshot, role: ElementRole) -> ResolvedNode | None:
        role_selectors = self.skill.selectors.get(role)
        if role_selectors is None:
            return None
        return self._resolver.resolve(snapshot, role_selectors, role=role)

    def _tap(self, device: UIDevice, node) -> None:
        x, y = node_center(node)
        device.tap(x, y)

    async def _snapshot(self, device: UIDevice) -> UISnapshot:
        xml = device.dump_hierarchy()
        width, height = device.screen_size()
        nodes = parse_hierarchy(xml, width, height)
        return UISnapshot(
            snapshot_id=uuid.uuid4().hex,
            timestamp_ms=int(time.time() * 1000),
            activity=device.current_activity(),
            screen_width=width,
            screen_height=height,
            nodes=nodes,
        )

    async def _ensure_ready(self, device: UIDevice) -> UISnapshot:
        snapshot = await self._snapshot(device)
        state = self._state_machine.detect(snapshot)
        if state == AppState.UNINITIALIZED:
            device.start_app(
                self.skill.frontmatter.package_name,
                self.skill.frontmatter.launcher_activity,
            )
            await self._sleep(1.0)
            snapshot = await self._snapshot(device)
            state = self._state_machine.detect(snapshot)
        if state == AppState.AUTH_REQUIRED:
            raise AuthRequiredError(
                "App requires authentication. Complete login manually on the device and retry."
            )
        if state == AppState.MODAL_BLOCKED:
            for _ in range(2):
                resolved = self._resolve(snapshot, ElementRole.ACTION_DISMISS_MODAL)
                if resolved is None:
                    break
                self._tap(device, resolved.node)
                await self._sleep(0.3)
                snapshot = await self._snapshot(device)
                state = self._state_machine.detect(snapshot)
                if state == AppState.AUTH_REQUIRED:
                    raise AuthRequiredError(
                        "App requires authentication. Complete login manually on the "
                        "device and retry."
                    )
                if state != AppState.MODAL_BLOCKED:
                    break
        return snapshot

    async def _new_chat_unlocked(self, device: UIDevice, snapshot: UISnapshot) -> UISnapshot:
        resolved = self._resolve(snapshot, ElementRole.ACTION_NEW_CHAT)
        if resolved is None:
            raise SkillRuntimeError("ACTION_NEW_CHAT not found in the current UI")
        self._tap(device, resolved.node)
        await self._sleep(0.5)
        return await self._snapshot(device)

    async def _select_model_unlocked(
        self, device: UIDevice, snapshot: UISnapshot, model_query: str
    ) -> UISnapshot:
        resolved = self._resolve(snapshot, ElementRole.ACTION_MODEL_SELECTOR)
        if resolved is None:
            raise SkillRuntimeError("ACTION_MODEL_SELECTOR not found in the current UI")
        self._tap(device, resolved.node)
        await self._sleep(0.5)
        picker = await self._snapshot(device)
        query = model_query.strip().lower()
        target = None
        for node in picker.nodes:
            if not node.clickable:
                continue
            for signal in (node.text, node.content_desc):
                if signal and query in signal.lower():
                    target = node
                    break
            if target is not None:
                break
        if target is None:
            raise SkillRuntimeError(f"Model option matching '{model_query}' not found")
        self._tap(device, target)
        await self._sleep(0.5)
        return await self._snapshot(device)

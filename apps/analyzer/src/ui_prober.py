"""Dynamic UI prober — Probes 1-6 against a live AI-chat app."""

from __future__ import annotations

import asyncio
import contextlib
import re
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path

from apps.analyzer.src.ui_device import UIDevice
from apps.analyzer.src.ui_diff import (
    diff_snapshots,
    node_center,
    normalized_center,
    parse_hierarchy,
    promote_roles,
    scrollable_ancestor,
)
from apps.extractor.src.ui_lexicon import is_obfuscated_id, score_text
from packages.core_schema.models.ingest_manifest import IngestManifest
from packages.core_schema.models.ui_candidate import StaticCandidates
from packages.core_schema.models.ui_snapshot import DynamicFindings, UINode, UISnapshot
from packages.core_schema.models.ui_taxonomy import (
    ElementRole,
    SelectorCandidate,
    SelectorType,
)

REQUIRED_ROLES = (
    ElementRole.INPUT_PROMPT,
    ElementRole.ACTION_SEND,
    ElementRole.CONTAINER_LATEST_RESPONSE,
)


@dataclass
class ProbeConfig:
    """Timing and prompt configuration for the dynamic prober."""

    poll_interval_ms: int = 250
    idle_timeout_ms: int = 15000
    ttft_timeout_ms: int = 15000
    max_generation_timeout_ms: int = 60000
    stability_window_ms: int = 1500
    stop_verify_wait_ms: int = 1500
    copy_verify_timeout_ms: int = 1500
    prompt_text: str = "Reply with a numbered list from 1 to 15 and nothing else."
    long_prompt_text: str = "Write a detailed 400 word essay about the history of computing."
    max_snapshots: int = 200


class UIProber:
    """Drives an AI-chat app through Probes 1-6 and records role selectors."""

    def __init__(
        self,
        device: UIDevice,
        config: ProbeConfig | None = None,
        *,
        sleep: Callable[[float], Awaitable[None]] | None = None,
        clock: Callable[[], float] | None = None,
    ):
        self.device = device
        self.config = config or ProbeConfig()
        self._sleep = sleep or asyncio.sleep
        self._clock = clock or time.monotonic
        self._snapshots_saved = 0
        self._xml_by_snapshot: dict[str, str] = {}

    async def run(
        self,
        manifest: IngestManifest,
        static_candidates: StaticCandidates,
        output_dir: str | Path,
        apk_path: str | None = None,
    ) -> DynamicFindings:
        """Execute Probes 1-6 and return the collected findings."""
        out_dir = Path(output_dir)
        snap_dir = out_dir / "ui_snapshots"
        snap_dir.mkdir(parents=True, exist_ok=True)
        findings = DynamicFindings(package_name=manifest.package_name)

        install_paths = self._install_paths(manifest, apk_path)
        if install_paths:
            self.device.install_apks(install_paths)
        self.device.start_app(manifest.package_name, manifest.launcher_activity)
        await self._wait_idle()

        idle = await self._snapshot(snap_dir, "01_idle")
        findings.probes_run.append("probe_1_idle")

        if self._lexicon_find(idle.nodes, ElementRole.GATE_AUTH_REQUIRED)[0] is not None:
            findings.observed_states.append("AUTH_REQUIRED")
            findings.needs_human = True
            findings.notes.append("App requires authentication; complete login manually.")
            self._save_findings(out_dir, findings)
            return findings

        dismiss_node = self._lexicon_find(idle.nodes, ElementRole.ACTION_DISMISS_MODAL)[0]
        if dismiss_node is not None:
            findings.observed_states.append("MODAL_BLOCKED")
            self._tap_node(dismiss_node)
            await self._sleep(self.config.poll_interval_ms / 1000)
            idle = await self._snapshot(snap_dir, "01b_after_dismiss")

        input_node = self._find_input(idle.nodes)
        if input_node is None:
            input_node = self._find_from_static(
                idle.nodes, static_candidates, ElementRole.INPUT_PROMPT
            )
        if input_node is not None:
            self._record_role(findings, ElementRole.INPUT_PROMPT, input_node, idle, 0.9)

        for role in (
            ElementRole.ACTION_NEW_CHAT,
            ElementRole.ACTION_OPEN_SIDEBAR,
            ElementRole.ACTION_MODEL_SELECTOR,
            ElementRole.ACTION_ATTACH_MEDIA,
            ElementRole.ACTION_VOICE_MODE,
        ):
            node, score = self._lexicon_find(idle.nodes, role)
            if node is not None and score >= 0.6:
                self._record_role(findings, role, node, idle, score)

        scrollable = next((n for n in idle.nodes if n.scrollable), None)
        if scrollable is not None:
            self._record_role(findings, ElementRole.CONTAINER_MESSAGE_LIST, scrollable, idle, 0.7)

        if input_node is None:
            findings.notes.append("INPUT_PROMPT not found in idle state")
            self._save_findings(out_dir, findings)
            return findings

        # Probe 2 — composing
        self._tap_node(input_node)
        await self._sleep(self.config.poll_interval_ms / 1000)
        self._paste_text(self.config.prompt_text)
        await self._sleep(self.config.poll_interval_ms / 1000)
        composing = await self._snapshot(snap_dir, "02_composing")
        findings.probes_run.append("probe_2_composing")
        composing_input = self._find_input(composing.nodes)
        if composing_input is None or not (composing_input.text or "").strip():
            findings.notes.append("Prompt injection failed: input is empty after paste")
            self._save_findings(out_dir, findings)
            return findings
        diff = diff_snapshots(idle.nodes, composing.nodes)
        promoted = promote_roles(diff, idle.nodes, composing.nodes)
        send_node = self._pick_node(composing.nodes, ElementRole.ACTION_SEND, promoted, diff)
        if send_node is not None:
            self._record_role(
                findings,
                ElementRole.ACTION_SEND,
                send_node,
                composing,
                promoted.get(ElementRole.ACTION_SEND, 0.8),
            )
        if send_node is None:
            findings.notes.append("ACTION_SEND not found after composing")
            self._save_findings(out_dir, findings)
            return findings

        # Probe 3 — streaming & stop
        self._tap_node(send_node)
        findings.probes_run.append("probe_3_streaming")
        streaming_started = self._clock()
        ttft_ms: int | None = None
        last_text = ""
        last_change = self._clock()
        streaming_snapshot: UISnapshot | None = None
        completed_snapshot: UISnapshot | None = None
        generation_ms: int | None = None
        auth_required = False
        while True:
            await self._sleep(self.config.poll_interval_ms / 1000)
            snap = await self._snapshot(snap_dir, "03_streaming", save=False)
            now = self._clock()
            if self._lexicon_find(snap.nodes, ElementRole.GATE_AUTH_REQUIRED)[0] is not None:
                findings.observed_states.append("AUTH_REQUIRED")
                findings.needs_human = True
                findings.notes.append("App requires authentication after sending prompt")
                auth_required = True
                break
            latest = self._find_latest_response(snap.nodes)
            current_text = (latest.text or "") if latest is not None else ""
            if current_text and current_text != last_text:
                if ttft_ms is None:
                    ttft_ms = int((now - streaming_started) * 1000)
                last_text = current_text
                last_change = now
                if streaming_snapshot is None:
                    streaming_snapshot = snap
                    self._save_snapshot(snap_dir, "03_streaming", snap)
            stop_node = self._lexicon_find(snap.nodes, ElementRole.ACTION_STOP_GENERATION)[0]
            if stop_node is not None:
                if streaming_snapshot is None:
                    streaming_snapshot = snap
                    self._save_snapshot(snap_dir, "03_streaming", snap)
                self._record_role(
                    findings, ElementRole.ACTION_STOP_GENERATION, stop_node, snap, 0.85
                )
            if latest is not None and scrollable_ancestor(latest, snap.nodes) is not None:
                self._record_role(
                    findings, ElementRole.CONTAINER_LATEST_RESPONSE, latest, snap, 0.85
                )
                ancestor = scrollable_ancestor(latest, snap.nodes)
                if ancestor is not None:
                    self._record_role(
                        findings, ElementRole.CONTAINER_MESSAGE_LIST, ancestor, snap, 0.8
                    )

            elapsed_ms = int((now - streaming_started) * 1000)
            if ttft_ms is None and elapsed_ms >= self.config.ttft_timeout_ms:
                findings.notes.append("TTFT timeout during probe 3")
                break
            stable_for_ms = int((now - last_change) * 1000)
            if (
                last_text
                and stop_node is None
                and stable_for_ms >= self.config.stability_window_ms
            ):
                generation_ms = elapsed_ms
                completed_snapshot = snap
                self._save_snapshot(snap_dir, "04_completed", snap)
                break
            if elapsed_ms >= self.config.max_generation_timeout_ms:
                findings.notes.append("Generation timeout during probe 3")
                self._save_snapshot(snap_dir, "04_timeout", snap)
                break

        findings.ttft_ms = ttft_ms
        findings.generation_ms = generation_ms
        findings.stability_window_ms = self.config.stability_window_ms
        if auth_required:
            findings.unresolved_roles = [
                role.value
                for role in REQUIRED_ROLES
                if role.value not in findings.role_selectors
            ]
            self._save_findings(out_dir, findings)
            return findings
        if streaming_snapshot is not None:
            findings.observed_states.append("STREAMING")
        if completed_snapshot is not None:
            findings.observed_states.append("IDLE_ACTIVE_CHAT")
            diff_done = diff_snapshots(
                streaming_snapshot.nodes if streaming_snapshot else composing.nodes,
                completed_snapshot.nodes,
            )
            promoted_done = promote_roles(
                diff_done,
                streaming_snapshot.nodes if streaming_snapshot else composing.nodes,
                completed_snapshot.nodes,
            )
            for role in (ElementRole.ACTION_COPY_RESPONSE, ElementRole.ACTION_REGENERATE):
                node = self._pick_node(completed_snapshot.nodes, role, promoted_done, diff_done)
                if node is not None:
                    self._record_role(
                        findings, role, node, completed_snapshot, promoted_done.get(role, 0.8)
                    )

        # Probe 4 — copy verification
        findings.probes_run.append("probe_4_copy_verify")
        copy_selectors = findings.role_selectors.get(ElementRole.ACTION_COPY_RESPONSE.value, [])
        if copy_selectors and completed_snapshot is not None:
            copy_node = self._find_by_selectors(completed_snapshot.nodes, copy_selectors)
            if copy_node is not None:
                before_texts = {
                    (n.text or "").strip()
                    for n in completed_snapshot.nodes
                    if (n.text or "").strip()
                }
                try:
                    before_clipboard = (self.device.get_clipboard() or "").strip()
                except Exception:
                    before_clipboard = ""
                self._tap_node(copy_node)
                deadline = time.monotonic() + self.config.copy_verify_timeout_ms / 1000
                verified = False
                while True:
                    await self._sleep(self.config.poll_interval_ms / 1000)
                    after_copy = await self._snapshot(snap_dir, "04b_after_copy", save=False)
                    new_texts = [
                        (n.text or "").strip()
                        for n in after_copy.nodes
                        if (n.text or "").strip()
                        and (n.text or "").strip() not in before_texts
                    ]
                    for text in new_texts:
                        lower = text.lower()
                        if any(
                            negative in lower
                            for negative in (
                                "not copied",
                                "copy failed",
                                "failed to copy",
                                "unable to copy",
                                "couldn't copy",
                                "could not copy",
                                "error",
                                "denied",
                            )
                        ):
                            continue
                        if "copied" in lower or "clipboard" in lower:
                            verified = True
                            break
                    if verified:
                        break
                    try:
                        after_clipboard = (self.device.get_clipboard() or "").strip()
                    except Exception:
                        after_clipboard = ""
                    if after_clipboard and after_clipboard != before_clipboard:
                        verified = True
                        break
                    if time.monotonic() >= deadline:
                        break
                findings.notes.append("copy_verified" if verified else "copy_unverified")

        # Probe 5 — stop verification
        findings.probes_run.append("probe_5_stop_verify")
        stop_selectors = findings.role_selectors.get(ElementRole.ACTION_STOP_GENERATION.value, [])
        if stop_selectors:
            self._tap_node(input_node)
            await self._sleep(self.config.poll_interval_ms / 1000)
            self._paste_text(self.config.long_prompt_text)
            await self._sleep(self.config.poll_interval_ms / 1000)
            composing2 = await self._snapshot(snap_dir, "05_composing", save=False)
            send2 = self._find_by_selectors(
                composing2.nodes,
                findings.role_selectors.get(ElementRole.ACTION_SEND.value, []),
            )
            if send2 is not None:
                self._tap_node(send2)
                await self._sleep(self.config.stop_verify_wait_ms / 1000)
                mid = await self._snapshot(snap_dir, "05_streaming", save=False)
                stop2 = self._find_by_selectors(mid.nodes, stop_selectors)
                if stop2 is not None:
                    self._tap_node(stop2)
                    await self._sleep(self.config.poll_interval_ms / 1000)
                    after1 = await self._snapshot(snap_dir, "05_stopped_a", save=False)
                    await self._sleep(self.config.poll_interval_ms / 1000)
                    after2 = await self._snapshot(snap_dir, "05_stopped_b", save=False)
                    text1 = self._latest_text(after1.nodes)
                    text2 = self._latest_text(after2.nodes)
                    if text1 == text2:
                        findings.notes.append("stop_verified")
                    else:
                        findings.notes.append("stop_unverified")

        # Probe 6 — new chat verification
        findings.probes_run.append("probe_6_new_chat")
        new_chat_selectors = findings.role_selectors.get(ElementRole.ACTION_NEW_CHAT.value, [])
        if new_chat_selectors:
            new_chat_node = self._find_by_selectors(idle.nodes, new_chat_selectors)
            if new_chat_node is not None:
                self._tap_node(new_chat_node)
                await self._sleep(self.config.poll_interval_ms / 1000)
                fresh = await self._snapshot(snap_dir, "06_new_chat")
                if not self._latest_text(fresh.nodes):
                    findings.notes.append("new_chat_verified")
                else:
                    findings.notes.append("new_chat_unverified")

        findings.unresolved_roles = [
            role.value
            for role in REQUIRED_ROLES
            if role.value not in findings.role_selectors
        ]
        self._save_findings(out_dir, findings)
        return findings

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _install_paths(self, manifest: IngestManifest, apk_path: str | None) -> list[str]:
        paths: list[str] = []
        if manifest.base_apk_path:
            paths.append(manifest.base_apk_path)
        elif apk_path and Path(apk_path).suffix.lower() == ".apk":
            paths.append(apk_path)
        paths.extend(manifest.split_apk_paths)
        return paths

    async def _wait_idle(self) -> None:
        deadline = self._clock() + self.config.idle_timeout_ms / 1000
        previous = ""
        while self._clock() <= deadline:
            try:
                current = self.device.dump_hierarchy()
            except Exception:
                await self._sleep(self.config.poll_interval_ms / 1000)
                continue
            if current and current == previous:
                return
            previous = current
            await self._sleep(self.config.poll_interval_ms / 1000)

    async def _snapshot(
        self,
        snap_dir: Path,
        name: str,
        *,
        save: bool = True,
    ) -> UISnapshot:
        xml = self.device.dump_hierarchy()
        width, height = self.device.screen_size()
        nodes = parse_hierarchy(xml, width, height)
        snapshot = UISnapshot(
            snapshot_id=uuid.uuid4().hex,
            timestamp_ms=int(time.time() * 1000),
            activity=self.device.current_activity(),
            screen_width=width,
            screen_height=height,
            nodes=nodes,
        )
        self._xml_by_snapshot[snapshot.snapshot_id] = xml
        if save:
            self._save_snapshot(snap_dir, name, snapshot, xml)
        return snapshot

    def _save_snapshot(
        self,
        snap_dir: Path,
        name: str,
        snapshot: UISnapshot,
        xml: str | None = None,
    ) -> None:
        if self._snapshots_saved >= self.config.max_snapshots:
            return
        self._snapshots_saved += 1
        xml_path = snap_dir / f"{name}.xml"
        raw_xml = xml if xml is not None else self._xml_by_snapshot.get(snapshot.snapshot_id)
        if raw_xml is not None:
            xml_path.write_text(raw_xml, encoding="utf-8")
        snapshot.raw_xml_path = str(xml_path)
        with contextlib.suppress(Exception):
            png_path = snap_dir / f"{name}.png"
            self.device.screenshot(str(png_path))
            snapshot.screenshot_path = str(png_path)

    def _set_clipboard(self, text: str) -> bool:
        try:
            self.device.set_clipboard(text)
        except Exception:
            return False
        return True

    def _paste_text(self, text: str) -> None:
        self.device.input_text(text)

    def _save_findings(self, out_dir: Path, findings: DynamicFindings) -> None:
        (out_dir / "ui_dynamic_findings.json").write_text(
            findings.model_dump_json(indent=2), encoding="utf-8"
        )

    def _tap_node(self, node: UINode) -> None:
        x, y = node_center(node)
        self.device.tap(x, y)

    def _lexicon_find(
        self, nodes: list[UINode], role: ElementRole, min_score: float = 0.6
    ) -> tuple[UINode | None, float]:
        best_node: UINode | None = None
        best_score = 0.0
        for node in nodes:
            for signal in (node.text, node.content_desc, node.resource_id):
                if not signal:
                    continue
                score, _ = score_text(signal, role)
                if score > best_score:
                    best_score = score
                    best_node = node
        if best_score < min_score:
            return None, 0.0
        return best_node, best_score

    def _find_input(self, nodes: list[UINode]) -> UINode | None:
        editable = [n for n in nodes if n.editable]
        if editable:
            bottom = [n for n in editable if normalized_center(n)[1] >= 0.4]
            return bottom[-1] if bottom else editable[-1]
        node, _ = self._lexicon_find(nodes, ElementRole.INPUT_PROMPT)
        return node

    def _find_latest_response(self, nodes: list[UINode]) -> UINode | None:
        candidates = [
            n
            for n in nodes
            if n.text and len(n.text.strip()) > 0 and scrollable_ancestor(n, nodes) is not None
        ]
        if candidates:
            return max(candidates, key=lambda n: len(n.text or ""))
        node, _ = self._lexicon_find(nodes, ElementRole.CONTAINER_LATEST_RESPONSE)
        return node

    def _latest_text(self, nodes: list[UINode]) -> str:
        node = self._find_latest_response(nodes)
        return (node.text or "") if node is not None else ""

    def _find_from_static(
        self,
        nodes: list[UINode],
        static_candidates: StaticCandidates,
        role: ElementRole,
    ) -> UINode | None:
        for candidate in static_candidates.candidates:
            if candidate.role != role:
                continue
            for node in nodes:
                if (
                    candidate.resource_name
                    and node.resource_id
                    and node.resource_id.endswith(f":id/{candidate.resource_name}")
                ):
                    return node
                if node.text and node.text == candidate.value:
                    return node
                if node.content_desc and node.content_desc == candidate.value:
                    return node
        return None

    def _pick_node(
        self,
        nodes: list[UINode],
        role: ElementRole,
        promoted: dict[ElementRole, float],
        diff,
    ) -> UINode | None:
        for node in diff.appeared_clickable:
            for signal in (node.text, node.content_desc, node.resource_id):
                if signal and score_text(signal, role)[0] >= 0.6:
                    return node
        for node in diff.enabled_transitions:
            if (
                node.clickable
                and normalized_center(node)[1] >= 0.6
                and role == ElementRole.ACTION_SEND
            ):
                return node
        for node in diff.appeared_clickable:
            if normalized_center(node)[1] >= 0.6 and role == ElementRole.ACTION_SEND:
                return node
        node, _ = self._lexicon_find(nodes, role)
        return node

    def _find_by_selectors(
        self, nodes: list[UINode], selectors: list[SelectorCandidate]
    ) -> UINode | None:
        for selector in selectors:
            if selector.type == SelectorType.RESOURCE_ID and isinstance(selector.value, str):
                for node in nodes:
                    if node.resource_id == selector.value or (
                        node.resource_id and node.resource_id.endswith(f":id/{selector.value}")
                    ):
                        return node
            elif (
                selector.type == SelectorType.CONTENT_DESC_REGEX
                and isinstance(selector.value, str)
            ):
                for node in nodes:
                    if node.content_desc and re.search(selector.value, node.content_desc, re.I):
                        return node
            elif selector.type == SelectorType.TEXT_REGEX and isinstance(selector.value, str):
                for node in nodes:
                    if node.text and re.search(selector.value, node.text, re.I):
                        return node
            elif (
                selector.type == SelectorType.NORMALIZED_BOUNDS
                and isinstance(selector.value, list)
                and len(selector.value) >= 2
            ):
                    target = (float(selector.value[0]), float(selector.value[1]))
                    best = None
                    best_dist = 0.1
                    for node in nodes:
                        cx, cy = normalized_center(node)
                        dist = ((cx - target[0]) ** 2 + (cy - target[1]) ** 2) ** 0.5
                        if dist < best_dist:
                            best, best_dist = node, dist
                    if best is not None:
                        return best
        return None

    def _record_role(
        self,
        findings: DynamicFindings,
        role: ElementRole,
        node: UINode,
        snapshot: UISnapshot,
        confidence: float,
    ) -> None:
        selectors = build_selector_candidates(
            node, snapshot.nodes, snapshot.screen_width, snapshot.screen_height, confidence
        )
        existing = findings.role_selectors.setdefault(role.value, [])
        seen = {(s.type, str(s.value)) for s in existing}
        for selector in selectors:
            key = (selector.type, str(selector.value))
            if key not in seen:
                existing.append(selector)
                seen.add(key)
        findings.role_confidence[role.value] = round(
            max(confidence, findings.role_confidence.get(role.value, 0.0)), 4
        )


def build_selector_candidates(
    node: UINode,
    nodes: list[UINode],
    screen_width: int,
    screen_height: int,
    confidence: float,
) -> list[SelectorCandidate]:
    """Build the ranked selector chain for a resolved node."""
    selectors: list[SelectorCandidate] = []
    if node.resource_id and not is_obfuscated_id(node.resource_id):
        selectors.append(
            SelectorCandidate(
                type=SelectorType.RESOURCE_ID,
                value=node.resource_id,
                confidence=round(min(1.0, confidence), 4),
            )
        )
    if node.content_desc:
        selectors.append(
            SelectorCandidate(
                type=SelectorType.CONTENT_DESC_REGEX,
                value=f"(?i){re.escape(node.content_desc)}",
                confidence=round(min(1.0, confidence * 0.9), 4),
            )
        )
    if node.text:
        selectors.append(
            SelectorCandidate(
                type=SelectorType.TEXT_REGEX,
                value=f"(?i){re.escape(node.text)}",
                confidence=round(min(1.0, confidence * 0.85), 4),
            )
        )
    selectors.append(
        SelectorCandidate(
            type=SelectorType.STRUCTURAL_XPATH,
            value=build_xpath(node, nodes),
            confidence=round(min(1.0, confidence * 0.65), 4),
        )
    )
    cx, cy = normalized_center(node)
    selectors.append(
        SelectorCandidate(
            type=SelectorType.NORMALIZED_BOUNDS,
            value=[round(cx, 4), round(cy, 4)],
            confidence=round(min(1.0, confidence * 0.5), 4),
        )
    )
    return selectors


def build_xpath(node: UINode, nodes: list[UINode]) -> str:
    """Build a structural XPath for *node* within *nodes*."""
    if node.resource_id:
        return f"//*[@resource-id={_xpath_literal(node.resource_id)}]"
    if node.content_desc:
        return f"//*[@content-desc={_xpath_literal(node.content_desc)}]"
    if node.text:
        return f"//*[@text={_xpath_literal(node.text)}]"
    segments: list[str] = []
    current: UINode | None = node
    seen: set[int] = set()
    while current is not None and current.index not in seen:
        seen.add(current.index)
        segments.append(f"node[{_sibling_index(current, nodes)}]")
        if current.parent_index is None:
            break
        current = nodes[current.parent_index] if current.parent_index < len(nodes) else None
    segments.reverse()
    return "/" + "/".join(segments)


def _sibling_index(node: UINode, nodes: list[UINode]) -> int:
    siblings = [n for n in nodes if n.parent_index == node.parent_index]
    for position, sibling in enumerate(siblings, start=1):
        if sibling.index == node.index:
            return position
    return 1


def _xpath_literal(value: str) -> str:
    if "'" not in value:
        return f"'{value}'"
    if '"' not in value:
        return f'"{value}"'
    parts = value.split("'")
    return "concat(" + ", \"'\", ".join(f"'{part}'" for part in parts) + ")"

"""Tests for selector resolution, state detection, extraction, and stream watching."""

import pytest

from apps.analyzer.src.ui_device import FakeDevice
from apps.analyzer.src.ui_diff import parse_hierarchy
from apps.analyzer.src.ui_prober import build_xpath
from apps.runtime.src.extractor import ResponseExtractor, stitch_chunks
from apps.runtime.src.selector_resolver import SelectorResolver
from apps.runtime.src.state_machine import StateMachine
from apps.runtime.src.stream_watcher import StreamWatcher
from packages.core_schema.models.skill_spec import RoleSelectors
from packages.core_schema.models.ui_snapshot import UISnapshot
from packages.core_schema.models.ui_taxonomy import (
    AppState,
    SelectorCandidate,
    SelectorType,
)
from tests.ui_helpers import FakeClock, make_chat_device, make_skill_spec, xml


def _snapshot(name: str) -> UISnapshot:
    nodes = parse_hierarchy(xml(name), 1080, 2400)
    return UISnapshot(
        snapshot_id=name,
        timestamp_ms=0,
        screen_width=1080,
        screen_height=2400,
        nodes=nodes,
    )


def test_resolver_resource_id():
    resolver = SelectorResolver()
    snapshot = _snapshot("idle")
    role = RoleSelectors(
        selectors=[
            SelectorCandidate(
                type=SelectorType.RESOURCE_ID, value="com.example.chat:id/input"
            )
        ]
    )
    resolved = resolver.resolve(snapshot, role)
    assert resolved is not None
    assert resolved.node.resource_id == "com.example.chat:id/input"
    assert resolved.fallback_depth == 0


def test_resolver_fallback_order():
    resolver = SelectorResolver()
    snapshot = _snapshot("idle")
    role = RoleSelectors(
        selectors=[
            SelectorCandidate(type=SelectorType.TEXT_REGEX, value="(?i)does-not-exist"),
            SelectorCandidate(type=SelectorType.CONTENT_DESC_REGEX, value="(?i)message"),
        ]
    )
    resolved = resolver.resolve(snapshot, role)
    assert resolved is not None
    assert resolved.selector_type == SelectorType.CONTENT_DESC_REGEX
    assert resolved.fallback_depth == 1
    assert resolved.node.resource_id == "com.example.chat:id/input"


def test_resolver_xpath_global_and_path():
    resolver = SelectorResolver()
    snapshot = _snapshot("idle")
    global_role = RoleSelectors(
        selectors=[
            SelectorCandidate(
                type=SelectorType.STRUCTURAL_XPATH,
                value="//*[@resource-id='com.example.chat:id/send']",
            )
        ]
    )
    resolved = resolver.resolve(snapshot, global_role)
    assert resolved is not None
    assert resolved.node.resource_id == "com.example.chat:id/send"

    path_role = RoleSelectors(
        selectors=[
            SelectorCandidate(type=SelectorType.STRUCTURAL_XPATH, value="/node[1]/node[3]")
        ]
    )
    resolved_path = resolver.resolve(snapshot, path_role)
    assert resolved_path is not None
    assert resolved_path.node.resource_id == "com.example.chat:id/input"


def test_build_xpath_for_anonymous_root():
    nodes = parse_hierarchy(xml("idle"), 1080, 2400)
    assert build_xpath(nodes[0], nodes) == "/node[1]"


def test_resolver_normalized_bounds():
    resolver = SelectorResolver()
    snapshot = _snapshot("idle")
    role = RoleSelectors(
        selectors=[
            SelectorCandidate(type=SelectorType.NORMALIZED_BOUNDS, value=[0.4167, 0.8875])
        ]
    )
    resolved = resolver.resolve(snapshot, role)
    assert resolved is not None
    assert resolved.node.resource_id == "com.example.chat:id/input"


@pytest.mark.parametrize(
    ("snapshot_name", "expected"),
    [
        ("idle", AppState.IDLE_EMPTY),
        ("composing", AppState.COMPOSING),
        ("streaming_1", AppState.STREAMING),
        ("completed", AppState.IDLE_ACTIVE_CHAT),
        ("auth", AppState.AUTH_REQUIRED),
        ("modal", AppState.MODAL_BLOCKED),
        ("error", AppState.ERROR_RATE_LIMITED),
    ],
)
def test_state_machine_detects_states(snapshot_name, expected):
    machine = StateMachine(make_skill_spec())
    assert machine.detect(_snapshot(snapshot_name)) == expected


def test_state_machine_uninitialized_on_empty():
    machine = StateMachine(make_skill_spec())
    empty = UISnapshot(snapshot_id="empty", timestamp_ms=0)
    assert machine.detect(empty) == AppState.UNINITIALIZED


@pytest.mark.asyncio
async def test_extractor_clipboard_copy():
    device = make_chat_device()
    device.snapshots = [xml("completed")]
    clock = FakeClock()
    extractor = ResponseExtractor(device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock)
    text, method = await extractor.extract(_snapshot("completed"))
    assert method == "clipboard_copy"
    assert text == "1. First\n2. Second\n3. Third"


@pytest.mark.asyncio
async def test_extractor_dom_fallback_when_clipboard_fails():
    device = FakeDevice(serial="fake", snapshots=[xml("completed")])
    clock = FakeClock()
    extractor = ResponseExtractor(device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock)
    text, method = await extractor.extract(_snapshot("completed"))
    assert method == "dom_text"
    assert text == "1. First\n2. Second\n3. Third"


@pytest.mark.asyncio
async def test_extractor_scroll_stitch():
    device = FakeDevice(
        serial="fake",
        snapshots=[xml("empty_list"), xml("chunk1"), xml("chunk2")],
    )
    clock = FakeClock()
    extractor = ResponseExtractor(device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock)
    text, method = await extractor.extract(_snapshot("empty_list"))
    assert method == "scroll_stitch"
    assert text == "Part one of the answer. Part two continues here."
    assert len(device.swipes) == 3


def test_stitch_chunks_overlap():
    assert stitch_chunks(["Part one of the answer.", "Part one of the answer. Part two."]) == (
        "Part one of the answer. Part two."
    )
    assert stitch_chunks(["alpha", "beta"]) == "alpha\nbeta"


@pytest.mark.asyncio
async def test_stream_watcher_deltas_and_complete():
    device = FakeDevice(
        serial="fake",
        snapshots=[xml("streaming_1"), xml("streaming_2"), xml("completed")],
    )
    clock = FakeClock()
    watcher = StreamWatcher(
        device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock
    )
    events = [event async for event in watcher.watch()]
    deltas = [event.delta for event in events if event.type == "delta"]
    assert deltas == ["1. First", "\n2. Second\n3. Third"]
    final = events[-1]
    assert final.type == "complete"
    assert final.response == "1. First\n2. Second\n3. Third"
    assert final.finish_reason == "stop"
    assert final.extraction_method in ("clipboard_copy", "dom_text")


@pytest.mark.asyncio
async def test_stream_watcher_ttft_timeout():
    device = FakeDevice(serial="fake", snapshots=[xml("idle")])
    clock = FakeClock()
    skill = make_skill_spec()
    skill.wait_profile.ttft_timeout_ms = 500
    watcher = StreamWatcher(device, skill, sleep=clock.sleep, clock=clock.clock)
    events = [event async for event in watcher.watch()]
    assert events[-1].type == "timeout"
    assert events[-1].finish_reason == "timeout"


@pytest.mark.asyncio
async def test_stream_watcher_error_banner():
    device = FakeDevice(serial="fake", snapshots=[xml("error")])
    clock = FakeClock()
    watcher = StreamWatcher(
        device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock
    )
    events = [event async for event in watcher.watch()]
    assert events[-1].type == "error"
    assert events[-1].finish_reason == "error"


def _two_message_snapshot() -> UISnapshot:
    xml_text = (
        '<hierarchy rotation="0">'
        '<node index="0" text="" resource-id="com.example.chat:id/message_list" '
        'class="androidx.recyclerview.widget.RecyclerView" scrollable="true" '
        'bounds="[0,0][1080,2000]">'
        '<node index="0" text="Old answer" resource-id="com.example.chat:id/response" '
        'class="android.widget.TextView" bounds="[0,100][1080,200]" />'
        '<node index="1" text="New answer" resource-id="com.example.chat:id/response" '
        'class="android.widget.TextView" bounds="[0,300][1080,400]" />'
        "</node></hierarchy>"
    )
    nodes = parse_hierarchy(xml_text, 1080, 2400)
    return UISnapshot(
        snapshot_id="two-messages",
        timestamp_ms=0,
        screen_width=1080,
        screen_height=2400,
        nodes=nodes,
    )


def test_resolver_latest_response_uses_last_match():
    from packages.core_schema.models.ui_taxonomy import ElementRole

    resolver = SelectorResolver()
    snapshot = _two_message_snapshot()
    role = RoleSelectors(
        selectors=[
            SelectorCandidate(
                type=SelectorType.RESOURCE_ID, value="com.example.chat:id/response"
            )
        ]
    )
    latest = resolver.resolve(snapshot, role, role=ElementRole.CONTAINER_LATEST_RESPONSE)
    assert latest is not None
    assert latest.node.text == "New answer"
    first = resolver.resolve(snapshot, role)
    assert first is not None
    assert first.node.text == "Old answer"


def test_resolver_xpath_second_root():
    xml_text = (
        '<hierarchy rotation="0">'
        '<node index="0" text="first" resource-id="a:id/first" '
        'class="android.widget.TextView" bounds="[0,0][100,100]" />'
        '<node index="1" text="second" resource-id="a:id/second" '
        'class="android.widget.TextView" bounds="[0,200][100,300]" />'
        "</hierarchy>"
    )
    nodes = parse_hierarchy(xml_text, 1080, 2400)
    snapshot = UISnapshot(
        snapshot_id="two-roots", timestamp_ms=0, screen_width=1080, screen_height=2400, nodes=nodes
    )
    role = RoleSelectors(
        selectors=[
            SelectorCandidate(type=SelectorType.STRUCTURAL_XPATH, value="/node[2]")
        ]
    )
    resolved = SelectorResolver().resolve(snapshot, role)
    assert resolved is not None
    assert resolved.node.resource_id == "a:id/second"


@pytest.mark.asyncio
async def test_extractor_skips_clipboard_when_write_fails():
    from apps.analyzer.src.ui_device import DeviceError

    class FailingClipboardDevice(FakeDevice):
        def set_clipboard(self, text: str) -> None:
            raise DeviceError("clipboard write failed")

    device = FailingClipboardDevice(serial="fake", snapshots=[xml("completed")])
    clock = FakeClock()
    extractor = ResponseExtractor(
        device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock
    )
    text, method = await extractor.extract(_snapshot("completed"))
    assert method == "dom_text"
    assert text == "1. First\n2. Second\n3. Third"


@pytest.mark.asyncio
async def test_extractor_rejects_stale_clipboard_text():
    class StaleClipboardDevice(FakeDevice):
        def set_clipboard(self, text: str) -> None:
            return None

    device = StaleClipboardDevice(serial="fake", snapshots=[xml("completed")], clipboard="old")
    clock = FakeClock()
    extractor = ResponseExtractor(
        device, make_skill_spec(), sleep=clock.sleep, clock=clock.clock
    )
    text, method = await extractor.extract(_snapshot("completed"))
    assert method == "dom_text"
    assert text == "1. First\n2. Second\n3. Third"

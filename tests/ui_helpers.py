"""Shared fixtures/helpers for apk2skill tests."""

from __future__ import annotations

from pathlib import Path

from apps.analyzer.src.ui_device import FakeDevice
from packages.core_schema.models.ingest_manifest import ComponentInfo, IngestManifest
from packages.core_schema.models.skill_spec import (
    RoleSelectors,
    SkillFrontmatter,
    SkillSpec,
    StateRule,
)
from packages.core_schema.models.ui_taxonomy import (
    AppState,
    ElementRole,
    SelectorCandidate,
    SelectorType,
    UIFramework,
    WaitProfile,
)

FIXTURES = Path(__file__).parent / "fixtures" / "ui"


def xml(name: str) -> str:
    """Read a UI snapshot fixture by name."""
    return (FIXTURES / f"{name}.xml").read_text(encoding="utf-8")


class FakeClock:
    """Deterministic clock + sleep pair for async runtime tests."""

    def __init__(self, start: float = 0.0, step: float = 0.25):
        self.now = start
        self.step = step

    def clock(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += max(seconds, self.step)


def _rid(value: str) -> SelectorCandidate:
    return SelectorCandidate(type=SelectorType.RESOURCE_ID, value=value, confidence=0.9)


def make_skill_spec() -> SkillSpec:
    """Build a SkillSpec whose selectors match the UI snapshot fixtures."""
    selectors = {
        ElementRole.INPUT_PROMPT: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/input")]
        ),
        ElementRole.ACTION_SEND: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/send")]
        ),
        ElementRole.ACTION_STOP_GENERATION: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/stop")]
        ),
        ElementRole.ACTION_NEW_CHAT: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/new_chat")]
        ),
        ElementRole.CONTAINER_MESSAGE_LIST: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/message_list")]
        ),
        ElementRole.CONTAINER_LATEST_RESPONSE: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/response")]
        ),
        ElementRole.ACTION_COPY_RESPONSE: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/copy")]
        ),
        ElementRole.ACTION_REGENERATE: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/regenerate")]
        ),
        ElementRole.ACTION_DISMISS_MODAL: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/dismiss")]
        ),
        ElementRole.BANNER_ERROR_OR_LIMIT: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/banner")]
        ),
        ElementRole.GATE_AUTH_REQUIRED: RoleSelectors(
            confidence=0.9, selectors=[_rid("com.example.chat:id/google_signin")]
        ),
    }
    states = {
        AppState.AUTH_REQUIRED: StateRule(
            any_text_regex=[r"(?i)(sign in|log in|login)"],
            any_role_present=[ElementRole.GATE_AUTH_REQUIRED],
        ),
        AppState.MODAL_BLOCKED: StateRule(
            any_text_regex=[r"(?i)(not now|maybe later)"],
            any_role_present=[ElementRole.ACTION_DISMISS_MODAL],
        ),
        AppState.STREAMING: StateRule(
            any_text_regex=[r"(?i)(thinking|generating|searching)"],
            any_role_present=[ElementRole.ACTION_STOP_GENERATION],
        ),
        AppState.ERROR_RATE_LIMITED: StateRule(
            any_text_regex=[r"(?i)(rate limit|try again later)"],
            any_role_present=[ElementRole.BANNER_ERROR_OR_LIMIT],
        ),
        AppState.COMPOSING: StateRule(
            all_roles_present=[ElementRole.INPUT_PROMPT],
            absent_roles=[ElementRole.ACTION_STOP_GENERATION],
            input_non_empty=True,
        ),
        AppState.IDLE_ACTIVE_CHAT: StateRule(
            all_roles_present=[ElementRole.INPUT_PROMPT],
            any_role_present=[ElementRole.CONTAINER_LATEST_RESPONSE],
            absent_roles=[ElementRole.ACTION_STOP_GENERATION],
        ),
        AppState.IDLE_EMPTY: StateRule(
            all_roles_present=[ElementRole.INPUT_PROMPT],
            absent_roles=[
                ElementRole.CONTAINER_LATEST_RESPONSE,
                ElementRole.ACTION_STOP_GENERATION,
            ],
            input_non_empty=False,
        ),
        AppState.UNINITIALIZED: StateRule(),
    }
    frontmatter = SkillFrontmatter(
        skill_id="example-chat-android",
        display_name="Chat",
        package_name="com.example.chat",
        launcher_activity="com.example.chat.MainActivity",
        ui_framework=UIFramework.NATIVE_VIEW,
        verified_dynamically=True,
        generated_at="2026-12-31T00:00:00+00:00",
        capabilities=[
            "send_message",
            "stream_text_deltas",
            "stop_generation",
            "new_chat",
            "copy_markdown_response",
        ],
    )
    return SkillSpec(
        frontmatter=frontmatter,
        selectors=selectors,
        states=states,
        wait_profile=WaitProfile(
            poll_interval_ms=250,
            ttft_timeout_ms=5000,
            max_generation_timeout_ms=20000,
            text_stability_window_ms=1000,
            post_stop_settle_ms=250,
        ),
        workflows={},
    )


def make_manifest() -> IngestManifest:
    """Build an IngestManifest pointing at the decompiled UI fixture."""
    decompiled = FIXTURES / "decompiled"
    return IngestManifest(
        apk_sha256="0" * 64,
        package_name="com.example.chat",
        version_name="2.4.1",
        version_code=7,
        decompiled_root=str(decompiled),
        smali_dirs=[str(decompiled / "smali")],
        asset_dirs=[str(decompiled / "assets")],
        res_dirs=[str(decompiled / "res")],
        components=[
            ComponentInfo(
                name="com.example.chat.MainActivity",
                component_type="activity",
                exported=True,
                intent_filters=[
                    {
                        "actions": ["android.intent.action.MAIN"],
                        "categories": ["android.intent.category.LAUNCHER"],
                        "data": [],
                    }
                ],
            )
        ],
        launcher_activity="com.example.chat.MainActivity",
        ui_framework="NATIVE_VIEW",
    )


def make_chat_device() -> FakeDevice:
    """FakeDevice wired to advance through idle -> composing -> streaming -> completed."""
    device = FakeDevice(serial="fake", snapshots=[xml("idle")])
    state = {"phase": "idle"}

    def on_tap(x: int, y: int) -> None:
        if 40 <= x <= 860 and 2060 <= y <= 2200:
            state["phase"] = "composing"
            device.snapshots = [xml("composing")]
        elif 900 <= x <= 1040 and 2060 <= y <= 2200:
            if state["phase"] in ("idle", "composing"):
                state["phase"] = "streaming"
                device.snapshots = [xml("streaming_1"), xml("streaming_2"), xml("completed")]
            elif state["phase"] == "streaming":
                state["phase"] = "stopped"
                device.snapshots = [xml("stopped")]
        elif 900 <= x <= 1000 and 520 <= y <= 1020:
            device.clipboard = "1. First\n2. Second\n3. Third"
        elif 24 <= x <= 144 and 80 <= y <= 200:
            state["phase"] = "idle"
            device.snapshots = [xml("idle")]

    device.on_tap = on_tap
    return device

"""Tests for the skill compiler and verifier."""

from apps.extractor.src.ui_static import run_ui_static_analysis
from apps.gateway.src.skill_compiler import (
    compile_skill,
    display_name_for,
    skill_id_for,
    verify_skill,
    write_skill,
)
from packages.core_schema.models.skill_spec import SkillSpec
from packages.core_schema.models.ui_snapshot import DynamicFindings
from packages.core_schema.models.ui_taxonomy import (
    AppState,
    ElementRole,
    SelectorCandidate,
    SelectorType,
)
from tests.ui_helpers import make_manifest


def _dynamic_findings() -> DynamicFindings:
    return DynamicFindings(
        package_name="com.example.chat",
        probes_run=["probe_1_idle", "probe_2_composing", "probe_3_streaming"],
        role_selectors={
            ElementRole.INPUT_PROMPT.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/input",
                    confidence=0.95,
                )
            ],
            ElementRole.ACTION_SEND.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/send",
                    confidence=0.9,
                )
            ],
            ElementRole.CONTAINER_LATEST_RESPONSE.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/response",
                    confidence=0.85,
                )
            ],
            ElementRole.ACTION_STOP_GENERATION.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/stop",
                    confidence=0.85,
                )
            ],
            ElementRole.ACTION_COPY_RESPONSE.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/copy",
                    confidence=0.85,
                )
            ],
            ElementRole.ACTION_NEW_CHAT.value: [
                SelectorCandidate(
                    type=SelectorType.RESOURCE_ID,
                    value="com.example.chat:id/new_chat",
                    confidence=0.9,
                )
            ],
        },
        role_confidence={
            ElementRole.INPUT_PROMPT.value: 0.95,
            ElementRole.ACTION_SEND.value: 0.9,
            ElementRole.CONTAINER_LATEST_RESPONSE.value: 0.85,
            ElementRole.ACTION_STOP_GENERATION.value: 0.85,
            ElementRole.ACTION_COPY_RESPONSE.value: 0.85,
            ElementRole.ACTION_NEW_CHAT.value: 0.9,
        },
        observed_states=["STREAMING", "IDLE_ACTIVE_CHAT"],
        ttft_ms=900,
        generation_ms=4200,
        stability_window_ms=1500,
    )


def test_skill_id_and_display_name():
    manifest = make_manifest()
    assert skill_id_for(manifest) == "chat-android"
    assert display_name_for(manifest) == "Chat"


def test_compile_skill_merges_static_and_dynamic(tmp_path):
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)
    spec = compile_skill(
        manifest, static_candidates, _dynamic_findings(), output_dir=tmp_path
    )

    assert spec.frontmatter.skill_id == "chat-android"
    assert spec.frontmatter.package_name == "com.example.chat"
    assert spec.frontmatter.launcher_activity == "com.example.chat.MainActivity"
    assert spec.frontmatter.verified_dynamically is True
    assert "send_message" in spec.frontmatter.capabilities
    assert "stream_text_deltas" in spec.frontmatter.capabilities
    assert "stop_generation" in spec.frontmatter.capabilities
    assert "new_chat" in spec.frontmatter.capabilities

    input_selectors = spec.selectors[ElementRole.INPUT_PROMPT].selectors
    assert input_selectors[0].type == SelectorType.RESOURCE_ID
    assert input_selectors[0].value == "com.example.chat:id/input"
    assert spec.selectors[ElementRole.INPUT_PROMPT].confidence == 0.95

    assert spec.wait_profile.ttft_timeout_ms == 15000
    assert spec.wait_profile.max_generation_timeout_ms == 60000
    assert spec.wait_profile.text_stability_window_ms == 1500

    assert AppState.STREAMING in spec.states
    assert AppState.IDLE_EMPTY in spec.states
    assert "send_message" in spec.workflows
    assert "new_chat" in spec.workflows
    assert "stop_generation" in spec.workflows
    assert (tmp_path / "skill.json").is_file()


def test_compile_skill_static_only():
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)
    spec = compile_skill(manifest, static_candidates, None)
    assert spec.frontmatter.verified_dynamically is False
    assert ElementRole.INPUT_PROMPT in spec.selectors
    assert ElementRole.ACTION_SEND in spec.selectors
    assert spec.selectors[ElementRole.INPUT_PROMPT].selectors


def test_write_skill_and_round_trip(tmp_path):
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)
    spec = compile_skill(manifest, static_candidates, _dynamic_findings())
    skill_path = write_skill(spec, tmp_path / "skills")
    assert skill_path.name == "SKILL.md"
    assert skill_path.parent.name == "chat-android"
    reparsed = SkillSpec.from_markdown(skill_path.read_text(encoding="utf-8"))
    assert reparsed == spec


def test_verify_skill_static_ok(tmp_path):
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)
    spec = compile_skill(manifest, static_candidates, _dynamic_findings())
    report = verify_skill(spec, static_only=True)
    assert report.ok is True
    assert report.issues == []


def test_verify_skill_reports_missing_required_role():
    manifest = make_manifest()
    static_candidates = run_ui_static_analysis(manifest)
    spec = compile_skill(manifest, static_candidates, None)
    spec.selectors.pop(ElementRole.ACTION_SEND, None)
    report = verify_skill(spec, static_only=True)
    assert report.ok is False
    assert any("ACTION_SEND" in issue for issue in report.issues)

"""Tests for SkillSpec markdown/JSON serialization."""

import pytest

from packages.core_schema.models.skill_spec import (
    SkillSchemaError,
    SkillSpec,
)
from packages.core_schema.models.ui_taxonomy import AppState, ElementRole, SelectorType
from tests.ui_helpers import FIXTURES, make_skill_spec

FIXTURE_SKILL = FIXTURES / "chatgpt_skill.md"


def test_parse_fixture_skill_md():
    spec = SkillSpec.from_markdown(FIXTURE_SKILL.read_text(encoding="utf-8"))
    assert spec.frontmatter.skill_id == "chatgpt-android"
    assert spec.frontmatter.skill_kind == "ui_runtime"
    assert spec.frontmatter.package_name == "com.openai.chatgpt"
    assert spec.frontmatter.verified_dynamically is True
    assert ElementRole.INPUT_PROMPT in spec.selectors
    assert spec.selectors[ElementRole.INPUT_PROMPT].selectors[0].type == SelectorType.RESOURCE_ID
    assert spec.selectors[ElementRole.CONTAINER_LATEST_RESPONSE].extraction_strategy == (
        "clipboard_copy_then_dom_then_scroll_stitch"
    )
    assert AppState.STREAMING in spec.states
    assert spec.wait_profile.ttft_timeout_ms == 45000
    assert "send_message" in spec.workflows
    assert spec.workflows["send_message"].steps[0].target == ElementRole.INPUT_PROMPT


def test_markdown_round_trip_fixture():
    spec = SkillSpec.from_markdown(FIXTURE_SKILL.read_text(encoding="utf-8"))
    rendered = spec.to_markdown()
    reparsed = SkillSpec.from_markdown(rendered)
    assert reparsed == spec


def test_markdown_round_trip_compiled_style():
    spec = make_skill_spec()
    reparsed = SkillSpec.from_markdown(spec.to_markdown())
    assert reparsed == spec


def test_json_round_trip():
    spec = make_skill_spec()
    assert SkillSpec.from_json(spec.to_json()) == spec


def test_missing_frontmatter_raises():
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_markdown("# no frontmatter\n\n```yaml\n# block: selectors\n{}\n```\n")


def test_missing_required_block_raises():
    text = FIXTURE_SKILL.read_text(encoding="utf-8")
    without_selectors = text.replace("# block: selectors", "# block: other")
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_markdown(without_selectors)


def test_invalid_yaml_block_raises():
    text = FIXTURE_SKILL.read_text(encoding="utf-8")
    broken = text.replace("poll_interval_ms: 300", "poll_interval_ms: [unclosed")
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_markdown(broken)


def test_unknown_block_is_ignored():
    text = FIXTURE_SKILL.read_text(encoding="utf-8")
    extra = text + "\n```yaml\n# block: future_extension\nfoo: bar\n```\n"
    spec = SkillSpec.from_markdown(extra)
    assert spec.frontmatter.skill_id == "chatgpt-android"


def test_skill_kind_defaults_to_ui_runtime():
    text = FIXTURE_SKILL.read_text(encoding="utf-8").replace("skill_kind: ui_runtime\n", "")
    spec = SkillSpec.from_markdown(text)
    assert spec.frontmatter.skill_kind == "ui_runtime"


def test_unknown_block_with_non_mapping_body_is_ignored():
    text = FIXTURE_SKILL.read_text(encoding="utf-8")
    extra = text + "\n```yaml\n# block: future_extension\n- foo\n- bar\n```\n"
    spec = SkillSpec.from_markdown(extra)
    assert spec.frontmatter.skill_id == "chatgpt-android"


def test_missing_schema_version_raises():
    text = FIXTURE_SKILL.read_text(encoding="utf-8").replace("schema_version: 1.0.0\n", "")
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_markdown(text)


def test_unsupported_schema_version_raises():
    text = FIXTURE_SKILL.read_text(encoding="utf-8").replace(
        "schema_version: 1.0.0", "schema_version: 999.0.0"
    )
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_markdown(text)


def test_json_requires_supported_schema_version():
    import json

    spec = make_skill_spec()
    data = json.loads(spec.to_json())
    data["frontmatter"].pop("schema_version")
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_json(json.dumps(data))
    data["frontmatter"]["schema_version"] = "999.0.0"
    with pytest.raises(SkillSchemaError):
        SkillSpec.from_json(json.dumps(data))


def test_selector_value_with_triple_backticks_round_trips():
    from packages.core_schema.models.skill_spec import RoleSelectors
    from packages.core_schema.models.ui_taxonomy import SelectorCandidate

    spec = make_skill_spec()
    spec.selectors[ElementRole.ACTION_SEND] = RoleSelectors(
        confidence=0.9,
        selectors=[
            SelectorCandidate(
                type=SelectorType.TEXT_REGEX,
                value="line1\n```\nline3",
                confidence=0.9,
            )
        ],
    )
    reparsed = SkillSpec.from_markdown(spec.to_markdown())
    assert reparsed.selectors[ElementRole.ACTION_SEND].selectors[0].value == "line1\n```\nline3"

"""Tests for the UI taxonomy models."""

import pytest
from pydantic import ValidationError

from packages.core_schema.models.ui_taxonomy import (
    SELECTOR_PRIORITY,
    AppState,
    ElementRole,
    ResponseExtractionConfig,
    SelectorCandidate,
    SelectorType,
    UIFramework,
    WaitProfile,
)


def test_element_role_count():
    assert len(list(ElementRole)) == 17
    assert ElementRole.INPUT_PROMPT.value == "INPUT_PROMPT"
    assert ElementRole.ACTION_STOP_GENERATION.value == "ACTION_STOP_GENERATION"


def test_app_state_count():
    assert len(list(AppState)) == 8
    assert AppState.IDLE_ACTIVE_CHAT.value == "IDLE_ACTIVE_CHAT"


def test_ui_framework_values():
    assert [f.value for f in UIFramework] == [
        "NATIVE_VIEW",
        "JETPACK_COMPOSE",
        "FLUTTER",
        "REACT_NATIVE",
    ]


def test_selector_priority_order():
    assert SELECTOR_PRIORITY == (
        SelectorType.RESOURCE_ID,
        SelectorType.CONTENT_DESC_REGEX,
        SelectorType.TEXT_REGEX,
        SelectorType.STRUCTURAL_XPATH,
        SelectorType.NORMALIZED_BOUNDS,
    )


def test_selector_candidate_validation():
    candidate = SelectorCandidate(type=SelectorType.RESOURCE_ID, value="com.app:id/send")
    assert candidate.confidence is None
    with pytest.raises(ValidationError):
        SelectorCandidate(type=SelectorType.RESOURCE_ID, value="x", confidence=1.5)
    bounds = SelectorCandidate(type=SelectorType.NORMALIZED_BOUNDS, value=[0.5, 0.9])
    assert bounds.value == [0.5, 0.9]


@pytest.mark.parametrize(
    "value",
    [[1e308, 0.5], [0.5], [0.5, 1.5], [-0.1, 0.5], [float("nan"), 0.5], "not-a-list"],
)
def test_selector_candidate_rejects_invalid_normalized_bounds(value):
    with pytest.raises(ValidationError):
        SelectorCandidate(type=SelectorType.NORMALIZED_BOUNDS, value=value)


def test_selector_candidate_rejects_list_for_non_bounds():
    with pytest.raises(ValidationError):
        SelectorCandidate(type=SelectorType.RESOURCE_ID, value=[0.5, 0.5])


def test_wait_profile_defaults():
    profile = WaitProfile()
    assert profile.poll_interval_ms == 300
    assert profile.ttft_timeout_ms == 45000
    assert profile.max_generation_timeout_ms == 180000
    assert profile.text_stability_window_ms == 2500
    assert profile.post_stop_settle_ms == 1000
    assert isinstance(profile.response_extraction, ResponseExtractionConfig)
    assert profile.response_extraction.prefer_clipboard_copy is True
    assert "stop_button_lifecycle" in profile.completion_signals

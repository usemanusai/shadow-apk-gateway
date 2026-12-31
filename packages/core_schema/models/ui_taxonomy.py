"""UI taxonomy for AI-chat runtime skills (apk2skill).

Defines the element roles, app states, UI frameworks, selector types, and wait
profile shared by the static analyzer, dynamic prober, skill compiler, and
runtime controller.
"""

from __future__ import annotations

import math
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, model_validator


class ElementRole(StrEnum):
    """Semantic roles a UI element can play inside an AI-chat app."""

    INPUT_PROMPT = "INPUT_PROMPT"
    ACTION_SEND = "ACTION_SEND"
    ACTION_STOP_GENERATION = "ACTION_STOP_GENERATION"
    ACTION_NEW_CHAT = "ACTION_NEW_CHAT"
    CONTAINER_MESSAGE_LIST = "CONTAINER_MESSAGE_LIST"
    CONTAINER_LATEST_RESPONSE = "CONTAINER_LATEST_RESPONSE"
    ACTION_COPY_RESPONSE = "ACTION_COPY_RESPONSE"
    ACTION_REGENERATE = "ACTION_REGENERATE"
    ACTION_OPEN_SIDEBAR = "ACTION_OPEN_SIDEBAR"
    CONTAINER_HISTORY_LIST = "CONTAINER_HISTORY_LIST"
    ACTION_MODEL_SELECTOR = "ACTION_MODEL_SELECTOR"
    ACTION_ATTACH_MEDIA = "ACTION_ATTACH_MEDIA"
    ACTION_VOICE_MODE = "ACTION_VOICE_MODE"
    INDICATOR_STREAMING = "INDICATOR_STREAMING"
    BANNER_ERROR_OR_LIMIT = "BANNER_ERROR_OR_LIMIT"
    GATE_AUTH_REQUIRED = "GATE_AUTH_REQUIRED"
    ACTION_DISMISS_MODAL = "ACTION_DISMISS_MODAL"


class AppState(StrEnum):
    """Observable states of an AI-chat app."""

    UNINITIALIZED = "UNINITIALIZED"
    AUTH_REQUIRED = "AUTH_REQUIRED"
    MODAL_BLOCKED = "MODAL_BLOCKED"
    IDLE_EMPTY = "IDLE_EMPTY"
    IDLE_ACTIVE_CHAT = "IDLE_ACTIVE_CHAT"
    COMPOSING = "COMPOSING"
    STREAMING = "STREAMING"
    ERROR_RATE_LIMITED = "ERROR_RATE_LIMITED"


class UIFramework(StrEnum):
    """UI toolkit used by the target app."""

    NATIVE_VIEW = "NATIVE_VIEW"
    JETPACK_COMPOSE = "JETPACK_COMPOSE"
    FLUTTER = "FLUTTER"
    REACT_NATIVE = "REACT_NATIVE"


class SelectorType(StrEnum):
    """Supported selector strategies, in fallback order."""

    RESOURCE_ID = "resource_id"
    CONTENT_DESC_REGEX = "content_desc_regex"
    TEXT_REGEX = "text_regex"
    STRUCTURAL_XPATH = "structural_xpath"
    NORMALIZED_BOUNDS = "normalized_bounds"


SELECTOR_PRIORITY: tuple[SelectorType, ...] = (
    SelectorType.RESOURCE_ID,
    SelectorType.CONTENT_DESC_REGEX,
    SelectorType.TEXT_REGEX,
    SelectorType.STRUCTURAL_XPATH,
    SelectorType.NORMALIZED_BOUNDS,
)


class SelectorCandidate(BaseModel):
    """One selector candidate for an element role."""

    model_config = ConfigDict(populate_by_name=True)

    type: SelectorType
    value: str | list[float] = Field(
        description="Regex, xpath, resource id, or [x_center, y_center] in 0..1"
    )
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)

    @model_validator(mode="after")
    def _validate_value(self) -> SelectorCandidate:
        if self.type == SelectorType.NORMALIZED_BOUNDS:
            if not isinstance(self.value, list) or len(self.value) != 2:
                raise ValueError("normalized_bounds selector requires [x, y] coordinates")
            if not all(math.isfinite(v) and 0.0 <= v <= 1.0 for v in self.value):
                raise ValueError(
                    "normalized_bounds coordinates must be finite and within 0..1"
                )
        elif not isinstance(self.value, str):
            raise ValueError(f"{self.type.value} selector requires a string value")
        return self


class ResponseExtractionConfig(BaseModel):
    """How the runtime extracts the final assistant response."""

    prefer_clipboard_copy: bool = True
    fallback_scroll_stitch: bool = True


class WaitProfile(BaseModel):
    """Timing profile for streaming detection and response extraction."""

    poll_interval_ms: int = Field(default=300, ge=50)
    ttft_timeout_ms: int = Field(default=45000, ge=1000)
    max_generation_timeout_ms: int = Field(default=180000, ge=1000)
    text_stability_window_ms: int = Field(default=2500, ge=200)
    post_stop_settle_ms: int = Field(default=1000, ge=0)
    completion_signals: list[str] = Field(
        default_factory=lambda: [
            "stop_button_lifecycle",
            "post_action_bar_appeared",
            "text_stability_debounce",
        ]
    )
    response_extraction: ResponseExtractionConfig = Field(
        default_factory=ResponseExtractionConfig
    )

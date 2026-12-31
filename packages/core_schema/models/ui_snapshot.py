"""UI snapshot and dynamic probing models."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

from packages.core_schema.models.ui_taxonomy import SelectorCandidate


class UINode(BaseModel):
    """One node of a parsed UIAutomator hierarchy."""

    model_config = ConfigDict(populate_by_name=True)

    index: int
    parent_index: int | None = None
    depth: int = 0
    resource_id: str | None = None
    content_desc: str | None = None
    text: str | None = None
    class_name: str | None = None
    clickable: bool = False
    enabled: bool = True
    scrollable: bool = False
    editable: bool = False
    bounds: tuple[int, int, int, int] | None = None
    normalized_bounds: tuple[float, float, float, float] | None = None


class UISnapshot(BaseModel):
    """A point-in-time capture of the device UI."""

    model_config = ConfigDict(populate_by_name=True)

    snapshot_id: str
    timestamp_ms: int
    activity: str | None = None
    screen_width: int = 0
    screen_height: int = 0
    nodes: list[UINode] = Field(default_factory=list)
    raw_xml_path: str | None = None
    screenshot_path: str | None = None


class DynamicFindings(BaseModel):
    """Result of the dynamic UI prober (Probes 1-6)."""

    model_config = ConfigDict(populate_by_name=True)

    package_name: str
    probes_run: list[str] = Field(default_factory=list)
    role_selectors: dict[str, list[SelectorCandidate]] = Field(default_factory=dict)
    role_confidence: dict[str, float] = Field(default_factory=dict)
    observed_states: list[str] = Field(default_factory=list)
    ttft_ms: int | None = None
    generation_ms: int | None = None
    stability_window_ms: int | None = None
    vision_used: bool = False
    unresolved_roles: list[str] = Field(default_factory=list)
    needs_human: bool = False
    notes: list[str] = Field(default_factory=list)

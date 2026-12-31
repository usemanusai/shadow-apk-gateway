"""Static UI candidate models produced by the UI lexicon analyzer."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from packages.core_schema.models.ui_taxonomy import ElementRole, UIFramework


class StaticCandidate(BaseModel):
    """A single static UI element candidate mapped to a semantic role."""

    model_config = ConfigDict(populate_by_name=True)

    role: ElementRole
    source: Literal[
        "resource_id",
        "string",
        "content_desc",
        "layout_node",
        "dex_string",
        "test_tag",
    ]
    value: str
    resource_name: str | None = None
    file_path: str | None = None
    line_number: int | None = None
    score: float = Field(ge=0.0, le=1.0)
    matched_pattern: str | None = None


class StaticCandidates(BaseModel):
    """Result of static UI lexicon analysis for one app."""

    model_config = ConfigDict(populate_by_name=True)

    package_name: str
    ui_framework: UIFramework = UIFramework.NATIVE_VIEW
    candidates: list[StaticCandidate] = Field(default_factory=list)
    role_scores: dict[str, float] = Field(default_factory=dict)
    generated_at: str

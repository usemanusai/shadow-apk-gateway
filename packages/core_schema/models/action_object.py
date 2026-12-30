"""ActionObject — Central model flowing from Layer 4 (Normalization) to Layer 5 (Gateway).

Every field that the gateway uses to execute a request must be present and validated here.
Downstream code must never accept a raw endpoint string.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class AuthType(StrEnum):
    """Authentication mechanisms an endpoint may require."""

    NONE = "none"
    BEARER = "bearer"
    BASIC = "basic"
    COOKIE = "cookie"
    APIKEY = "apikey"
    OAUTH2 = "oauth2"
    DEVICE_BOUND = "device_bound"


class ParamSchema(BaseModel):
    """Schema for a single parameter of an API action."""

    model_config = ConfigDict(populate_by_name=True)

    name: str
    location: Literal["path", "query", "header", "body", "cookie"]
    required: bool
    type: str = Field(description="JSON schema type: string, number, boolean, object, array")
    example: str | None = None
    description: str | None = None
    sensitive: bool = Field(
        default=False,
        description="True for tokens, passwords, device IDs — masked in audit logs",
    )


class EvidenceRef(BaseModel):
    """Reference to evidence supporting the existence of an action."""

    model_config = ConfigDict(populate_by_name=True)

    source_type: Literal["smali", "har", "pcap", "jsasset", "frida_trace"]
    file_path: str | None = None
    line_number: int | None = None
    timestamp_ms: int | None = None
    ui_activity: str | None = None
    ui_event: str | None = None


class ActionObject(BaseModel):
    """A single executable API action discovered from an Android application.

    Represents a normalized, validated API endpoint with all metadata needed
    for the gateway to execute it.
    """

    model_config = ConfigDict(populate_by_name=True)

    # Identity
    action_id: str = Field(description="Stable UUID, deterministic from host+path+method")
    source: Literal["static", "dynamic", "merged"]
    app_id: str
    package_name: str
    version_name: str
    version_code: int

    # HTTP specification
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]
    url_template: str = Field(description="RFC 6570-style template: /users/{user_id}/profile")
    base_url: str = Field(description="e.g., https://api.example.com")
    params: list[ParamSchema] = Field(default_factory=list)

    # Auth and dependencies
    auth_requirements: list[AuthType] = Field(default_factory=list)
    session_dependencies: list[str] = Field(
        default_factory=list,
        description="action_ids that must be executed first",
    )
    preconditions: list[str] = Field(
        default_factory=list,
        description="Human-readable precondition descriptions",
    )

    # Quality signals
    confidence_score: float = Field(ge=0.0, le=1.0, description="0.0–1.0 confidence")
    evidence: list[EvidenceRef] = Field(default_factory=list)
    risk_tags: list[str] = Field(
        default_factory=list,
        description='Tags: "login","payment","2fa","captcha","device_binding"',
    )

    # Behavioral metadata
    is_idempotent: bool | None = None
    is_paginated: bool | None = None
    pagination_pattern: str | None = Field(
        default=None,
        description='"cursor", "offset", "page"',
    )

    # Review workflow
    approved: bool = False
    approved_by: str | None = None
    notes: str | None = None

"""TraceRecord — Layer 3 output schema.

Emitted by the dynamic analyzer for every observed network request.
Frida hooks populate all mandatory fields; optional fields are filled by post-processing.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_serializer


class TraceRecord(BaseModel):
    """A single observed network request captured at runtime.

    Produced by Frida hooks and post-processed with UI context correlation.
    """

    model_config = ConfigDict(
        populate_by_name=True,
        ser_json_bytes="hex",
    )

    # Identity
    trace_id: str = Field(description="UUID for this trace record")
    app_id: str
    session_id: str = Field(description="One session per emulator run")
    timestamp_ms: int

    # Request
    method: str
    url: str = Field(description="Full URL as observed")
    request_headers: dict[str, str] = Field(default_factory=dict)
    request_body_raw: bytes | None = None
    request_body_parsed: dict | None = None

    # Response
    response_status: int | None = None
    response_headers: dict[str, str] | None = None
    response_body_raw: bytes | None = None
    response_body_parsed: dict | None = None
    response_time_ms: int | None = None

    # UI context captured at the moment of the request
    ui_activity: str | None = None
    ui_fragment: str | None = None
    ui_event_type: str | None = Field(
        default=None,
        description='"click", "scroll", "system", "background"',
    )
    ui_element_id: str | None = None

    # Code context from Frida stack trace
    call_stack: list[str] = Field(default_factory=list)
    invoking_class: str | None = None
    invoking_method: str | None = None

    # TLS status
    tls_intercepted: bool = False
    pinning_bypassed: bool = False

    @field_serializer("request_body_raw", "response_body_raw", when_used="json")
    @classmethod
    def _serialize_bytes_to_hex(cls, value: bytes | None, _info: Any) -> str | None:
        """Serialize bytes fields to hex strings for JSON output."""
        if value is None:
            return None
        return value.hex()

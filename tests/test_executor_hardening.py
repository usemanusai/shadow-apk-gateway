"""Tests for executor hardening: URL encoding, validation, retries, bodies."""

from unittest.mock import patch

import httpx
import pytest

from apps.gateway.src.executor import ExecutionRequest, Executor
from packages.core_schema.models.action_object import ActionObject, AuthType, ParamSchema


def _action(
    method: str = "GET",
    url_template: str = "/api/users/{id}",
    base_url: str = "https://api.example.com",
    params: list[ParamSchema] | None = None,
) -> ActionObject:
    return ActionObject(
        action_id="hardening-action",
        source="static",
        app_id="test",
        package_name="com.example",
        version_name="1.0",
        version_code=1,
        method=method,
        url_template=url_template,
        base_url=base_url,
        params=params or [],
        auth_requirements=[AuthType.NONE],
        confidence_score=0.8,
    )


class TestUrlBuilding:
    """Test URL templating and encoding."""

    def test_path_param_is_url_encoded(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="id", location="path", required=True, type="string"),
        ])
        url = executor._build_url(action, {"id": "../admin?x=1"})
        assert url == "https://api.example.com/api/users/..%2Fadmin%3Fx%3D1"

    def test_double_slash_join_normalized(self):
        executor = Executor()
        action = _action(url_template="/api/items", base_url="https://api.example.com/")
        assert executor._build_url(action, {}) == "https://api.example.com/api/items"

    def test_template_without_leading_slash(self):
        executor = Executor()
        action = _action(url_template="api/items", base_url="https://api.example.com")
        assert executor._build_url(action, {}) == "https://api.example.com/api/items"


class TestParamValidation:
    """Test parameter type validation."""

    def test_rejects_unknown_parameter(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="id", location="path", required=True, type="integer"),
        ])
        error = executor._validate_params(action, {"id": 1, "extra": "x"})
        assert error is not None
        assert "extra" in error

    def test_rejects_wrong_type(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="id", location="path", required=True, type="integer"),
        ])
        error = executor._validate_params(action, {"id": "not-an-int"})
        assert error is not None
        assert "integer" in error

    def test_rejects_bool_for_integer(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="id", location="path", required=True, type="integer"),
        ])
        assert executor._validate_params(action, {"id": True}) is not None

    def test_accepts_valid_types(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="id", location="path", required=True, type="integer"),
            ParamSchema(name="ratio", location="query", required=False, type="number"),
            ParamSchema(name="flag", location="query", required=False, type="boolean"),
            ParamSchema(name="tags", location="query", required=False, type="array"),
            ParamSchema(name="meta", location="body", required=False, type="object"),
        ])
        error = executor._validate_params(action, {
            "id": 5,
            "ratio": 1.5,
            "flag": True,
            "tags": ["a"],
            "meta": {"k": "v"},
        })
        assert error is None

    def test_optional_null_allowed(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="q", location="query", required=False, type="string"),
        ])
        assert executor._validate_params(action, {"q": None}) is None

    def test_required_null_rejected(self):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="q", location="query", required=True, type="string"),
        ])
        assert executor._validate_params(action, {"q": None}) is not None


class TestBodyBuilding:
    """Test request body assembly."""

    def test_flat_body(self):
        executor = Executor()
        action = _action(method="POST", params=[
            ParamSchema(name="username", location="body", required=True, type="string"),
            ParamSchema(name="password", location="body", required=True, type="string"),
        ])
        body = executor._build_body(action, {"username": "a", "password": "b"})
        assert body == {"username": "a", "password": "b"}

    def test_nested_object_body_sent_raw(self):
        executor = Executor()
        action = _action(method="POST", params=[
            ParamSchema(name="payload", location="body", required=True, type="object"),
        ])
        body = executor._build_body(action, {"payload": {"nested": {"x": 1}}})
        assert body == {"nested": {"x": 1}}

    def test_no_body_params_returns_none(self):
        executor = Executor()
        action = _action(method="GET")
        assert executor._build_body(action, {}) is None


class TestRetryBehaviour:
    """Test retry and backoff behaviour."""

    @pytest.mark.asyncio
    @patch("httpx.AsyncClient.request")
    async def test_retries_on_503_then_succeeds(self, mock_request):
        mock_request.side_effect = [
            httpx.Response(503, request=httpx.Request("GET", "https://api.example.com/x")),
            httpx.Response(
                200,
                json={"ok": True},
                request=httpx.Request("GET", "https://api.example.com/x"),
            ),
        ]
        executor = Executor(retry_backoff_seconds=0.0)
        action = _action(url_template="/x")
        result = await executor.execute(ExecutionRequest(action=action, retries=2))
        assert result.status_code == 200
        assert result.body == {"ok": True}
        assert mock_request.call_count == 2

    @pytest.mark.asyncio
    @patch("httpx.AsyncClient.request")
    async def test_returns_last_status_after_retryable_failures(self, mock_request):
        mock_request.side_effect = [
            httpx.Response(502, request=httpx.Request("GET", "https://api.example.com/x")),
            httpx.Response(502, request=httpx.Request("GET", "https://api.example.com/x")),
        ]
        executor = Executor(retry_backoff_seconds=0.0)
        action = _action(url_template="/x")
        result = await executor.execute(ExecutionRequest(action=action, retries=2))
        assert result.status_code == 502
        assert result.error is not None

    @pytest.mark.asyncio
    @patch("httpx.AsyncClient.request")
    async def test_validation_error_skips_http(self, mock_request):
        executor = Executor()
        action = _action(params=[
            ParamSchema(name="id", location="path", required=True, type="integer"),
        ])
        result = await executor.execute(ExecutionRequest(action=action, params={}))
        assert result.status_code == 400
        mock_request.assert_not_called()

    @pytest.mark.asyncio
    @patch("httpx.AsyncClient.request")
    async def test_correlation_id_passthrough(self, mock_request):
        mock_request.return_value = httpx.Response(
            200, json={}, request=httpx.Request("GET", "https://api.example.com/x")
        )
        executor = Executor()
        action = _action(url_template="/x")
        result = await executor.execute(
            ExecutionRequest(action=action, correlation_id="corr-123")
        )
        assert result.correlation_id == "corr-123"

"""OpenAI-compatible REST API for compiled runtime skills."""

from __future__ import annotations

import json
import os
import time
import uuid
from collections.abc import AsyncIterator

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from apps.analyzer.src.ui_device import DeviceError
from apps.runtime.src.controller import AuthRequiredError, SkillController, SkillRuntimeError
from apps.runtime.src.device_pool import DevicePool
from apps.runtime.src.skill_registry import SkillRegistry

DEFAULT_TIMEOUT_SEC = 180


class ChatMessage(BaseModel):
    role: str
    content: str | list[dict] | None = None


class ChatCompletionRequest(BaseModel):
    model: str
    messages: list[ChatMessage] = Field(default_factory=list)
    stream: bool = False
    new_session: bool = False
    timeout_sec: int = DEFAULT_TIMEOUT_SEC
    temperature: float | None = None
    max_tokens: int | None = None


def build_router(registry: SkillRegistry, pool: DevicePool | None = None) -> APIRouter:
    """Build the ``/v1`` router for the given registry and device pool."""
    router = APIRouter()
    device_pool = pool or DevicePool()

    def controller(skill_id: str) -> SkillController:
        spec = registry.get(skill_id)
        if spec is None:
            raise HTTPException(404, f"Unknown skill: {skill_id}")
        return SkillController(spec, device_pool)

    def check_auth(request: Request) -> None:
        expected = os.environ.get("GATEWAY_API_KEY", "").strip()
        if not expected:
            return
        provided = request.headers.get("x-api-key", "").strip()
        if not provided:
            authorization = request.headers.get("authorization", "")
            if authorization.lower().startswith("bearer "):
                provided = authorization[7:].strip()
        if provided != expected:
            raise HTTPException(401, "Invalid or missing API key")

    @router.get("/models")
    async def list_models(request: Request):
        check_auth(request)
        created = int(time.time())
        return {
            "object": "list",
            "data": [
                {
                    "id": skill["skill_id"],
                    "object": "model",
                    "created": created,
                    "owned_by": "apk2skill",
                    "display_name": skill["display_name"],
                    "package_name": skill["package_name"],
                    "capabilities": skill["capabilities"],
                }
                for skill in registry.list()
            ],
        }

    @router.post("/chat/completions")
    async def chat_completions(body: ChatCompletionRequest, request: Request):
        check_auth(request)
        skill_id, sub_model = _split_model(body.model)
        ctrl = controller(skill_id)
        prompt = _extract_prompt(body.messages)
        if not prompt:
            raise HTTPException(400, "No user message content provided")

        try:
            if body.stream:
                return StreamingResponse(
                    _stream_completion(
                        ctrl,
                        body.model,
                        prompt,
                        new_session=body.new_session,
                        model_query=sub_model,
                        timeout_sec=body.timeout_sec,
                    ),
                    media_type="text/event-stream",
                    headers={
                        "Cache-Control": "no-cache",
                        "Connection": "keep-alive",
                        "X-Accel-Buffering": "no",
                    },
                )
            result = await ctrl.send_prompt(
                prompt,
                new_session=body.new_session,
                model=sub_model,
                timeout_sec=body.timeout_sec,
            )
        except AuthRequiredError as exc:
            raise HTTPException(409, {"code": "auth_required", "message": str(exc)}) from exc
        except SkillRuntimeError as exc:
            raise HTTPException(409, {"code": "runtime_error", "message": str(exc)}) from exc
        except DeviceError as exc:
            raise HTTPException(503, {"code": "device_unavailable", "message": str(exc)}) from exc

        finish_reason = result.get("finish_reason", "stop")
        if finish_reason == "timeout":
            raise HTTPException(
                504,
                {
                    "code": "timeout",
                    "message": "Timed out waiting for the app response",
                    "partial_response": result.get("response", ""),
                },
            )
        if finish_reason == "error":
            raise HTTPException(
                502,
                {
                    "code": "runtime_error",
                    "message": "The app reported an error while generating the response",
                    "partial_response": result.get("response", ""),
                },
            )
        return _completion_payload(body.model, result, prompt)

    @router.post("/apps/{skill_id}/new_chat")
    async def new_chat(skill_id: str, request: Request):
        check_auth(request)
        try:
            return await controller(skill_id).new_chat()
        except AuthRequiredError as exc:
            raise HTTPException(409, {"code": "auth_required", "message": str(exc)}) from exc
        except SkillRuntimeError as exc:
            raise HTTPException(409, {"code": "runtime_error", "message": str(exc)}) from exc
        except DeviceError as exc:
            raise HTTPException(503, {"code": "device_unavailable", "message": str(exc)}) from exc

    @router.post("/apps/{skill_id}/stop")
    async def stop_generation(skill_id: str, request: Request):
        check_auth(request)
        try:
            return await controller(skill_id).stop_generation()
        except SkillRuntimeError as exc:
            raise HTTPException(409, {"code": "runtime_error", "message": str(exc)}) from exc
        except DeviceError as exc:
            raise HTTPException(503, {"code": "device_unavailable", "message": str(exc)}) from exc

    @router.get("/apps/{skill_id}/state")
    async def get_state(skill_id: str, request: Request):
        check_auth(request)
        try:
            return await controller(skill_id).get_state()
        except SkillRuntimeError as exc:
            raise HTTPException(409, {"code": "runtime_error", "message": str(exc)}) from exc
        except DeviceError as exc:
            raise HTTPException(503, {"code": "device_unavailable", "message": str(exc)}) from exc

    return router


def create_app(
    skills_dir: str | None = None,
    *,
    registry: SkillRegistry | None = None,
    pool: DevicePool | None = None,
) -> FastAPI:
    """Create a standalone FastAPI app serving the OpenAI-compatible runtime API."""
    resolved_dir = skills_dir or os.environ.get("GATEWAY_SKILLS_DIR", "./skills")
    skill_registry = registry or SkillRegistry(resolved_dir)
    if registry is None:
        skill_registry.load_all()
    app = FastAPI(
        title="apk2skill Runtime API",
        description="OpenAI-compatible runtime for compiled Android AI-chat skills",
        version="1.0.0",
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.include_router(build_router(skill_registry, pool), prefix="/v1")

    @app.get("/health")
    async def health():
        return {"status": "ok"}

    return app


def _split_model(model: str) -> tuple[str, str | None]:
    if ":" in model:
        skill_id, sub_model = model.split(":", 1)
        return skill_id.strip(), sub_model.strip() or None
    return model.strip(), None


def _extract_prompt(messages: list[ChatMessage]) -> str:
    for message in reversed(messages):
        if message.role != "user":
            continue
        content = message.content
        if isinstance(content, str):
            return content.strip()
        if isinstance(content, list):
            parts = [
                str(part.get("text", ""))
                for part in content
                if isinstance(part, dict) and part.get("type") in ("text", "input_text")
            ]
            return "\n".join(part for part in parts if part).strip()
    return ""


_OPENAI_FINISH_REASONS = frozenset(
    {"stop", "length", "tool_calls", "content_filter", "function_call"}
)


def _completion_payload(model: str, result: dict, prompt: str = "") -> dict:
    response = result.get("response", "")
    prompt_tokens = max(1, len(prompt) // 4)
    completion_tokens = max(1, len(response) // 4)
    finish_reason = result.get("finish_reason", "stop")
    if finish_reason not in _OPENAI_FINISH_REASONS:
        finish_reason = "stop"
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": response},
                "finish_reason": finish_reason,
            }
        ],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
        "x_apk2skill": {
            "duration_ms": result.get("duration_ms", 0),
            "extraction_method": result.get("extraction_method", "none"),
        },
    }


async def _stream_completion(
    ctrl: SkillController,
    model: str,
    prompt: str,
    *,
    new_session: bool,
    model_query: str | None,
    timeout_sec: int,
) -> AsyncIterator[str]:
    chunk_id = f"chatcmpl-{uuid.uuid4().hex}"
    created = int(time.time())
    sent = ""

    def chunk(delta: dict, finish_reason: str | None = None) -> str:
        payload = {
            "id": chunk_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "delta": delta,
                    "finish_reason": finish_reason,
                }
            ],
        }
        return f"data: {json.dumps(payload)}\n\n"

    try:
        async for event in ctrl.send_prompt_stream(
            prompt,
            new_session=new_session,
            model=model_query,
            timeout_sec=timeout_sec,
        ):
            if event.get("type") == "delta":
                delta = event.get("delta", "")
                if delta:
                    sent += delta
                    yield chunk({"content": delta})
            elif event.get("type") == "complete":
                finish_reason = event.get("finish_reason", "stop")
                if finish_reason in ("timeout", "error"):
                    error = {
                        "error": {
                            "message": f"Generation {finish_reason}",
                            "type": "timeout" if finish_reason == "timeout" else "runtime_error",
                            "code": finish_reason,
                        }
                    }
                    yield f"data: {json.dumps(error)}\n\n"
                    yield "data: [DONE]\n\n"
                    return
                response = event.get("response") or ""
                missing = ""
                if response and not sent:
                    missing = response
                elif response.startswith(sent):
                    missing = response[len(sent) :]
                if missing:
                    sent += missing
                    yield chunk({"content": missing})
                final_reason = (
                    finish_reason if finish_reason in _OPENAI_FINISH_REASONS else "stop"
                )
                yield chunk({}, final_reason)
                yield "data: [DONE]\n\n"
                return
    except (SkillRuntimeError, DeviceError) as exc:
        error = {"error": {"message": str(exc), "type": "runtime_error"}}
        yield f"data: {json.dumps(error)}\n\n"
        yield "data: [DONE]\n\n"
        return
    yield "data: [DONE]\n\n"

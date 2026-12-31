"""MCP server exposing the 8 apk2skill runtime tools via FastMCP."""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

from apps.runtime.src.controller import SkillController
from apps.runtime.src.device_pool import DevicePool
from apps.runtime.src.skill_registry import SkillRegistry

logger = logging.getLogger("shadow-apk-gateway.mcp_server")

TOOL_NAMES = (
    "list_available_apps",
    "get_app_state",
    "new_chat",
    "send_prompt",
    "stop_generation",
    "get_latest_response",
    "select_model",
    "attach_file",
)


def build_tool_functions(
    registry: SkillRegistry,
    pool: DevicePool | None = None,
) -> dict[str, Callable[..., Any]]:
    """Build the 8 runtime tool callables (independent of the MCP SDK)."""
    device_pool = pool or DevicePool()

    def controller(skill_id: str) -> SkillController:
        spec = registry.get(skill_id)
        if spec is None:
            raise ValueError(f"Unknown skill: {skill_id}")
        return SkillController(spec, device_pool)

    async def list_available_apps() -> list[dict]:
        """List compiled AI-chat runtime skills available on this host."""
        return registry.list()

    async def get_app_state(skill_id: str) -> dict:
        """Return the current AppState of the app behind *skill_id*."""
        return await controller(skill_id).get_state()

    async def new_chat(skill_id: str) -> dict:
        """Start a fresh chat session in the app behind *skill_id*."""
        return await controller(skill_id).new_chat()

    async def send_prompt(
        skill_id: str,
        prompt: str,
        new_session: bool = False,
        model: str | None = None,
        timeout_sec: int = 180,
    ) -> dict:
        """Send a prompt to the app and return the assistant response."""
        return await controller(skill_id).send_prompt(
            prompt, new_session=new_session, model=model, timeout_sec=timeout_sec
        )

    async def stop_generation(skill_id: str) -> dict:
        """Interrupt an in-flight generation and return the partial response."""
        return await controller(skill_id).stop_generation()

    async def get_latest_response(skill_id: str) -> dict:
        """Extract the latest assistant response from the current screen."""
        return await controller(skill_id).get_latest_response()

    async def select_model(skill_id: str, model_query: str) -> dict:
        """Open the model picker and select the model matching *model_query*."""
        return await controller(skill_id).select_model(model_query)

    async def attach_file(skill_id: str, local_file_path: str) -> dict:
        """Push a local file to the device and tap the attach-media control."""
        return await controller(skill_id).attach_file(local_file_path)

    return {
        "list_available_apps": list_available_apps,
        "get_app_state": get_app_state,
        "new_chat": new_chat,
        "send_prompt": send_prompt,
        "stop_generation": stop_generation,
        "get_latest_response": get_latest_response,
        "select_model": select_model,
        "attach_file": attach_file,
    }


def create_mcp_server(registry: SkillRegistry, pool: DevicePool | None = None):
    """Create a FastMCP server with the 8 runtime tools registered."""
    try:
        from mcp.server.fastmcp import FastMCP
    except ImportError as exc:
        raise RuntimeError(
            "The 'mcp' package is required for the MCP server. "
            "Install it with: pip install 'shadow-apk-gateway[uichat]'"
        ) from exc

    mcp = FastMCP("apk2skill")
    tools = build_tool_functions(registry, pool)
    for name, fn in tools.items():
        mcp.tool(name=name)(fn)
    return mcp


def run_mcp(
    registry: SkillRegistry,
    *,
    transport: str = "stdio",
    port: int = 17382,
) -> None:
    """Run the MCP server over stdio or streamable HTTP."""
    mcp = create_mcp_server(registry)
    if transport == "stdio":
        mcp.run(transport="stdio")
        return
    if transport in ("http", "streamable-http"):
        mcp.settings.port = port
        mcp.run(transport="streamable-http")
        return
    raise ValueError(f"Unsupported MCP transport: {transport}")

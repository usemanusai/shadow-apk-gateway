"""Runtime skill helpers for the console API.

Builds the camelCase skill DTOs, MCP server configuration and the MCP setup
guide for compiled apk2skill runtime skills. The guide mirrors the
`apk2skill serve-mcp` tool surface exposed by `apps.runtime.src.mcp_server`.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from packages.core_schema.models.skill_spec import SkillSpec

RUNTIME_MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_available_apps",
        "description": "List compiled runtime skills available on this host.",
        "inputs": [],
    },
    {
        "name": "get_app_state",
        "description": "Detect the current AppState (IDLE_EMPTY, STREAMING, AUTH_REQUIRED, ...).",
        "inputs": ["skill_id"],
    },
    {
        "name": "new_chat",
        "description": "Start a fresh chat session in the target app.",
        "inputs": ["skill_id"],
    },
    {
        "name": "send_prompt",
        "description": "Send a prompt and return the assistant response.",
        "inputs": ["skill_id", "prompt", "new_session", "model", "timeout_sec"],
    },
    {
        "name": "stop_generation",
        "description": "Interrupt an in-flight generation and return the partial response.",
        "inputs": ["skill_id"],
    },
    {
        "name": "get_latest_response",
        "description": "Extract the latest assistant response from the current screen.",
        "inputs": ["skill_id"],
    },
    {
        "name": "select_model",
        "description": "Open the model picker and select the model matching a query.",
        "inputs": ["skill_id", "model_query"],
    },
    {
        "name": "attach_file",
        "description": "Push a local file to the device and tap the attach-media control.",
        "inputs": ["skill_id", "local_file_path"],
    },
]


def skill_summary(spec: SkillSpec, path: str | Path | None = None) -> dict[str, Any]:
    """Return the camelCase console DTO for one compiled runtime skill."""
    front = spec.frontmatter
    return {
        "skillId": front.skill_id,
        "displayName": front.display_name,
        "packageName": front.package_name,
        "launcherActivity": front.launcher_activity,
        "appVersion": front.app_version,
        "uiFramework": front.ui_framework.value,
        "verifiedDynamically": front.verified_dynamically,
        "generatedAt": front.generated_at,
        "capabilities": list(front.capabilities),
        "path": str(path) if path else "",
    }


def build_mcp_config(
    skill_id: str,
    skills_dir: str | Path,
    device_serial: str | None = None,
) -> dict[str, Any]:
    """Build the MCP client configuration for the apk2skill runtime server."""
    env: dict[str, str] = {}
    if device_serial:
        env["GATEWAY_RUNTIME_DEVICE"] = device_serial
    server: dict[str, Any] = {
        "command": "apk2skill",
        "args": ["serve-mcp", "--skills-dir", str(skills_dir)],
    }
    if env:
        server["env"] = env
    return {"mcpServers": {"apk2skill": server}, "skillId": skill_id}


def build_mcp_instructions(
    spec: SkillSpec,
    skills_dir: str | Path,
    device_serial: str | None = None,
) -> str:
    """Build the markdown setup guide for the apk2skill runtime MCP server."""
    front = spec.frontmatter
    lines = [
        "## Install and Configure the apk2skill Runtime MCP Server",
        "",
        f"> **Skill:** `{front.skill_id}` — {front.display_name} (`{front.package_name}`)",
        ">",
        "> The `apk2skill` MCP server exposes a compiled AI-chat runtime skill as 8 tools "
        "that drive the app on a device/emulator. Use it when an AI agent should talk to an "
        "AI-chat Android app through its UI instead of modifying the APK.",
        "",
        "### Prerequisites",
        "",
        "- `shadow-apk-gateway` installed with the `[uichat]` extra: "
        "`pip install -e \".[uichat]\"` (adds `uiautomator2`, `adbutils`, `Pillow`, `mcp`).",
        f"- The compiled runtime skill under `{skills_dir}/{front.skill_id}/SKILL.md`.",
        "- An Android device or emulator attached via ADB (`adb devices`), with the target app "
        "installed and logged in.",
        "",
        "### Configure in Your AI IDE",
        "",
        "```json",
        "{",
        '  "mcpServers": {',
        '    "apk2skill": {',
        '      "command": "apk2skill",',
        f'      "args": ["serve-mcp", "--skills-dir", "{skills_dir}"],',
    ]
    if device_serial:
        lines.extend(
            [
                '      "env": {',
                f'        "GATEWAY_RUNTIME_DEVICE": "{device_serial}"',
                "      }",
            ]
        )
    lines.extend(
        [
            "    }",
            "  }",
            "}",
            "```",
            "",
            "For streamable HTTP instead of stdio: `apk2skill serve-mcp --skills-dir "
            + str(skills_dir)
            + " --transport http --port 17382`.",
            "",
            "### Available apk2skill Runtime Tools",
            "",
            "| Tool | Description | Key Inputs |",
            "|------|-------------|------------|",
        ]
    )
    for tool in RUNTIME_MCP_TOOLS:
        inputs = ", ".join(f"`{name}`" for name in tool["inputs"]) or "—"
        lines.append(f"| `{tool['name']}` | {tool['description']} | {inputs} |")
    lines.extend(
        [
            "",
            "### Verify the apk2skill Runtime MCP Server",
            "",
            "After configuration, reload/refresh your AI IDE so it discovers the new MCP server. "
            "Then verify:",
            "",
            "1. Run `list_available_apps` — confirm your compiled skill appears.",
            f"2. Run `get_app_state` with `{front.skill_id}` — confirm a state such as "
            "`IDLE_EMPTY` is returned.",
            "3. Run `send_prompt` with a short prompt — confirm a response is returned.",
            "",
            "> **Note:** If the app requires login, complete it manually on the device first; "
            "the runtime never automates credentials.",
            "",
        ]
    )
    return "\n".join(lines)


def build_mcp_payload(
    spec: SkillSpec,
    skills_dir: str | Path,
    device_serial: str | None = None,
) -> dict[str, Any]:
    """Return the complete MCP setup payload for one skill."""
    front = spec.frontmatter
    return {
        "skillId": front.skill_id,
        "displayName": front.display_name,
        "packageName": front.package_name,
        "skillsDir": str(skills_dir),
        "config": build_mcp_config(front.skill_id, skills_dir, device_serial),
        "instructions": build_mcp_instructions(spec, skills_dir, device_serial),
        "tools": RUNTIME_MCP_TOOLS,
    }


def verification_dto(report: Any) -> dict[str, Any]:
    """Map a VerificationReport into the camelCase console DTO."""
    return {
        "ok": bool(report.ok),
        "issues": list(report.issues),
        "rolesResolved": dict(report.roles_resolved),
        "rolesMissing": list(report.roles_missing),
        "verifiedDynamically": bool(report.verified_dynamically),
    }

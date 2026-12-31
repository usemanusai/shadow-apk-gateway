"""Tests for the runtime controller, OpenAI-compatible REST API, and MCP tools."""

import json

import pytest
from fastapi.testclient import TestClient

from apps.analyzer.src.ui_device import FakeDevice
from apps.gateway.src.skill_compiler import write_skill
from apps.runtime.src.controller import AuthRequiredError, SkillController
from apps.runtime.src.device_pool import DevicePool
from apps.runtime.src.mcp_server import TOOL_NAMES, build_tool_functions, create_mcp_server
from apps.runtime.src.rest_api import create_app
from apps.runtime.src.skill_registry import SkillRegistry
from packages.core_schema.models.skill_spec import RoleSelectors
from packages.core_schema.models.ui_taxonomy import ElementRole, SelectorCandidate, SelectorType
from tests.ui_helpers import FakeClock, make_chat_device, make_skill_spec, xml


def _pool_with(device: FakeDevice) -> DevicePool:
    pool = DevicePool(default_serial=device.serial, device_factory=lambda _serial: device)
    pool.register_device(device)
    return pool


def _registry(tmp_path) -> SkillRegistry:
    write_skill(make_skill_spec(), tmp_path / "skills")
    registry = SkillRegistry(tmp_path / "skills")
    registry.load_all()
    return registry


@pytest.mark.asyncio
async def test_controller_send_prompt():
    device = make_chat_device()
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    result = await controller.send_prompt("Hello")
    assert result["response"] == "1. First\n2. Second\n3. Third"
    assert result["finish_reason"] == "stop"
    assert result["extraction_method"] == "clipboard_copy"
    assert result["duration_ms"] >= 0
    assert "KEYCODE_PASTE" in device.presses


@pytest.mark.asyncio
async def test_controller_get_state_and_new_chat():
    device = make_chat_device()
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    state = await controller.get_state()
    assert state["state"] == "IDLE_EMPTY"
    assert state["skill_id"] == "example-chat-android"

    device.snapshots = [xml("completed")]

    def on_tap(x: int, y: int) -> None:
        if 24 <= x <= 144 and 80 <= y <= 200:
            device.snapshots = [xml("idle")]

    device.on_tap = on_tap
    result = await controller.new_chat()
    assert result["status"] == "ok"
    assert result["state"] == "IDLE_EMPTY"


@pytest.mark.asyncio
async def test_controller_stop_generation():
    device = FakeDevice(serial="fake", snapshots=[xml("streaming_1")])

    def on_tap(x: int, y: int) -> None:
        if 900 <= x <= 1040 and 2060 <= y <= 2200:
            device.snapshots = [xml("stopped")]

    device.on_tap = on_tap
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    result = await controller.stop_generation()
    assert result["status"] == "stopped"
    assert result["partial_response"] == "1. First"


@pytest.mark.asyncio
async def test_controller_auth_required():
    device = FakeDevice(serial="fake", snapshots=[xml("auth")])
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    state = await controller.get_state()
    assert state["state"] == "AUTH_REQUIRED"
    with pytest.raises(AuthRequiredError):
        await controller.send_prompt("Hello")


@pytest.mark.asyncio
async def test_controller_attach_file(tmp_path):
    skill = make_skill_spec()
    skill.selectors[ElementRole.ACTION_ATTACH_MEDIA] = RoleSelectors(
        confidence=0.9,
        selectors=[
            SelectorCandidate(
                type=SelectorType.RESOURCE_ID, value="com.example.chat:id/attach"
            )
        ],
    )
    attach_xml = xml("idle").replace(
        'resource-id="com.example.chat:id/new_chat"',
        'resource-id="com.example.chat:id/attach"',
    )
    device = FakeDevice(serial="fake", snapshots=[attach_xml])
    clock = FakeClock()
    controller = SkillController(
        skill, _pool_with(device), serial="fake", sleep=clock.sleep, clock=clock.clock
    )
    local_file = tmp_path / "note.txt"
    local_file.write_text("hello", encoding="utf-8")
    result = await controller.attach_file(str(local_file))
    assert result["status"] == "ok"
    assert result["remote_path"] == "/sdcard/Download/note.txt"
    assert device.pushed == [(str(local_file), "/sdcard/Download/note.txt")]


def test_rest_api_models_and_completion(tmp_path):
    device = make_chat_device()
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)

    models = client.get("/v1/models")
    assert models.status_code == 200
    data = models.json()["data"]
    assert data[0]["id"] == "example-chat-android"
    assert "send_message" in data[0]["capabilities"]

    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": "Hello"}],
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"]["content"] == "1. First\n2. Second\n3. Third"
    assert body["choices"][0]["finish_reason"] == "stop"
    assert body["x_apk2skill"]["extraction_method"] == "clipboard_copy"


def test_rest_api_streaming_sse(tmp_path):
    device = make_chat_device()
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)

    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": "Hello"}],
            "stream": True,
        },
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    lines = [line for line in response.text.splitlines() if line.startswith("data: ")]
    assert lines[-1] == "data: [DONE]"
    chunks = [json.loads(line[len("data: ") :]) for line in lines[:-1]]
    deltas = "".join(
        chunk["choices"][0]["delta"].get("content", "")
        for chunk in chunks
        if chunk.get("choices")
    )
    assert deltas == "1. First\n2. Second\n3. Third"
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"


def test_rest_api_state_and_new_chat(tmp_path):
    device = make_chat_device()
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)

    state = client.get("/v1/apps/example-chat-android/state")
    assert state.status_code == 200
    assert state.json()["state"] == "IDLE_EMPTY"

    new_chat = client.post("/v1/apps/example-chat-android/new_chat")
    assert new_chat.status_code == 200
    assert new_chat.json()["status"] == "ok"


def test_rest_api_unknown_skill_404(tmp_path):
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(make_chat_device()))
    client = TestClient(app)
    response = client.post(
        "/v1/chat/completions",
        json={"model": "missing-skill", "messages": [{"role": "user", "content": "Hi"}]},
    )
    assert response.status_code == 404


def test_rest_api_auth_required_409(tmp_path):
    device = FakeDevice(serial="fake", snapshots=[xml("auth")])
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)
    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": "Hi"}],
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "auth_required"


@pytest.mark.asyncio
async def test_mcp_tool_functions(tmp_path):
    device = make_chat_device()
    registry = _registry(tmp_path)
    tools = build_tool_functions(registry, _pool_with(device))
    assert set(tools) == set(TOOL_NAMES)

    apps = await tools["list_available_apps"]()
    assert apps[0]["skill_id"] == "example-chat-android"

    state = await tools["get_app_state"]("example-chat-android")
    assert state["state"] == "IDLE_EMPTY"

    result = await tools["send_prompt"]("example-chat-android", "Hello")
    assert result["response"] == "1. First\n2. Second\n3. Third"
    assert result["finish_reason"] == "stop"

    with pytest.raises(ValueError):
        await tools["get_app_state"]("missing-skill")


def test_mcp_server_registers_eight_tools(tmp_path):
    registry = _registry(tmp_path)
    mcp = create_mcp_server(registry, _pool_with(make_chat_device()))
    names = {tool.name for tool in mcp._tool_manager.list_tools()}
    assert names == set(TOOL_NAMES)


@pytest.mark.asyncio
async def test_controller_get_state_reports_foreground_package():
    device = FakeDevice(serial="fake", snapshots=[xml("idle")], activity="com.other.app/.Main")
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    state = await controller.get_state()
    assert state["foreground_package"] == "com.other.app"
    assert state["activity"] == "com.other.app/.Main"

    device.activity = None
    state = await controller.get_state()
    assert state["foreground_package"] is None


@pytest.mark.asyncio
async def test_controller_rechecks_auth_after_launch():
    device = FakeDevice(
        serial="fake",
        snapshots=["<hierarchy rotation='0'></hierarchy>", xml("auth")],
    )
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    with pytest.raises(AuthRequiredError):
        await controller.send_prompt("Hello")
    assert device.started_apps == [("com.example.chat", "com.example.chat.MainActivity")]


@pytest.mark.asyncio
async def test_controller_clipboard_failure_falls_back_to_input_text():
    from apps.analyzer.src.ui_device import DeviceError

    device = make_chat_device()

    def fail_clipboard(text: str) -> None:
        raise DeviceError("clipboard unavailable")

    device.set_clipboard = fail_clipboard
    clock = FakeClock()
    controller = SkillController(
        make_skill_spec(),
        _pool_with(device),
        serial="fake",
        sleep=clock.sleep,
        clock=clock.clock,
    )
    result = await controller.send_prompt("Hello")
    assert result["response"] == "1. First\n2. Second\n3. Third"
    assert device.texts == ["Hello"]
    assert "KEYCODE_PASTE" not in device.presses


def test_rest_api_usage_uses_prompt_length(tmp_path):
    device = make_chat_device()
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)
    prompt = "Hello " * 40
    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": prompt}],
        },
    )
    assert response.status_code == 200
    usage = response.json()["usage"]
    assert usage["prompt_tokens"] == max(1, len(prompt.strip()) // 4)
    assert usage["completion_tokens"] == max(1, len("1. First\n2. Second\n3. Third") // 4)
    assert usage["total_tokens"] == usage["prompt_tokens"] + usage["completion_tokens"]


def test_rest_api_timeout_maps_to_504(tmp_path):
    skill = make_skill_spec()
    skill.wait_profile.poll_interval_ms = 50
    device = FakeDevice(serial="fake", snapshots=[xml("idle")])
    registry = SkillRegistry(tmp_path / "skills")
    write_skill(skill, tmp_path / "skills")
    registry.load_all()
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)

    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": "Hello"}],
            "timeout_sec": 1,
        },
    )
    assert response.status_code == 504
    assert response.json()["detail"]["code"] == "timeout"

    stream = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": "Hello"}],
            "timeout_sec": 1,
            "stream": True,
        },
    )
    assert stream.status_code == 200
    lines = [line for line in stream.text.splitlines() if line.startswith("data: ")]
    assert lines[-1] == "data: [DONE]"
    error_payload = json.loads(lines[0][len("data: ") :])
    assert error_payload["error"]["type"] == "timeout"


def test_rest_api_stream_emits_final_text_without_deltas(tmp_path):
    xml_text = (
        '<hierarchy rotation="0">'
        '<node index="0" text="" resource-id="" class="android.widget.FrameLayout" '
        'bounds="[0,0][1080,2400]">'
        '<node index="0" text="" resource-id="com.example.chat:id/message_list" '
        'class="androidx.recyclerview.widget.RecyclerView" scrollable="true" '
        'bounds="[0,220][1080,2000]">'
        '<node index="0" text="" resource-id="com.example.chat:id/response" '
        'class="android.widget.LinearLayout" bounds="[40,300][1040,900]">'
        '<node index="0" text="full answer" resource-id="com.example.chat:id/response_text" '
        'class="android.widget.TextView" bounds="[40,300][1040,900]" />'
        "</node></node>"
        '<node index="1" text="" resource-id="com.example.chat:id/copy" '
        'class="android.widget.ImageButton" content-desc="Copy" clickable="true" '
        'bounds="[900,920][1000,1020]" />'
        '<node index="2" text="" resource-id="com.example.chat:id/input" '
        'class="android.widget.EditText" clickable="true" bounds="[40,2060][860,2200]" />'
        '<node index="3" text="" resource-id="com.example.chat:id/send" '
        'class="android.widget.ImageButton" clickable="true" bounds="[900,2060][1040,2200]" />'
        "</node></hierarchy>"
    )
    skill = make_skill_spec()
    skill.wait_profile.response_extraction.prefer_clipboard_copy = False
    device = FakeDevice(serial="fake", snapshots=[xml_text])
    registry = SkillRegistry(tmp_path / "skills")
    write_skill(skill, tmp_path / "skills")
    registry.load_all()
    app = create_app(registry=registry, pool=_pool_with(device))
    client = TestClient(app)

    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "example-chat-android",
            "messages": [{"role": "user", "content": "Hello"}],
            "stream": True,
        },
    )
    assert response.status_code == 200
    lines = [line for line in response.text.splitlines() if line.startswith("data: ")]
    assert lines[-1] == "data: [DONE]"
    chunks = [json.loads(line[len("data: ") :]) for line in lines[:-1]]
    deltas = "".join(
        chunk["choices"][0]["delta"].get("content", "")
        for chunk in chunks
        if chunk.get("choices")
    )
    assert deltas == "full answer"
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"


def test_rest_api_health_is_auth_exempt(tmp_path, monkeypatch):
    monkeypatch.setenv("GATEWAY_API_KEY", "secret-key")
    registry = _registry(tmp_path)
    app = create_app(registry=registry, pool=_pool_with(make_chat_device()))
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    assert client.get("/v1/models").status_code == 401


def test_skill_registry_skips_invalid_utf8(tmp_path):
    skills_dir = tmp_path / "skills"
    write_skill(make_skill_spec(), skills_dir)
    bad_dir = skills_dir / "broken"
    bad_dir.mkdir(parents=True)
    (bad_dir / "SKILL.md").write_bytes(b"\xff\xfe\x00")
    registry = SkillRegistry(skills_dir)
    assert registry.load_all() == 1
    assert registry.get("example-chat-android") is not None


def test_skill_registry_auto_refreshes(tmp_path):
    skills_dir = tmp_path / "skills"
    registry = SkillRegistry(skills_dir)
    assert registry.load_all() == 0
    write_skill(make_skill_spec(), skills_dir)
    assert registry.get("example-chat-android") is not None
    assert registry.list()[0]["skill_id"] == "example-chat-android"

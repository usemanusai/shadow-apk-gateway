"""Tests for UI hierarchy parsing, diffing, and role promotion."""

from apps.analyzer.src.ui_diff import (
    diff_snapshots,
    node_center,
    parse_hierarchy,
    promote_roles,
    scrollable_ancestor,
)
from packages.core_schema.models.ui_taxonomy import ElementRole
from tests.ui_helpers import xml


def _nodes(name: str):
    return parse_hierarchy(xml(name), 1080, 2400)


def test_parse_hierarchy_fields():
    nodes = _nodes("idle")
    assert len(nodes) == 5
    root = nodes[0]
    assert root.parent_index is None
    assert root.depth == 0
    input_node = next(n for n in nodes if n.resource_id == "com.example.chat:id/input")
    assert input_node.editable is True
    assert input_node.content_desc == "Message"
    assert input_node.normalized_bounds is not None
    assert node_center(input_node) == (450, 2130)
    message_list = next(n for n in nodes if n.resource_id == "com.example.chat:id/message_list")
    assert message_list.scrollable is True


def test_diff_idle_to_composing():
    before = _nodes("idle")
    after = _nodes("composing")
    diff = diff_snapshots(before, after)
    assert any(n.resource_id == "com.example.chat:id/send" for n in diff.enabled_transitions)
    assert any(old == "" and new == "Hello" for _, old, new in diff.text_mutations)


def test_promote_roles_streaming():
    composing = _nodes("composing")
    streaming = _nodes("streaming_1")
    diff = diff_snapshots(composing, streaming)
    promoted = promote_roles(diff, composing, streaming)
    assert promoted[ElementRole.ACTION_STOP_GENERATION] >= 0.8
    assert promoted[ElementRole.CONTAINER_LATEST_RESPONSE] >= 0.8
    assert promoted[ElementRole.CONTAINER_MESSAGE_LIST] >= 0.8


def test_promote_roles_growing_text():
    first = _nodes("streaming_1")
    second = _nodes("streaming_2")
    diff = diff_snapshots(first, second)
    assert any(n.resource_id == "com.example.chat:id/response" for n in diff.grew_text_nodes)
    promoted = promote_roles(diff, first, second)
    assert promoted[ElementRole.CONTAINER_LATEST_RESPONSE] >= 0.8


def test_promote_roles_completed_actions():
    streaming = _nodes("streaming_2")
    completed = _nodes("completed")
    diff = diff_snapshots(streaming, completed)
    promoted = promote_roles(diff, streaming, completed)
    assert promoted[ElementRole.ACTION_COPY_RESPONSE] >= 0.8
    assert promoted[ElementRole.ACTION_REGENERATE] >= 0.8


def test_scrollable_ancestor():
    nodes = _nodes("streaming_1")
    response = next(n for n in nodes if n.resource_id == "com.example.chat:id/response")
    ancestor = scrollable_ancestor(response, nodes)
    assert ancestor is not None
    assert ancestor.resource_id == "com.example.chat:id/message_list"


def _row_xml(rows: list[str]) -> str:
    body = "".join(
        f'<node index="{i}" text="{text}" resource-id="com.example.chat:id/message" '
        f'class="android.widget.TextView" clickable="false" enabled="true" '
        f'bounds="[0,{100 + i * 100}][1080,{180 + i * 100}]" />'
        for i, text in enumerate(rows)
    )
    return (
        '<hierarchy rotation="0">'
        '<node index="0" text="" resource-id="com.example.chat:id/message_list" '
        'class="androidx.recyclerview.widget.RecyclerView" scrollable="true" '
        'bounds="[0,0][1080,2000]">'
        f"{body}</node></hierarchy>"
    )


def test_diff_preserves_repeated_resource_ids():
    before = parse_hierarchy(_row_xml(["Old answer", "Second answer"]), 1080, 2400)
    after = parse_hierarchy(_row_xml(["New answer", "Second answer"]), 1080, 2400)
    diff = diff_snapshots(before, after)
    assert any(old == "Old answer" and new == "New answer" for _, old, new in diff.text_mutations)

    appended = parse_hierarchy(
        _row_xml(["New answer", "Second answer", "Third answer"]), 1080, 2400
    )
    diff_append = diff_snapshots(after, appended)
    assert any(node.text == "Third answer" for node in diff_append.appeared)
    assert diff_append.disappeared == []

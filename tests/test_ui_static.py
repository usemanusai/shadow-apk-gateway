"""Tests for the static UI lexicon analyzer."""

from apps.extractor.src.ui_lexicon import best_role_for_text, is_obfuscated_id, score_text
from apps.extractor.src.ui_static import run_ui_static_analysis
from packages.core_schema.models.ui_taxonomy import ElementRole
from tests.ui_helpers import make_manifest


def test_lexicon_basic_roles():
    assert best_role_for_text("New chat")[0] == ElementRole.ACTION_NEW_CHAT
    assert best_role_for_text("Send")[0] == ElementRole.ACTION_SEND
    assert best_role_for_text("Stop generating")[0] == ElementRole.ACTION_STOP_GENERATION
    assert best_role_for_text("Copy")[0] == ElementRole.ACTION_COPY_RESPONSE
    assert best_role_for_text("Regenerate")[0] == ElementRole.ACTION_REGENERATE
    assert best_role_for_text("Sign in to continue")[0] == ElementRole.GATE_AUTH_REQUIRED
    assert best_role_for_text("Rate limit reached. Try again later.")[0] == (
        ElementRole.BANNER_ERROR_OR_LIMIT
    )


def test_lexicon_obfuscated_ids():
    assert is_obfuscated_id("a1") is True
    assert is_obfuscated_id("com.example.chat:id/a1") is True
    assert is_obfuscated_id("com.example.chat:id/send") is False
    assert is_obfuscated_id("message_list") is False


def test_score_text_returns_pattern():
    score, pattern = score_text("Send", ElementRole.ACTION_SEND)
    assert score >= 0.9
    assert pattern is not None


def test_static_analysis_finds_roles():
    candidates = run_ui_static_analysis(make_manifest())
    roles = {c.role for c in candidates.candidates}
    assert ElementRole.INPUT_PROMPT in roles
    assert ElementRole.ACTION_SEND in roles
    assert ElementRole.ACTION_NEW_CHAT in roles
    assert ElementRole.ACTION_STOP_GENERATION in roles
    assert ElementRole.ACTION_COPY_RESPONSE in roles
    assert ElementRole.ACTION_REGENERATE in roles
    assert ElementRole.ACTION_MODEL_SELECTOR in roles
    assert ElementRole.GATE_AUTH_REQUIRED in roles
    assert ElementRole.BANNER_ERROR_OR_LIMIT in roles
    assert ElementRole.CONTAINER_MESSAGE_LIST in roles
    assert ElementRole.ACTION_ATTACH_MEDIA in roles
    assert candidates.role_scores["INPUT_PROMPT"] > 0.5


def test_static_analysis_penalizes_obfuscated_id():
    candidates = run_ui_static_analysis(make_manifest())
    obfuscated = [
        c
        for c in candidates.candidates
        if c.resource_name == "a1" and c.role == ElementRole.ACTION_COPY_RESPONSE
    ]
    assert obfuscated
    assert all(c.score <= 0.6 for c in obfuscated)


def test_static_analysis_sources():
    candidates = run_ui_static_analysis(make_manifest())
    sources = {c.source for c in candidates.candidates}
    assert "string" in sources
    assert "layout_node" in sources
    assert "dex_string" in sources
    assert "test_tag" in sources


def test_static_analysis_preserves_android_namespace(tmp_path):
    from packages.core_schema.models.ingest_manifest import IngestManifest

    layout_dir = tmp_path / "res" / "layout"
    layout_dir.mkdir(parents=True)
    (layout_dir / "input.xml").write_text(
        '<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android">'
        '<EditText android:id="@android:id/input" android:hint="Message" />'
        "</LinearLayout>",
        encoding="utf-8",
    )
    manifest = IngestManifest(
        apk_sha256="0" * 64,
        package_name="com.example.chat",
        decompiled_root=str(tmp_path),
        res_dirs=[str(tmp_path / "res")],
    )
    candidates = run_ui_static_analysis(manifest)
    input_values = [
        c.value for c in candidates.candidates if c.role == ElementRole.INPUT_PROMPT
    ]
    assert "android:id/input" in input_values

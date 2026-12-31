"""Weighted UI lexicon mapping text signals to semantic element roles."""

from __future__ import annotations

import re

from packages.core_schema.models.ui_taxonomy import ElementRole

# (regex, weight) pairs per role. Weights are 0..1 confidence contributions.
ROLE_PATTERNS: dict[ElementRole, list[tuple[str, float]]] = {
    ElementRole.INPUT_PROMPT: [
        (r"(?i)(type a message|send a message|ask anything|ask a question|message\.\.\.)", 0.9),
        (r"(?i)\b(message|prompt|ask|chat input|compose)\b", 0.6),
    ],
    ElementRole.ACTION_SEND: [
        (r"(?i)^\s*(send|submit|send message|send now|ask|go)\s*$", 0.9),
        (r"(?i)\b(send|submit)\b", 0.55),
    ],
    ElementRole.ACTION_STOP_GENERATION: [
        (r"(?i)^\s*(stop|cancel|interrupt|stop generating|stop response|stop streaming)\s*$", 0.9),
        (r"(?i)\b(stop generating|stop response|stop streaming|stop)\b", 0.6),
    ],
    ElementRole.ACTION_NEW_CHAT: [
        (r"(?i)(new[_\s-]?chat|new[_\s-]?conversation|start[_\s-]?new[_\s-]?chat)", 0.9),
        (r"(?i)(compose[_\s-]?chat|create[_\s-]?chat|new[_\s-]?thread|start[_\s-]?chat)", 0.8),
    ],
    ElementRole.CONTAINER_MESSAGE_LIST: [
        (r"(?i)(message[_\s-]?list|chat[_\s-]?list|conversation[_\s-]?list)", 0.9),
        (r"(?i)(chat[_\s-]?recycler|messages|conversation|chat[_\s-]?view)", 0.6),
    ],
    ElementRole.CONTAINER_LATEST_RESPONSE: [
        (r"(?i)(latest[_\s-]?response|assistant[_\s-]?message|response[_\s-]?text)", 0.9),
        (r"(?i)(answer[_\s-]?text|markdown[_\s-]?body|response[_\s-]?container)", 0.7),
    ],
    ElementRole.ACTION_COPY_RESPONSE: [
        (r"(?i)^\s*(copy|copy response|copy text|copy message|copy markdown)\s*$", 0.9),
        (r"(?i)\bcopy\b", 0.55),
    ],
    ElementRole.ACTION_REGENERATE: [
        (r"(?i)(regenerate|re-?generate|retry|try again|refresh response)", 0.85),
    ],
    ElementRole.ACTION_OPEN_SIDEBAR: [
        (r"(?i)(open[_\s-]?drawer|navigation[_\s-]?menu|sidebar|hamburger)", 0.85),
        (r"(?i)(drawer|history|menu)\b", 0.55),
    ],
    ElementRole.CONTAINER_HISTORY_LIST: [
        (r"(?i)(history[_\s-]?list|chat[_\s-]?history|conversation[_\s-]?history)", 0.9),
        (r"(?i)(recent[_\s-]?chats|history)", 0.6),
    ],
    ElementRole.ACTION_MODEL_SELECTOR: [
        (
            r"(?i)(model[_\s-]?selector|model[_\s-]?picker|select[_\s-]?model|current[_\s-]?model)",
            0.9,
        ),
        (r"(?i)(model[_\s-]?name|gpt-|claude|gemini|reasoning|model)\b", 0.55),
    ],
    ElementRole.ACTION_ATTACH_MEDIA: [
        (r"(?i)(attach|upload|add[_\s-]?file|add[_\s-]?attachment|paperclip)", 0.85),
        (r"(?i)(camera|image|photo|gallery|file[_\s-]?picker)\b", 0.55),
    ],
    ElementRole.ACTION_VOICE_MODE: [
        (r"(?i)(voice|microphone|dictate|speak|audio[_\s-]?input)", 0.8),
        (r"(?i)\bmic\b", 0.6),
    ],
    ElementRole.INDICATOR_STREAMING: [
        (r"(?i)(thinking|searching|generating|typing|streaming|analyzing)", 0.8),
    ],
    ElementRole.BANNER_ERROR_OR_LIMIT: [
        (r"(?i)(rate[_\s-]?limit|quota|usage[_\s-]?limit|limit reached|too many requests)", 0.9),
        (r"(?i)(try again later|something went wrong|network error|upgrade)", 0.6),
    ],
    ElementRole.GATE_AUTH_REQUIRED: [
        (r"(?i)(sign[_\s-]?in|log[_\s-]?in|login|continue with google|create[_\s-]?account)", 0.9),
        (r"(?i)(sign[_\s-]?up|welcome back)", 0.7),
    ],
    ElementRole.ACTION_DISMISS_MODAL: [
        (r"(?i)^\s*(close|not now|dismiss|skip|maybe later|no thanks|x)\s*$", 0.85),
        (r"(?i)\b(dismiss|not now|maybe later)\b", 0.6),
    ],
}

_COMPILED: dict[ElementRole, list[tuple[re.Pattern[str], float, str]]] = {
    role: [(re.compile(pattern), weight, pattern) for pattern, weight in patterns]
    for role, patterns in ROLE_PATTERNS.items()
}

_OBFUSCATED_ID_RE = re.compile(r"^[a-z]{1,2}\d*$|^[a-f0-9]{6,}$")


def is_obfuscated_id(value: str) -> bool:
    """Return True for resource ids that look obfuscated (e.g. ``a1``, ``ab``)."""
    if not value:
        return False
    name = value.rsplit("/", 1)[-1]
    return bool(_OBFUSCATED_ID_RE.match(name))


def score_text(text: str, role: ElementRole) -> tuple[float, str | None]:
    """Return the best (score, matched_pattern) for *text* against *role*."""
    if not text:
        return 0.0, None
    best_score = 0.0
    best_pattern: str | None = None
    for regex, weight, pattern in _COMPILED.get(role, []):
        if regex.search(text) and weight > best_score:
            best_score = weight
            best_pattern = pattern
    return best_score, best_pattern


def best_role_for_text(text: str) -> tuple[ElementRole | None, float, str | None]:
    """Return the highest-scoring (role, score, matched_pattern) for *text*."""
    best_role: ElementRole | None = None
    best_score = 0.0
    best_pattern: str | None = None
    for role in ROLE_PATTERNS:
        score, pattern = score_text(text, role)
        if score > best_score:
            best_role = role
            best_score = score
            best_pattern = pattern
    return best_role, best_score, best_pattern

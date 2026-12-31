"""Confidence signal scoring — Python port of the console's official table.

    dynamic trace           +0.40
    static finding          +0.25
    URL templates agree     +0.15   (requires dynamic + static)
    HTTP 2xx seen           +0.10   (requires dynamic)
    static-only concat      -0.15   (static only, concatenated URL)
    native in call stack    -0.20
    opaque hash in URL      -0.10

Final score is clamped to [0, 1] and rounded to 2 decimals.
"""

from __future__ import annotations

from typing import Any

SIGNAL_WEIGHTS: dict[str, float] = {
    "dynamic": 0.4,
    "static": 0.25,
    "agree": 0.15,
    "http2xx": 0.1,
    "concat": -0.15,
    "native": -0.2,
    "hash": -0.1,
}

RULES: list[dict[str, Any]] = [
    {
        "key": "dynamic",
        "label": "Dynamic trace",
        "weight": SIGNAL_WEIGHTS["dynamic"],
        "why": "Frida hook captured live traffic for this endpoint",
    },
    {
        "key": "static",
        "label": "Static finding",
        "weight": SIGNAL_WEIGHTS["static"],
        "why": "Bytecode parser matched a client call site",
    },
    {
        "key": "agree",
        "label": "URL templates agree",
        "weight": SIGNAL_WEIGHTS["agree"],
        "why": "Normalized dynamic URL matches the static template",
    },
    {
        "key": "http2xx",
        "label": "HTTP 2xx seen",
        "weight": SIGNAL_WEIGHTS["http2xx"],
        "why": "Captured trace completed with a 2xx response",
    },
    {
        "key": "concat",
        "label": "Static-only concat",
        "weight": SIGNAL_WEIGHTS["concat"],
        "why": "URL was string-concatenated and never observed live",
    },
    {
        "key": "native",
        "label": "Native in call stack",
        "weight": SIGNAL_WEIGHTS["native"],
        "why": "Request path goes through native/JNI code",
    },
    {
        "key": "hash",
        "label": "Opaque hash in URL",
        "weight": SIGNAL_WEIGHTS["hash"],
        "why": "Endpoint contains an opaque hash segment",
    },
]


def compute_signals(inp: dict[str, bool]) -> list[dict[str, Any]]:
    """Evaluate every signal rule against the given flags."""
    out: list[dict[str, Any]] = []
    for rule in RULES:
        key = rule["key"]
        if key == "dynamic":
            hit = bool(inp.get("hasDynamic"))
        elif key == "static":
            hit = bool(inp.get("hasStatic"))
        elif key == "agree":
            hit = bool(inp.get("hasDynamic") and inp.get("hasStatic") and inp.get("agree"))
        elif key == "http2xx":
            hit = bool(inp.get("hasDynamic") and inp.get("http2xx"))
        elif key == "concat":
            hit = bool(not inp.get("hasDynamic") and inp.get("concat"))
        elif key == "native":
            hit = bool(inp.get("native"))
        else:
            hit = bool(inp.get("hash"))
        out.append({**rule, "hit": hit, "applied": rule["weight"] if hit else 0})
    return out


def compute_confidence(inp: dict[str, bool]) -> float:
    """Return the clamped, rounded confidence score for the flags."""
    total = sum(s["applied"] for s in compute_signals(inp))
    return max(0.0, min(1.0, round(total * 100) / 100))


def derive_input(
    confidence: float, has_dynamic: bool, has_static: bool, http2xx: bool
) -> dict[str, Any]:
    """Reverse-solve the unknowable flags for a stored action.

    Returns ``{"input": ..., "signals": [...], "exact": bool}``.
    """
    stored = round(confidence * 100) / 100

    if has_dynamic:
        applicable = [
            ("none", 0.0),
            ("hash", 0.1),
            ("native", 0.2),
            ("native+hash", 0.3),
        ]
    else:
        applicable = [
            ("none", 0.0),
            ("hash", 0.1),
            ("concat", 0.15),
            ("native", 0.2),
            ("concat+hash", 0.25),
            ("native+hash", 0.3),
            ("concat+native", 0.35),
            ("all", 0.45),
        ]

    fallback: dict[str, Any] | None = None
    agree_options = [True, False] if (has_dynamic and has_static) else [False]

    for agree in agree_options:
        gross = sum(
            max(0.0, s["applied"])
            for s in compute_signals(
                {
                    "hasDynamic": has_dynamic,
                    "hasStatic": has_static,
                    "agree": agree,
                    "http2xx": http2xx,
                    "concat": False,
                    "native": False,
                    "hash": False,
                }
            )
        )
        deficit = round((gross - stored) * 100) / 100
        if deficit < -0.005 or deficit > 0.45 + 0.005:
            continue
        matches = [a for a in applicable if abs(a[1] - deficit) < 0.005]
        if len(matches) != 1:
            continue
        name = matches[0][0]
        inp = {
            "hasDynamic": has_dynamic,
            "hasStatic": has_static,
            "agree": agree,
            "http2xx": http2xx,
            "concat": "concat" in name,
            "native": "native" in name,
            "hash": "hash" in name,
        }
        signals = compute_signals(inp)
        if abs(compute_confidence(inp) - stored) < 0.005:
            return {"input": inp, "signals": signals, "exact": True}
        if fallback is None:
            fallback = {"input": inp, "signals": signals, "exact": False}

    if fallback is not None:
        return fallback

    inp = {
        "hasDynamic": has_dynamic,
        "hasStatic": has_static,
        "agree": has_dynamic and has_static,
        "http2xx": http2xx,
        "concat": False,
        "native": False,
        "hash": False,
    }
    return {"input": inp, "signals": compute_signals(inp), "exact": False}

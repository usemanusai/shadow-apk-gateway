"""Multi-APK diffing and response diffing — Python port of the console engine."""

from __future__ import annotations

import re
from typing import Any


def normalize_path(path: str) -> str:
    """Normalize a path template: {user_id} → {*} for cross-app matching."""
    return re.sub(r"\{[^/}]+\}", "{*}", path)


def signature_of(action: dict[str, Any]) -> str:
    """Stable cross-app signature for an action DTO."""
    return f"{action['method']} {normalize_path(action['path'])}"


def _mini(action: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": action["id"],
        "name": action["name"],
        "path": action["path"],
        "confidence": action["confidence"],
        "status": action["status"],
        "dynamicVerified": action["dynamicVerified"],
        "riskTags": list(action.get("riskTags") or []),
    }


def _avg(actions: list[dict[str, Any]]) -> float:
    if not actions:
        return 0.0
    return round(sum(a["confidence"] for a in actions) / len(actions) * 100) / 100


def build_diff(
    left_app: dict[str, Any],
    right_app: dict[str, Any],
    left_actions: list[dict[str, Any]],
    right_actions: list[dict[str, Any]],
) -> dict[str, Any]:
    """Build the console DiffDTO comparing two apps' action surfaces."""
    left_map: dict[str, list[dict[str, Any]]] = {}
    for action in left_actions:
        left_map.setdefault(signature_of(action), []).append(action)
    right_map: dict[str, list[dict[str, Any]]] = {}
    for action in right_actions:
        right_map.setdefault(signature_of(action), []).append(action)

    matched: list[dict[str, Any]] = []
    only_left: list[dict[str, Any]] = []
    only_right: list[dict[str, Any]] = []

    for sig, l_actions in left_map.items():
        r_actions = right_map.get(sig)
        if r_actions:
            left = sorted(l_actions, key=lambda a: a["confidence"], reverse=True)[0]
            right = sorted(r_actions, key=lambda a: a["confidence"], reverse=True)[0]
            matched.append(
                {
                    "signature": sig,
                    "method": left["method"],
                    "left": _mini(left),
                    "right": _mini(right),
                    "confidenceDelta": round(right["confidence"] - left["confidence"], 2),
                }
            )
        else:
            only_left.extend(l_actions)
    for sig, r_actions in right_map.items():
        if sig not in left_map:
            only_right.extend(r_actions)

    matched.sort(key=lambda m: m["confidenceDelta"], reverse=True)
    only_left.sort(key=lambda a: a["confidence"], reverse=True)
    only_right.sort(key=lambda a: a["confidence"], reverse=True)

    union = len(matched) + len(only_left) + len(only_right)
    similarity_pct = 100 if union == 0 else round(len(matched) / union * 100)

    left_risks = {tag for a in left_actions for tag in (a.get("riskTags") or [])}
    right_risks = {tag for a in right_actions for tag in (a.get("riskTags") or [])}

    return {
        "left": {**left_app, "actionCount": len(left_actions), "avgConfidence": _avg(left_actions)},
        "right": {
            **right_app,
            "actionCount": len(right_actions),
            "avgConfidence": _avg(right_actions),
        },
        "summary": {
            "leftCount": len(left_actions),
            "rightCount": len(right_actions),
            "matched": len(matched),
            "onlyLeft": len(only_left),
            "onlyRight": len(only_right),
            "similarityPct": similarity_pct,
            "riskDelta": {
                "added": sorted(right_risks - left_risks),
                "removed": sorted(left_risks - right_risks),
            },
        },
        "matched": matched,
        "onlyLeft": only_left,
        "onlyRight": only_right,
    }


def build_matrix(
    apps: list[dict[str, Any]], actions_by_app: dict[str, list[dict[str, Any]]]
) -> dict[str, Any]:
    """Pairwise API-surface similarity for every app pair."""
    sig_sets: list[tuple[str, str, set[str]]] = []
    for app in apps:
        sigs = {signature_of(a) for a in actions_by_app.get(app["id"], [])}
        sig_sets.append((app["id"], app["name"], sigs))

    matrix: list[dict[str, Any]] = []
    for a_id, a_name, a_sigs in sig_sets:
        cells: list[dict[str, Any]] = []
        for b_id, _b_name, b_sigs in sig_sets:
            if a_id == b_id:
                cells.append(
                    {
                        "appId": b_id,
                        "similarity": 1,
                        "matched": len(b_sigs),
                        "union": len(b_sigs),
                    }
                )
            else:
                inter = len(a_sigs & b_sigs)
                union = len(a_sigs | b_sigs)
                cells.append(
                    {
                        "appId": b_id,
                        "similarity": 0 if union == 0 else round(inter / union * 100) / 100,
                        "matched": inter,
                        "union": union,
                    }
                )
        matrix.append({"id": a_id, "name": a_name, "cells": cells})
    return {"matrix": matrix}


def json_keys(data: Any, prefix: str = "", depth: int = 0) -> list[str]:
    """Flatten top-level (and 1-level nested) JSON keys for structural comparison."""
    if data is None or not isinstance(data, (dict, list)) or depth > 1:
        return [prefix] if prefix else []
    if isinstance(data, list):
        if not data:
            return [f"{prefix}[]"] if prefix else []
        keys: set[str] = set()
        for item in data[:5]:
            keys.update(json_keys(item, f"{prefix}[]" if prefix else "", depth + 1))
        return ([f"{prefix}[]"] if prefix else []) + sorted(keys)
    keys_out: list[str] = []
    for key, value in data.items():
        full = f"{prefix}.{key}" if prefix else key
        if isinstance(value, (dict, list)):
            keys_out.extend(json_keys(value, full, depth + 1))
        else:
            keys_out.append(full)
    return keys_out


def jaccard(a: list[str], b: list[str]) -> float:
    """Jaccard similarity of two key lists, rounded to 2 decimals."""
    set_a, set_b = set(a), set(b)
    union = set_a | set_b
    if not union:
        return 1.0
    return round(len(set_a & set_b) / len(union) * 100) / 100


def diff_verdict(
    *,
    status_match: bool,
    status_from: int,
    status_to: int,
    jaccard_score: float,
    missing_keys: list[str],
    parsed: bool,
) -> str:
    """Classify a replay diff as identical / equivalent / drift / regression."""
    if status_from < 300 and status_to >= 400:
        return "regression"
    if not status_match:
        return "drift"
    if not parsed:
        return "identical"
    if missing_keys:
        return "regression"
    if jaccard_score >= 0.95:
        return "identical"
    if jaccard_score >= 0.7:
        return "equivalent"
    return "drift"

"""App state machine — detects AppState from a UI snapshot and SkillSpec rules."""

from __future__ import annotations

import re

from apps.runtime.src.selector_resolver import SelectorResolver
from packages.core_schema.models.skill_spec import SkillSpec, StateRule
from packages.core_schema.models.ui_snapshot import UISnapshot
from packages.core_schema.models.ui_taxonomy import AppState, ElementRole

PRIORITY: tuple[AppState, ...] = (
    AppState.AUTH_REQUIRED,
    AppState.MODAL_BLOCKED,
    AppState.STREAMING,
    AppState.ERROR_RATE_LIMITED,
    AppState.COMPOSING,
    AppState.IDLE_ACTIVE_CHAT,
    AppState.IDLE_EMPTY,
)


class StateMachine:
    """Evaluates declarative state rules in priority order."""

    def __init__(self, skill: SkillSpec, resolver: SelectorResolver | None = None):
        self.skill = skill
        self.resolver = resolver or SelectorResolver()

    def detect(self, snapshot: UISnapshot) -> AppState:
        """Return the detected AppState for *snapshot*."""
        state, _ = self.detect_with_details(snapshot)
        return state

    def detect_with_details(self, snapshot: UISnapshot) -> tuple[AppState, dict]:
        """Return the detected state plus diagnostics."""
        cache: dict[ElementRole, bool] = {}

        def role_present(role: ElementRole) -> bool:
            if role not in cache:
                role_selectors = self.skill.selectors.get(role)
                cache[role] = (
                    role_selectors is not None
                    and self.resolver.resolve(snapshot, role_selectors, role=role) is not None
                )
            return cache[role]

        texts = [
            text
            for node in snapshot.nodes
            for text in (node.text, node.content_desc)
            if text
        ]

        for state in PRIORITY:
            rule = self.skill.states.get(state)
            if rule is None:
                continue
            if self._matches(rule, snapshot, texts, role_present):
                return state, {
                    "matched_rule": state.value,
                    "roles_present": [role.value for role, present in cache.items() if present],
                }
        return AppState.UNINITIALIZED, {"matched_rule": None, "roles_present": []}

    def _matches(
        self,
        rule: StateRule,
        snapshot: UISnapshot,
        texts: list[str],
        role_present,
    ) -> bool:
        if rule.any_text_regex and not any(
            _search(pattern, text) for pattern in rule.any_text_regex for text in texts
        ):
            return False
        if rule.all_text_regex and not all(
            any(_search(pattern, text) for text in texts) for pattern in rule.all_text_regex
        ):
            return False
        if rule.any_role_present and not any(role_present(role) for role in rule.any_role_present):
            return False
        if rule.all_roles_present and not all(
            role_present(role) for role in rule.all_roles_present
        ):
            return False
        if rule.absent_roles and any(role_present(role) for role in rule.absent_roles):
            return False
        if rule.input_non_empty is not None:
            role_selectors = self.skill.selectors.get(ElementRole.INPUT_PROMPT)
            resolved = (
                self.resolver.resolve(snapshot, role_selectors, role=ElementRole.INPUT_PROMPT)
                if role_selectors is not None
                else None
            )
            non_empty = bool(resolved and (resolved.node.text or "").strip())
            if non_empty != rule.input_non_empty:
                return False
        return True


def _search(pattern: str, text: str) -> bool:
    try:
        return re.search(pattern, text, re.IGNORECASE) is not None
    except re.error:
        return False

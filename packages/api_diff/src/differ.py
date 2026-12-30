"""Catalog Differ — Compare two ActionCatalogs across app versions (M9).

Produces a structured diff of the API surface:
- added actions (present in new, absent in old)
- removed actions (present in old, absent in new) — breaking
- changed actions (parameter, auth, risk-tag, confidence, approval changes)

Actions are matched by their deterministic ``action_id`` first, then by
``(method, url_template)`` as a fallback for catalogs produced by different
package names or tooling versions.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from packages.core_schema.models.action_catalog import ActionCatalog
from packages.core_schema.models.action_object import ActionObject


@dataclass
class FieldChange:
    """A single field-level change on an action."""

    field: str
    old_value: Any
    new_value: Any
    breaking: bool = False

    def to_dict(self) -> dict:
        return {
            "field": self.field,
            "old_value": self.old_value,
            "new_value": self.new_value,
            "breaking": self.breaking,
        }


@dataclass
class ActionChange:
    """A changed action between two catalogs."""

    action_id: str
    method: str
    url_template: str
    changes: list[FieldChange] = field(default_factory=list)

    @property
    def is_breaking(self) -> bool:
        return any(c.breaking for c in self.changes)

    def to_dict(self) -> dict:
        return {
            "action_id": self.action_id,
            "method": self.method,
            "url_template": self.url_template,
            "breaking": self.is_breaking,
            "changes": [c.to_dict() for c in self.changes],
        }


@dataclass
class CatalogDiff:
    """Complete diff between two ActionCatalogs."""

    old_app_id: str
    new_app_id: str
    old_version: str
    new_version: str
    added: list[ActionObject] = field(default_factory=list)
    removed: list[ActionObject] = field(default_factory=list)
    changed: list[ActionChange] = field(default_factory=list)
    unchanged_count: int = 0

    @property
    def breaking_changes(self) -> list[dict]:
        """Return a list of breaking changes (removed actions + breaking field changes)."""
        breaking: list[dict] = []
        for action in self.removed:
            breaking.append({
                "type": "removed_action",
                "action_id": action.action_id,
                "method": action.method,
                "url_template": action.url_template,
            })
        for change in self.changed:
            if change.is_breaking:
                breaking.append({
                    "type": "breaking_change",
                    "action_id": change.action_id,
                    "method": change.method,
                    "url_template": change.url_template,
                    "changes": [c.to_dict() for c in change.changes if c.breaking],
                })
        return breaking

    @property
    def has_breaking_changes(self) -> bool:
        return bool(self.breaking_changes)

    def to_dict(self) -> dict:
        return {
            "old_app_id": self.old_app_id,
            "new_app_id": self.new_app_id,
            "old_version": self.old_version,
            "new_version": self.new_version,
            "summary": {
                "added": len(self.added),
                "removed": len(self.removed),
                "changed": len(self.changed),
                "unchanged": self.unchanged_count,
                "breaking": len(self.breaking_changes),
            },
            "added": [
                {
                    "action_id": a.action_id,
                    "method": a.method,
                    "url_template": a.url_template,
                    "confidence_score": a.confidence_score,
                    "risk_tags": a.risk_tags,
                }
                for a in self.added
            ],
            "removed": [
                {
                    "action_id": a.action_id,
                    "method": a.method,
                    "url_template": a.url_template,
                    "confidence_score": a.confidence_score,
                    "risk_tags": a.risk_tags,
                }
                for a in self.removed
            ],
            "changed": [c.to_dict() for c in self.changed],
            "breaking_changes": self.breaking_changes,
        }

    def to_markdown(self) -> str:
        """Render the diff as a human-readable Markdown report."""
        lines = [
            f"# API Surface Diff: {self.old_version} → {self.new_version}",
            "",
            f"- Old app: `{self.old_app_id}` ({self.old_version})",
            f"- New app: `{self.new_app_id}` ({self.new_version})",
            f"- Added: **{len(self.added)}**",
            f"- Removed: **{len(self.removed)}**",
            f"- Changed: **{len(self.changed)}**",
            f"- Unchanged: **{self.unchanged_count}**",
            f"- Breaking changes: **{len(self.breaking_changes)}**",
            "",
        ]

        if self.added:
            lines.append("## Added Actions")
            lines.append("")
            for action in self.added:
                lines.append(f"- `{action.method} {action.url_template}` ({action.action_id})")
            lines.append("")

        if self.removed:
            lines.append("## Removed Actions (breaking)")
            lines.append("")
            for action in self.removed:
                lines.append(f"- `{action.method} {action.url_template}` ({action.action_id})")
            lines.append("")

        if self.changed:
            lines.append("## Changed Actions")
            lines.append("")
            for change in self.changed:
                marker = " **[breaking]**" if change.is_breaking else ""
                lines.append(f"### `{change.method} {change.url_template}`{marker}")
                for field_change in change.changes:
                    flag = " (breaking)" if field_change.breaking else ""
                    lines.append(
                        f"- `{field_change.field}`: `{field_change.old_value}` → "
                        f"`{field_change.new_value}`{flag}"
                    )
                lines.append("")

        return "\n".join(lines)


def _match_actions(
    old_catalog: ActionCatalog,
    new_catalog: ActionCatalog,
) -> tuple[dict[str, ActionObject], dict[str, ActionObject]]:
    """Return (old_by_key, new_by_key) maps keyed by action_id.

    Falls back to ``method:url_template`` matching when action_ids differ
    (for example when the package name changed between versions).
    """
    old_by_id = {a.action_id: a for a in old_catalog.actions}
    new_by_id = {a.action_id: a for a in new_catalog.actions}

    # Fallback: match unmatched actions by method + url_template
    old_by_sig = {f"{a.method}:{a.url_template}": a for a in old_catalog.actions}
    new_by_sig = {f"{a.method}:{a.url_template}": a for a in new_catalog.actions}

    matched_old: dict[str, ActionObject] = {}
    matched_new: dict[str, ActionObject] = {}

    for action_id, action in old_by_id.items():
        if action_id in new_by_id:
            matched_old[action_id] = action
            matched_new[action_id] = new_by_id[action_id]

    for action_id, action in old_by_id.items():
        if action_id in matched_old:
            continue
        sig = f"{action.method}:{action.url_template}"
        candidate = new_by_sig.get(sig)
        if candidate is not None and candidate.action_id not in matched_new:
            matched_old[action_id] = action
            matched_new[action_id] = candidate

    return matched_old, matched_new


def _diff_action(old: ActionObject, new: ActionObject) -> list[FieldChange]:
    """Compute field-level changes between two matched actions."""
    changes: list[FieldChange] = []

    # Parameters — compare by name + location
    old_params = {(p.name, p.location): p for p in old.params}
    new_params = {(p.name, p.location): p for p in new.params}

    for key, old_param in old_params.items():
        if key not in new_params:
            changes.append(FieldChange(
                field=f"param:{old_param.name}",
                old_value=f"{old_param.location}:{old_param.type}",
                new_value=None,
                breaking=old_param.required,
            ))
            continue
        new_param = new_params[key]
        if old_param.type != new_param.type:
            changes.append(FieldChange(
                field=f"param:{old_param.name}.type",
                old_value=old_param.type,
                new_value=new_param.type,
                breaking=True,
            ))
        if old_param.required != new_param.required:
            changes.append(FieldChange(
                field=f"param:{old_param.name}.required",
                old_value=old_param.required,
                new_value=new_param.required,
                breaking=bool(new_param.required and not old_param.required),
            ))

    for key, new_param in new_params.items():
        if key not in old_params:
            changes.append(FieldChange(
                field=f"param:{new_param.name}",
                old_value=None,
                new_value=f"{new_param.location}:{new_param.type}",
                breaking=new_param.required,
            ))

    # Auth requirements
    old_auth = sorted(a.value for a in old.auth_requirements)
    new_auth = sorted(a.value for a in new.auth_requirements)
    if old_auth != new_auth:
        changes.append(FieldChange(
            field="auth_requirements",
            old_value=old_auth,
            new_value=new_auth,
            breaking=True,
        ))

    # Risk tags
    if sorted(old.risk_tags) != sorted(new.risk_tags):
        changes.append(FieldChange(
            field="risk_tags",
            old_value=sorted(old.risk_tags),
            new_value=sorted(new.risk_tags),
            breaking=False,
        ))

    # Confidence score
    if abs(old.confidence_score - new.confidence_score) >= 0.01:
        changes.append(FieldChange(
            field="confidence_score",
            old_value=old.confidence_score,
            new_value=new.confidence_score,
            breaking=False,
        ))

    # Approval state
    if old.approved != new.approved:
        changes.append(FieldChange(
            field="approved",
            old_value=old.approved,
            new_value=new.approved,
            breaking=False,
        ))

    # Base URL
    if old.base_url != new.base_url:
        changes.append(FieldChange(
            field="base_url",
            old_value=old.base_url,
            new_value=new.base_url,
            breaking=True,
        ))

    return changes


def diff_catalogs(old_catalog: ActionCatalog, new_catalog: ActionCatalog) -> CatalogDiff:
    """Compare two ActionCatalogs and return a CatalogDiff."""
    matched_old, matched_new = _match_actions(old_catalog, new_catalog)

    matched_new_ids = {a.action_id for a in matched_new.values()}
    matched_old_ids = set(matched_old.keys())

    diff = CatalogDiff(
        old_app_id=old_catalog.app_id,
        new_app_id=new_catalog.app_id,
        old_version=old_catalog.version_name,
        new_version=new_catalog.version_name,
    )

    for action in old_catalog.actions:
        if action.action_id not in matched_old_ids:
            diff.removed.append(action)

    for action in new_catalog.actions:
        if action.action_id not in matched_new_ids:
            diff.added.append(action)

    for old_id, old_action in matched_old.items():
        new_action = matched_new[old_id]
        changes = _diff_action(old_action, new_action)
        if changes:
            diff.changed.append(ActionChange(
                action_id=new_action.action_id,
                method=new_action.method,
                url_template=new_action.url_template,
                changes=changes,
            ))
        else:
            diff.unchanged_count += 1

    return diff

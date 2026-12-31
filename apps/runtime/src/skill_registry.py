"""Skill registry — loads compiled ``skills/<skill_id>/SKILL.md`` files."""

from __future__ import annotations

import logging
from pathlib import Path

from packages.core_schema.models.skill_spec import SkillSchemaError, SkillSpec

logger = logging.getLogger("shadow-apk-gateway.skill_registry")


class SkillRegistry:
    """In-memory registry of runtime skills loaded from a skills directory."""

    def __init__(self, skills_dir: str | Path):
        self.skills_dir = Path(skills_dir)
        self._specs: dict[str, SkillSpec] = {}
        self._paths: dict[str, Path] = {}
        self._raw: dict[str, str] = {}
        self._signature: tuple = ()

    def _compute_signature(self) -> tuple:
        if not self.skills_dir.is_dir():
            return ()
        entries = []
        for skill_file in sorted(self.skills_dir.glob("*/SKILL.md")):
            try:
                stat = skill_file.stat()
            except OSError:
                continue
            entries.append((str(skill_file), stat.st_mtime_ns, stat.st_size))
        return tuple(entries)

    def _refresh_if_changed(self) -> None:
        try:
            signature = self._compute_signature()
        except OSError:
            return
        if signature != self._signature:
            self.load_all()

    def load_all(self) -> int:
        """Load every ``*/SKILL.md`` under the skills directory."""
        self._specs.clear()
        self._paths.clear()
        self._raw.clear()
        self._signature = self._compute_signature()
        if not self.skills_dir.is_dir():
            return 0
        loaded = 0
        for skill_file in sorted(self.skills_dir.glob("*/SKILL.md")):
            try:
                text = skill_file.read_text(encoding="utf-8")
                spec = SkillSpec.from_markdown(text)
            except (OSError, UnicodeDecodeError, SkillSchemaError) as exc:
                logger.warning("Skipping invalid skill %s: %s", skill_file, exc)
                continue
            skill_id = spec.frontmatter.skill_id
            self._specs[skill_id] = spec
            self._paths[skill_id] = skill_file
            self._raw[skill_id] = text
            loaded += 1
        return loaded

    def reload(self) -> int:
        """Reload all skills from disk."""
        return self.load_all()

    def get(self, skill_id: str) -> SkillSpec | None:
        """Return a loaded SkillSpec by id."""
        self._refresh_if_changed()
        return self._specs.get(skill_id)

    def markdown(self, skill_id: str) -> str | None:
        """Return the raw SKILL.md text for a skill."""
        self._refresh_if_changed()
        return self._raw.get(skill_id)

    def path(self, skill_id: str) -> Path | None:
        """Return the SKILL.md path for a skill."""
        self._refresh_if_changed()
        return self._paths.get(skill_id)

    def resolve_by_package(self, package_name: str) -> SkillSpec | None:
        """Return the skill compiled for *package_name*, if any."""
        self._refresh_if_changed()
        for spec in self._specs.values():
            if spec.frontmatter.package_name == package_name:
                return spec
        return None

    def list(self) -> list[dict]:
        """List loaded skills as serializable summaries."""
        self._refresh_if_changed()
        return [
            {
                "skill_id": spec.frontmatter.skill_id,
                "display_name": spec.frontmatter.display_name,
                "package_name": spec.frontmatter.package_name,
                "ui_framework": spec.frontmatter.ui_framework.value,
                "verified_dynamically": spec.frontmatter.verified_dynamically,
                "capabilities": spec.frontmatter.capabilities,
                "path": str(self._paths.get(skill_id, "")),
            }
            for skill_id, spec in self._specs.items()
        ]

    def __len__(self) -> int:
        return len(self._specs)

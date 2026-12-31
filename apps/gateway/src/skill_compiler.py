"""Skill compiler — turns static + dynamic UI findings into a SkillSpec."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from apps.analyzer.src.ui_device import UIDevice
from apps.analyzer.src.ui_diff import parse_hierarchy
from apps.analyzer.src.vision_fallback import (
    VisionConfig,
    is_vision_available,
    resolve_with_vision,
)
from apps.extractor.src.ui_lexicon import is_obfuscated_id
from packages.core_schema.models.ingest_manifest import IngestManifest
from packages.core_schema.models.skill_spec import (
    RoleSelectors,
    SkillFrontmatter,
    SkillSpec,
    StateRule,
    Workflow,
    WorkflowStep,
)
from packages.core_schema.models.ui_candidate import StaticCandidate, StaticCandidates
from packages.core_schema.models.ui_snapshot import DynamicFindings, UISnapshot
from packages.core_schema.models.ui_taxonomy import (
    SELECTOR_PRIORITY,
    AppState,
    ElementRole,
    SelectorCandidate,
    SelectorType,
    UIFramework,
    WaitProfile,
)

REQUIRED_ROLES = (
    ElementRole.INPUT_PROMPT,
    ElementRole.ACTION_SEND,
    ElementRole.CONTAINER_LATEST_RESPONSE,
)

_GENERIC_PACKAGE_SEGMENTS = frozenset({"app", "android", "mobile", "client"})


@dataclass
class VerificationReport:
    """Result of verifying a compiled skill."""

    ok: bool
    issues: list[str] = field(default_factory=list)
    roles_resolved: dict[str, str] = field(default_factory=dict)
    roles_missing: list[str] = field(default_factory=list)
    verified_dynamically: bool = False

    def to_dict(self) -> dict:
        return {
            "ok": self.ok,
            "issues": self.issues,
            "roles_resolved": self.roles_resolved,
            "roles_missing": self.roles_missing,
            "verified_dynamically": self.verified_dynamically,
        }


def skill_id_for(manifest: IngestManifest) -> str:
    """Derive a stable slug skill id from the package name."""
    package = (manifest.package_name or "unknown-app").strip().lower()
    segments = [segment for segment in re.split(r"[^a-z0-9]+", package) if segment]
    if not segments:
        return "unknown-app-android"
    last = segments[-1]
    if last in _GENERIC_PACKAGE_SEGMENTS and len(segments) > 1:
        slug = "-".join(segments[-2:])
    else:
        slug = last
    if not slug.endswith("-android"):
        slug = f"{slug}-android"
    return slug


def display_name_for(manifest: IngestManifest) -> str:
    """Human-readable display name derived from the package name."""
    package = manifest.package_name or "Unknown App"
    last = package.split(".")[-1]
    return last.replace("_", " ").title()


def compile_skill(
    manifest: IngestManifest,
    static_candidates: StaticCandidates,
    dynamic_findings: DynamicFindings | None = None,
    output_dir: str | Path | None = None,
    *,
    vision_config: VisionConfig | None = None,
    snapshot: UISnapshot | None = None,
) -> SkillSpec:
    """Compile static and dynamic findings into a SkillSpec."""
    findings = dynamic_findings or DynamicFindings(package_name=manifest.package_name)
    if snapshot is not None and vision_config and is_vision_available(vision_config):
        vision_roles = resolve_with_vision(snapshot, static_candidates, vision_config)
        for role, selector in vision_roles.items():
            if role.value not in findings.role_selectors:
                findings.role_selectors[role.value] = [selector]
                findings.role_confidence[role.value] = selector.confidence or 0.7
                findings.vision_used = True

    selectors: dict[ElementRole, RoleSelectors] = {}
    for role in ElementRole:
        chain = _build_selector_chain(role, manifest, static_candidates, findings)
        if not chain:
            continue
        confidence = findings.role_confidence.get(role.value)
        if confidence is None:
            confidence = max((s.confidence or 0.0 for s in chain), default=0.0)
        selectors[role] = RoleSelectors(
            confidence=round(min(1.0, confidence), 4),
            extraction_strategy=(
                "clipboard_copy_then_dom_then_scroll_stitch"
                if role == ElementRole.CONTAINER_LATEST_RESPONSE
                else None
            ),
            selectors=chain,
        )

    states = _build_states(selectors)
    wait_profile = _build_wait_profile(findings)
    workflows = _build_workflows(selectors)
    capabilities = _build_capabilities(selectors)
    verified = bool(
        not findings.needs_human
        and all(findings.role_selectors.get(role.value) for role in REQUIRED_ROLES)
    )

    frontmatter = SkillFrontmatter(
        skill_id=skill_id_for(manifest),
        display_name=display_name_for(manifest),
        package_name=manifest.package_name,
        launcher_activity=manifest.launcher_activity,
        app_version=manifest.version_name,
        ui_framework=UIFramework(manifest.ui_framework),
        verified_dynamically=verified,
        generated_at=datetime.now(UTC).isoformat(),
        capabilities=capabilities,
    )
    spec = SkillSpec(
        frontmatter=frontmatter,
        selectors=selectors,
        states=states,
        wait_profile=wait_profile,
        workflows=workflows,
    )
    if output_dir is not None:
        out = Path(output_dir)
        out.mkdir(parents=True, exist_ok=True)
        (out / "skill.json").write_text(spec.to_json(), encoding="utf-8")
    return spec


def write_skill(spec: SkillSpec, skills_dir: str | Path) -> Path:
    """Write ``skills/<skill_id>/SKILL.md`` and ``skill.json``; return the md path."""
    skill_dir = Path(skills_dir) / spec.frontmatter.skill_id
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_path = skill_dir / "SKILL.md"
    skill_path.write_text(spec.to_markdown(), encoding="utf-8")
    (skill_dir / "skill.json").write_text(spec.to_json(), encoding="utf-8")
    return skill_path


def verify_skill(
    spec: SkillSpec,
    device: UIDevice | None = None,
    *,
    static_only: bool = True,
) -> VerificationReport:
    """Validate a SkillSpec statically and optionally against a live device."""
    issues: list[str] = []
    required_roles = list(REQUIRED_ROLES)
    if not spec.frontmatter.verified_dynamically:
        required_roles = [
            role for role in required_roles if role != ElementRole.CONTAINER_LATEST_RESPONSE
        ]
    for role in required_roles:
        if role not in spec.selectors or not spec.selectors[role].selectors:
            issues.append(f"Missing selectors for required role {role.value}")

    for role, role_selectors in spec.selectors.items():
        if not role_selectors.selectors:
            issues.append(f"Role {role.value} has an empty selector chain")
        for selector in role_selectors.selectors:
            if isinstance(selector.value, str) and not selector.value.strip():
                issues.append(f"Role {role.value} has an empty {selector.type.value} selector")
            if (
                selector.type == SelectorType.RESOURCE_ID
                and isinstance(selector.value, str)
                and is_obfuscated_id(selector.value)
            ):
                issues.append(f"Role {role.value} uses obfuscated resource id {selector.value}")

    for state, rule in spec.states.items():
        for role in rule.all_roles_present:
            if role not in spec.selectors:
                issues.append(f"State {state.value} requires missing role {role.value}")

    for name, workflow in spec.workflows.items():
        for step in workflow.steps:
            if isinstance(step.target, ElementRole) and step.target not in spec.selectors:
                issues.append(f"Workflow {name} references missing role {step.target.value}")

    roles_resolved: dict[str, str] = {}
    roles_missing: list[str] = []
    verified_dynamically = False
    if device is not None and not static_only:
        from apps.runtime.src.selector_resolver import SelectorResolver
        from apps.runtime.src.state_machine import StateMachine

        xml = device.dump_hierarchy()
        width, height = device.screen_size()
        nodes = parse_hierarchy(xml, width, height)
        snapshot = UISnapshot(
            snapshot_id="verify",
            timestamp_ms=0,
            screen_width=width,
            screen_height=height,
            nodes=nodes,
        )
        resolver = SelectorResolver()
        for role, role_selectors in spec.selectors.items():
            resolved = resolver.resolve(snapshot, role_selectors, role=role)
            if resolved is not None:
                roles_resolved[role.value] = resolved.selector_type.value
            else:
                roles_missing.append(role.value)
        StateMachine(spec, resolver).detect(snapshot)
        for role in REQUIRED_ROLES:
            if role.value not in roles_resolved:
                if role.value not in roles_missing:
                    roles_missing.append(role.value)
                issues.append(f"Role {role.value} did not resolve on the live device")
        verified_dynamically = all(role.value in roles_resolved for role in REQUIRED_ROLES)

    return VerificationReport(
        ok=not issues,
        issues=issues,
        roles_resolved=roles_resolved,
        roles_missing=roles_missing,
        verified_dynamically=verified_dynamically,
    )


# ----------------------------------------------------------------------
# Selector chain building
# ----------------------------------------------------------------------


def _build_selector_chain(
    role: ElementRole,
    manifest: IngestManifest,
    static_candidates: StaticCandidates,
    findings: DynamicFindings,
) -> list[SelectorCandidate]:
    dynamic: list[SelectorCandidate] = []
    for raw in findings.role_selectors.get(role.value, []):
        selector = (
            raw if isinstance(raw, SelectorCandidate) else SelectorCandidate.model_validate(raw)
        )
        dynamic.append(selector)

    static: list[SelectorCandidate] = []
    static_items = sorted(
        (c for c in static_candidates.candidates if c.role == role),
        key=lambda c: c.score,
        reverse=True,
    )
    for candidate in static_items:
        static.extend(_static_to_selectors(candidate, manifest))

    merged: list[SelectorCandidate] = []
    seen: set[tuple[str, str]] = set()
    for selector in [*dynamic, *static]:
        key = (selector.type.value, str(selector.value))
        if key in seen:
            continue
        seen.add(key)
        merged.append(selector)

    priority = {selector_type: index for index, selector_type in enumerate(SELECTOR_PRIORITY)}
    merged.sort(
        key=lambda s: (priority.get(s.type, 99), -(s.confidence or 0.0)),
    )
    return merged[:4]


def _static_to_selectors(
    candidate: StaticCandidate, manifest: IngestManifest
) -> list[SelectorCandidate]:
    selectors: list[SelectorCandidate] = []
    value = candidate.value.strip()
    if not value:
        return selectors

    looks_like_id = ":id/" in value or (
        candidate.source in ("resource_id", "layout_node")
        and " " not in value
        and "/" not in value
        and not value.startswith("@")
    )
    if looks_like_id and not is_obfuscated_id(value):
        resource_id = value
        if ":id/" not in resource_id and manifest.package_name:
            resource_id = f"{manifest.package_name}:id/{resource_id}"
        selectors.append(
            SelectorCandidate(
                type=SelectorType.RESOURCE_ID,
                value=resource_id,
                confidence=round(candidate.score, 4),
            )
        )
        return selectors

    if candidate.source in ("string", "content_desc", "dex_string", "test_tag"):
        selectors.append(
            SelectorCandidate(
                type=SelectorType.TEXT_REGEX,
                value=_text_regex(value),
                confidence=round(candidate.score, 4),
            )
        )
    return selectors


def _text_regex(value: str) -> str:
    escaped = re.escape(value)
    if len(value) <= 30:
        return f"(?i)^\\s*{escaped}\\s*$"
    return f"(?i){escaped}"


# ----------------------------------------------------------------------
# States, wait profile, workflows, capabilities
# ----------------------------------------------------------------------


def _role_or_text_rule(
    selectors: dict[ElementRole, RoleSelectors],
    roles: list[ElementRole],
    text_regex: list[str],
) -> StateRule:
    """Prefer compiled role selectors; fall back to text when none exist."""
    available = [role for role in roles if role in selectors]
    if available:
        return StateRule(any_role_present=available)
    return StateRule(any_text_regex=text_regex)


def _build_states(selectors: dict[ElementRole, RoleSelectors]) -> dict[AppState, StateRule]:
    states: dict[AppState, StateRule] = {
        AppState.AUTH_REQUIRED: _role_or_text_rule(
            selectors,
            [ElementRole.GATE_AUTH_REQUIRED],
            [r"(?i)(sign in|log in|login|continue with google|create account|sign up)"],
        ),
        AppState.MODAL_BLOCKED: _role_or_text_rule(
            selectors,
            [ElementRole.ACTION_DISMISS_MODAL],
            [r"(?i)(not now|maybe later|skip|dismiss|no thanks)"],
        ),
        AppState.STREAMING: _role_or_text_rule(
            selectors,
            [ElementRole.INDICATOR_STREAMING, ElementRole.ACTION_STOP_GENERATION],
            [r"(?i)(thinking|generating|searching|typing|streaming)"],
        ),
        AppState.ERROR_RATE_LIMITED: _role_or_text_rule(
            selectors,
            [ElementRole.BANNER_ERROR_OR_LIMIT],
            [r"(?i)(rate limit|quota|try again later|too many requests|something went wrong)"],
        ),
        AppState.COMPOSING: StateRule(
            all_roles_present=[ElementRole.INPUT_PROMPT],
            absent_roles=[
                ElementRole.INDICATOR_STREAMING,
                ElementRole.ACTION_STOP_GENERATION,
            ],
            input_non_empty=True,
        ),
        AppState.IDLE_ACTIVE_CHAT: StateRule(
            all_roles_present=[ElementRole.INPUT_PROMPT],
            any_role_present=[ElementRole.CONTAINER_LATEST_RESPONSE],
            absent_roles=[
                ElementRole.INDICATOR_STREAMING,
                ElementRole.ACTION_STOP_GENERATION,
            ],
        ),
        AppState.IDLE_EMPTY: StateRule(
            all_roles_present=[ElementRole.INPUT_PROMPT],
            absent_roles=[
                ElementRole.CONTAINER_LATEST_RESPONSE,
                ElementRole.INDICATOR_STREAMING,
                ElementRole.ACTION_STOP_GENERATION,
            ],
            input_non_empty=False,
        ),
        AppState.UNINITIALIZED: StateRule(),
    }
    return states


def _build_wait_profile(findings: DynamicFindings) -> WaitProfile:
    ttft = findings.ttft_ms
    generation = findings.generation_ms
    stability = findings.stability_window_ms
    return WaitProfile(
        poll_interval_ms=300,
        ttft_timeout_ms=max(15000, ttft * 3) if ttft else 45000,
        max_generation_timeout_ms=max(60000, generation * 3) if generation else 180000,
        text_stability_window_ms=max(1500, stability) if stability else 2500,
        post_stop_settle_ms=1000,
    )


def _build_workflows(selectors: dict[ElementRole, RoleSelectors]) -> dict[str, Workflow]:
    workflows: dict[str, Workflow] = {}
    if ElementRole.INPUT_PROMPT in selectors and ElementRole.ACTION_SEND in selectors:
        send_steps = [
            WorkflowStep(action="tap_if_present", target=ElementRole.INPUT_PROMPT),
            WorkflowStep(
                action="input_text", target=ElementRole.INPUT_PROMPT, value="{prompt}"
            ),
            WorkflowStep(action="tap", target=ElementRole.ACTION_SEND),
            WorkflowStep(action="wait_for_stream_completion", profile="default"),
        ]
        if ElementRole.CONTAINER_LATEST_RESPONSE in selectors:
            send_steps.append(
                WorkflowStep(
                    action="extract_response",
                    target=ElementRole.CONTAINER_LATEST_RESPONSE,
                    method="clipboard_copy_then_dom_then_scroll_stitch",
                )
            )
        workflows["send_message"] = Workflow(
            preconditions=[AppState.IDLE_EMPTY, AppState.IDLE_ACTIVE_CHAT, AppState.COMPOSING],
            steps=send_steps,
        )
    if ElementRole.ACTION_NEW_CHAT in selectors:
        workflows["new_chat"] = Workflow(
            preconditions=[
                AppState.IDLE_EMPTY,
                AppState.IDLE_ACTIVE_CHAT,
                AppState.COMPOSING,
                AppState.STREAMING,
            ],
            steps=[
                WorkflowStep(action="tap_if_present", target=ElementRole.ACTION_NEW_CHAT),
                WorkflowStep(action="wait_for_state", target=AppState.IDLE_EMPTY, timeout_ms=5000),
            ],
        )
    if ElementRole.ACTION_STOP_GENERATION in selectors:
        workflows["stop_generation"] = Workflow(
            preconditions=[AppState.STREAMING],
            steps=[
                WorkflowStep(action="tap_if_present", target=ElementRole.ACTION_STOP_GENERATION),
                WorkflowStep(
                    action="wait_for_state", target=AppState.IDLE_ACTIVE_CHAT, timeout_ms=5000
                ),
            ],
        )
    if ElementRole.ACTION_MODEL_SELECTOR in selectors:
        workflows["select_model"] = Workflow(
            preconditions=[AppState.IDLE_EMPTY, AppState.IDLE_ACTIVE_CHAT],
            steps=[
                WorkflowStep(action="tap_if_present", target=ElementRole.ACTION_MODEL_SELECTOR),
                WorkflowStep(
                    action="wait_for_element", target=ElementRole.ACTION_MODEL_SELECTOR,
                    timeout_ms=5000,
                ),
                WorkflowStep(
                    action="tap", target=ElementRole.ACTION_MODEL_SELECTOR, value="{model_query}"
                ),
            ],
        )
    if ElementRole.ACTION_ATTACH_MEDIA in selectors:
        workflows["attach_file"] = Workflow(
            preconditions=[AppState.IDLE_EMPTY, AppState.IDLE_ACTIVE_CHAT, AppState.COMPOSING],
            steps=[
                WorkflowStep(action="tap_if_present", target=ElementRole.ACTION_ATTACH_MEDIA),
                WorkflowStep(
                    action="wait_for_element",
                    target=ElementRole.ACTION_ATTACH_MEDIA,
                    timeout_ms=5000,
                ),
                WorkflowStep(
                    action="tap", target=ElementRole.ACTION_ATTACH_MEDIA, value="{remote_path}"
                ),
            ],
        )
    return workflows


def _build_capabilities(selectors: dict[ElementRole, RoleSelectors]) -> list[str]:
    capabilities: list[str] = []
    if ElementRole.INPUT_PROMPT in selectors and ElementRole.ACTION_SEND in selectors:
        capabilities.append("send_message")
    if ElementRole.CONTAINER_LATEST_RESPONSE in selectors:
        capabilities.append("stream_text_deltas")
    if ElementRole.ACTION_STOP_GENERATION in selectors:
        capabilities.append("stop_generation")
    if ElementRole.ACTION_NEW_CHAT in selectors:
        capabilities.append("new_chat")
    if ElementRole.ACTION_COPY_RESPONSE in selectors:
        capabilities.append("copy_markdown_response")
    if ElementRole.ACTION_MODEL_SELECTOR in selectors:
        capabilities.append("select_model")
    if ElementRole.ACTION_ATTACH_MEDIA in selectors:
        capabilities.append("attach_media")
    return capabilities


def load_skill_json(path: str | Path) -> SkillSpec:
    """Load a SkillSpec from a ``skill.json`` file."""
    return SkillSpec.from_json(Path(path).read_text(encoding="utf-8"))


def dump_findings(findings: DynamicFindings, path: str | Path) -> None:
    """Persist dynamic findings as JSON."""
    Path(path).write_text(json.dumps(findings.model_dump(mode="json"), indent=2), encoding="utf-8")

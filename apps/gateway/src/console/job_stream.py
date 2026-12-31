"""Server-Sent Events stream for one pipeline job.

Shared by the gateway root `/jobs/{job_id}/events` route and the console
`/api/jobs/{job_id}/events` route so both surfaces emit identical frames.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any

from apps.gateway.src.jobs import JobError, JobManager
from apps.gateway.src.orchestrator import PipelineStage

TERMINAL_STAGES = (PipelineStage.COMPLETE, PipelineStage.FAILED)


def _stage_value(stage: Any) -> str:
    return stage.value if hasattr(stage, "value") else str(stage)


def _is_terminal(stage: Any) -> bool:
    return _stage_value(stage) in ("complete", "failed")


def _terminal_payload(job: Any) -> dict[str, Any]:
    stage = _stage_value(job.stage)
    return {
        "event": "complete" if stage == "complete" else "failed",
        "job_id": job.job_id,
        "stage": stage,
        "progress": job.progress,
        "error": job.error,
        "skill_id": job.skill_id,
        "skill_path": job.skill_path,
        "needs_human": job.needs_human,
        "warnings": list(job.warnings),
    }


async def job_event_stream(job_manager: JobManager, job_id: str) -> AsyncIterator[str]:
    """Yield SSE frames for *job_id* until it reaches a terminal stage."""
    job = job_manager.get(job_id)
    if job is None:
        raise JobError(f"Job {job_id} not found")

    queue = job_manager.subscribe_events(job_id)
    try:
        if _is_terminal(job.stage):
            yield f"data: {json.dumps(_terminal_payload(job))}\n\n"
            yield "event: done\ndata: {}\n\n"
            return
        while True:
            try:
                payload = await asyncio.wait_for(queue.get(), timeout=15.0)
            except TimeoutError:
                current = job_manager.get(job_id)
                if current is not None and _is_terminal(current.stage):
                    yield f"data: {json.dumps(_terminal_payload(current))}\n\n"
                    yield "event: done\ndata: {}\n\n"
                    return
                yield ": keep-alive\n\n"
                continue
            yield f"data: {json.dumps(payload)}\n\n"
            if payload.get("event") in ("complete", "failed"):
                yield "event: done\ndata: {}\n\n"
                return
    finally:
        job_manager.unsubscribe_events(job_id, queue)

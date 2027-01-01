import time

import httpx
import pytest

from contract import schemas
from contract.support import (
    claim,
    eventually,
    job_summary,
    registration,
    run_detail,
    run_event,
    submitted,
    validate,
)

pytestmark = pytest.mark.writes


def _submitted_run(api: httpx.Client, name: str) -> str:
    registration(api, name)
    batch = claim(api, name)
    assert batch is not None
    submitted(api, batch["run_name"], [j["sample_id"] for j in batch["jobs"]])
    return str(batch["run_name"])


def test_wrapper_lifecycle(api: httpx.Client, edge: httpx.Client, ns: str, lag: float) -> None:
    run = _submitted_run(api, f"{ns}-wrapper")

    for event_type in ("wrapper_started", "heartbeat"):
        accepted = validate(schemas.RunEventAccepted, run_event(edge, run, {"type": event_type}), 201)
        assert accepted.type == event_type
        assert not accepted.nextflow_log_uploaded and not accepted.wrapper_output_log_uploaded

    files = {
        "nextflow_log": ("nextflow.log", b"nf says hi", "text/plain"),
        "wrapper_output_log": ("wrapper_output.log", b"OOM", "text/plain"),
    }
    exited = validate(schemas.RunEventAccepted, run_event(edge, run, {"type": "wrapper_exited", "exit_code": 0}, files), 201)
    assert exited.nextflow_log_uploaded and exited.wrapper_output_log_uploaded

    def done() -> None:
        detail = run_detail(api, run)
        assert detail["status"] == "completed"
        assert detail["nextflow_log_available"] and detail["wrapper_output_log_available"]

    eventually(done, lag)

    logs = validate(schemas.TaskLogs, api.get(f"task-logs/{run}/nextflow_log"))
    assert [(log.log_type, log.content) for log in logs.logs] == [
        ("nextflow_log", "nf says hi"),
        ("wrapper_output_log", "OOM"),
    ]


def test_slurm_state(api: httpx.Client, edge: httpx.Client, ns: str, lag: float) -> None:
    run = _submitted_run(api, f"{ns}-slurmstate")
    event = {"type": "slurm_state", "state": "PENDING", "reason": "Priority"}
    accepted = validate(schemas.RunEventAccepted, run_event(edge, run, event), 201)
    assert accepted.type == "slurm_state"

    def stored() -> None:
        detail = run_detail(api, run)
        assert (detail["last_known_slurm_state"], detail["slurm_reason"]) == ("PENDING", "Priority")

    eventually(stored, lag)


def test_wrapper_exit_nonzero(api: httpx.Client, edge: httpx.Client, ns: str, lag: float) -> None:
    run = _submitted_run(api, f"{ns}-wrapperfail")
    validate(schemas.RunEventAccepted, run_event(edge, run, {"type": "wrapper_exited", "exit_code": 1}), 201)

    def failed() -> None:
        detail = run_detail(api, run)
        assert detail["status"] == "failed"
        assert detail["slurm_reason"] == "wrapper exited 1"

    eventually(failed, lag)


def test_wrapper_exit_repeated(api: httpx.Client, edge: httpx.Client, ns: str, lag: float) -> None:
    """The wrapper sends wrapper_exited again when it got no answer, the last time without logs (#558)."""
    name = f"{ns}-wrapperrepeat"
    wf, _ = registration(api, name, max_retries=1)
    first = claim(api, name)
    assert first is not None
    run, sample_ids = first["run_name"], [j["sample_id"] for j in first["jobs"]]
    submitted(api, run, sample_ids)

    event = {"type": "wrapper_exited", "exit_code": 1}
    files = {
        "nextflow_log": ("nextflow.log", b"nf says hi", "text/plain"),
        "wrapper_output_log": ("wrapper_output.log", b"OOM", "text/plain"),
    }
    validate(schemas.RunEventAccepted, run_event(edge, run, event, files), 201)
    eventually(lambda: _assert_failed(api, run), lag)
    closed = run_detail(api, run)
    assert job_summary(api, wf["id"])["pending"] == 1

    # The retried job is in its next run, on its last try, when the repeats arrive.
    second = claim(api, name)
    assert second is not None and second["run_name"] != run
    submitted(api, second["run_name"], sample_ids)
    jobs = job_summary(api, wf["id"])
    assert jobs["submitted"] == 1

    for repeat_files in (files, None):
        validate(schemas.RunEventAccepted, run_event(edge, run, event, repeat_files), 201)
    time.sleep(lag)

    _assert_failed(api, run)
    repeated = run_detail(api, run)
    assert repeated["completed_at"] == closed["completed_at"]
    assert repeated["nextflow_log_available"] and repeated["wrapper_output_log_available"]
    logs = validate(schemas.TaskLogs, api.get(f"task-logs/{run}/nextflow_log"))
    assert [log.content for log in logs.logs] == ["nf says hi", "OOM"]
    assert job_summary(api, wf["id"]) == jobs


def _assert_failed(api: httpx.Client, run: str) -> None:
    detail = run_detail(api, run)
    assert (detail["status"], detail["slurm_reason"]) == ("failed", "wrapper exited 1")


def test_wrapper_rejects(edge: httpx.Client, ns: str) -> None:
    run = f"{ns}-nosuch"
    bad_json = edge.post(f"api/runs/{run}/event", data={"event": "not json"})
    validate(schemas.Detail, bad_json, 422)
    validate(schemas.Detail, run_event(edge, run, {}), 422)

    log = {"nextflow_log": ("nextflow.log", b"x", "text/plain")}
    validate(schemas.Detail, run_event(edge, run, {"type": "heartbeat"}, log), 422)
    validate(schemas.Detail, run_event(edge, run, {"type": "wrapper_exited", "exit_code": 0}, log), 404)

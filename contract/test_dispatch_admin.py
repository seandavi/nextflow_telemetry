import httpx
import pytest

from contract import schemas
from contract.support import (
    claim,
    eventually,
    job_summary,
    reconcile,
    register_sample,
    register_workflow,
    registration,
    run_detail,
    start_run,
    validate,
    weblog,
)

pytestmark = pytest.mark.writes


def test_claim_204_when_paused(api: httpx.Client, ns: str) -> None:
    name = f"{ns}-paused"
    wf, _ = registration(api, name)
    pk = wf["id"]
    validate(schemas.Workflow, api.patch(f"workflows/{pk}/status", json={"status": "paused"}))
    try:
        assert claim(api, name) is None
    finally:
        api.patch(f"workflows/{pk}/status", json={"status": "active"})


def test_claim_comma_joined_workflow_ids(api: httpx.Client, ns: str) -> None:
    name = f"{ns}-comma"
    registration(api, name)
    batch = claim(api, [f"{ns}-nosuch,{name}"])
    assert batch is not None and batch["workflow_id"] == name


def test_claim_limit(api: httpx.Client, ns: str) -> None:
    name = f"{ns}-limit"
    wf, _ = registration(api, name, samples=3)
    batch = claim(api, name, limit=1)
    assert batch is not None and len(batch["jobs"]) == 1
    summary = job_summary(api, wf["id"])
    assert (summary["pending"], summary["claimed"]) == (2, 1)


def test_job_priority(api: httpx.Client, ns: str) -> None:
    name = f"{ns}-prio"
    a, b = f"{name}-a", f"{name}-b"
    wf = register_workflow(api, name, collections=[a, b])
    register_sample(api, a)
    second = register_sample(api, b)
    reconcile(api)

    def updated(body: dict) -> int:
        return validate(schemas.JobPriorityUpdated, api.post("admin/job-priority", json=body)).updated

    prioritize_b = {"collection_id": b, "priority": 5, "workflow_pk": wf["id"]}
    assert updated(prioritize_b) == 1
    assert updated(prioritize_b) == 1

    batch = claim(api, name, limit=1)
    assert batch is not None and batch["jobs"][0]["sample_id"] == second["readset_id"]  # new registrations are readset-keyed
    assert updated({"collection_id": b, "priority": 5}) == 0  # the job is claimed
    assert updated({"collection_id": a, "priority": -1, "workflow_pk": wf["id"]}) == 1
    validate(schemas.Detail, api.post("admin/job-priority", json={"collection_id": f"{ns}-nosuch", "priority": 1}), 404)
    validate(schemas.Detail, api.post("admin/job-priority", json={"collection_id": a, "priority": "high"}), 422)


def test_submitted_unknown_run(api: httpx.Client, ns: str) -> None:
    resp = api.post("dispatch/submitted", json={"run_name": f"{ns}-nosuch"})
    validate(schemas.Detail, resp, 404)


def test_close_run(api: httpx.Client, edge: httpx.Client, ns: str) -> None:
    name = f"{ns}-close"
    registration(api, name)
    run = start_run(api, edge, name)["run_name"]

    closed = validate(schemas.ClosedRun, api.post("admin/close-run", json={"run_name": run}))
    assert closed.already_closed is False
    assert run_detail(api, run)["status"] == "completed"

    again = validate(schemas.ClosedRun, api.post("admin/close-run", json={"run_name": run}))
    assert again.already_closed is True
    assert api.post("admin/close-run", json={"run_name": f"{ns}-nosuch"}).status_code == 404


def test_reset_running(api: httpx.Client, edge: httpx.Client, ns: str, lag: float) -> None:
    name = f"{ns}-reset"
    wf, _ = registration(api, name)
    pk = wf["id"]
    start_run(api, edge, name)
    eventually(lambda: _running(api, pk, 1), lag)

    validate(schemas.ResetRunning, api.post("admin/reset-running", params={"workflow_pk": pk}))
    summary = job_summary(api, pk)
    assert summary["running"] == 0 and summary["pending"] >= 1
    assert api.post("admin/reset-running").status_code == 422


def test_dead_letter_list_and_filtered_requeue(api: httpx.Client, edge: httpx.Client, ns: str, lag: float) -> None:
    names = [f"{ns}-dl1", f"{ns}-dl2"]
    pks, runs = [], []
    for name in names:
        wf, _ = registration(api, name, max_retries=0)
        pks.append(wf["id"])
        run = start_run(api, edge, name)["run_name"]
        runs.append(run)
        weblog(edge, run, "completed")
        eventually(lambda wf=wf: _dead(api, wf["id"]), lag)

    def dead_letters(**params: object) -> schemas.DeadLetterList:
        return validate(schemas.DeadLetterList, api.get("admin/dead-letter", params=params))

    first = dead_letters(workflow_pk=pks[0])
    assert first.total == 1
    item = first.items[0]
    assert item.collections == [names[0]]
    assert item.run_name == runs[0]
    assert item.job_status == "failed" and item.resolved_at is None and item.reason
    second = dead_letters(collection=names[1])
    assert second.total == 1 and second.items[0].workflow_pk == pks[1]
    job1 = item.job_id
    failed = validate(schemas.JobList, api.get(f"workflows/{pks[0]}/jobs", params={"status": "failed"}))
    assert [(j.job_id, j.failure_reason) for j in failed.items] == [(job1, item.reason)]

    requeued = validate(schemas.RequeuedDeadLetter, api.post("admin/requeue-dead-letter", json={"job_ids": [job1]}))
    assert requeued.requeued == 1
    assert job_summary(api, pks[0])["pending"] == 1
    assert job_summary(api, pks[1])["failed"] == 1
    assert dead_letters(workflow_pk=pks[0], resolved="true").total == 1

    requeued = validate(schemas.RequeuedDeadLetter, api.post("admin/requeue-dead-letter", json={"collection": names[1]}))
    assert requeued.requeued == 1
    assert job_summary(api, pks[1])["pending"] == 1

    bad = api.post("admin/requeue-dead-letter", content=b"{not json", headers={"Content-Type": "application/json"})
    assert bad.status_code == 422


def _dead(api: httpx.Client, pk: int) -> None:
    assert job_summary(api, pk)["dead_letter"] == 1


def test_deprecated_noops(api: httpx.Client) -> None:
    validate(schemas.RequeuedExpired, api.post("dispatch/requeue-expired", json={}))
    validate(schemas.HeartbeatWatchdog, api.post("admin/heartbeat-watchdog", json={}))


def _running(api: httpx.Client, pk: int, expected: int) -> None:
    assert job_summary(api, pk)["running"] == expected

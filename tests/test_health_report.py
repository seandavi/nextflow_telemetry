"""Test how the fleet health report classifies metaphlan failures (#295).

Owner's rule: flag exit 1 at 10 or more failures that were not retried, per process;
only note the retried ones. Fixtures only: don't run the report against the production
API to check a change, its database runs out of connections."""
from __future__ import annotations

import argparse
import importlib.util
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import pytest

_path = Path(__file__).resolve().parent.parent / ".claude/skills/cmgd-triage/scripts/health_report.py"
_spec = importlib.util.spec_from_file_location("health_report", _path)
mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mod)

PROC = "metaphlan_unknown_viruses_lists_full"


def assess(monkeypatch, failures, jobs=0, dead=0):
    """Run the workflow section over (exit_code, error_action, attempt) failures, newest first."""
    signatures: dict[tuple, int] = {}
    for code, action, _ in failures:
        signatures[code, action] = signatures.get((code, action), 0) + 1

    def fake_get(api, path, timeout=30):
        url = urlsplit(path)
        q = parse_qs(url.query)
        if url.path.endswith("/job-summary"):
            return {"completed": 0, "total": jobs, "completion_pct": 0, "running": 0,
                    "pending": 0, "failed": dead, "dead_letter": dead}
        if url.path.endswith("/failure-signatures"):
            return {"rows": [{"process": PROC, "exit_code": c, "error_action": a, "failures": n}
                             for (c, a), n in signatures.items()]}
        if url.path.endswith("/processes/tasks"):
            assert q["process"] == [PROC]
            offset, limit = int(q.get("offset", ["0"])[0]), int(q["limit"][0])
            return {"rows": [{"exit_code": c, "attempt": n}
                             for c, _, n in failures[offset:offset + limit]]}
        if url.path.endswith("/jobs"):
            return {"items": []}
        return {}

    monkeypatch.setattr(mod, "get", fake_get)
    r = mod.Report()
    args = argparse.Namespace(api="", version=None, window_hours=24, dlq_pct=3.0,
                              fail_pct=8.0, min_unknown=10)
    workflow = {"id": 7, "workflow_id": "cmgd", "version": "2.3.0", "revision": "x"}
    mod.workflow_section(r, args, [workflow], "cmgd")
    return r


@pytest.mark.parametrize("code", ["137", "138", "139", "140"])
def test_first_attempt_oom_is_noise_beside_retried_exit_1(monkeypatch, code):
    r = assess(monkeypatch, [("1", "RETRY", 2), (code, "RETRY", 1)])
    assert r.verdict() == "GREEN"
    assert any("1 attempt-1 OOMs" in n for n in r.notes)


def test_retried_oom_is_flagged_even_behind_a_full_page_of_exit_1(monkeypatch):
    r = assess(monkeypatch, [("1", "RETRY", 1)] * 500 + [("137", "RETRY", 2)])
    assert [a for a in r.attention if "memory scaling" in a] == [
        f"{PROC}: 1 OOM failures include retries (attempts [2]) — memory scaling not keeping up"]


def test_exit_1_samples_given_up_are_flagged_once_and_not_as_oom(monkeypatch):
    # 6 + 4: neither action reaches the threshold of 10 alone
    r = assess(monkeypatch, [("1", "RETRY", 1)] * 20 + [("1", "IGNORE", 3)] * 6 + [("1", None, 3)] * 4)
    assert len(r.attention) == 1
    assert f"{PROC}: 10 exit-1 failures not retried — not OOM" in r.attention[0]
    assert r.notes == [f"{PROC}: 20 exit-1 failures, retried — not OOM"]


def test_retried_exit_1_is_only_noted_however_many(monkeypatch):
    # The 30-day counts of 2.3.0's metaphlan_unknown_viruses_lists_rarefied
    r = assess(monkeypatch, [("1", "RETRY", 1)] * 619 + [("1", "RETRY", 2)] * 47 + [("1", "IGNORE", 3)] * 5)
    assert r.verdict() == "GREEN"
    assert len(r.notes) == 2


def dead_letter_report(monkeypatch, letters, totals):
    """Run the per-collection section over (job_id, collections) letters and jobs per collection."""
    def fake_get(api, path, timeout=30):
        url = urlsplit(path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        if url.path == "/api/admin/dead-letter":
            assert (q["workflow_pk"], q["resolved"]) == ("7", "false")
            offset, limit = int(q["offset"]), int(q["limit"])
            return {"items": [{"job_id": j, "collections": c} for j, c in letters[offset:offset + limit]],
                    "total": len(letters)}
        assert q == {"workflow_id": "cmgd", "workflow_version": "2.3.0"}
        _, _, _, collection, last = url.path.split("/")
        assert last == "summary"
        return {"total_jobs": totals[unquote(collection)]}

    monkeypatch.setattr(mod, "get", fake_get)
    r = mod.Report()
    mod.dead_letter_by_collection(r, argparse.Namespace(api="", dlq_pct=3.0),
                                  {"id": 7, "workflow_id": "cmgd", "version": "2.3.0"})
    return r


def test_dead_letter_by_collection_flags_only_collections_over_the_threshold(monkeypatch):
    letters = [(i, ["Short/2013"]) for i in range(13)] + [(13, ["Short/2013", "Big_2020"]), (14, [])]
    r = dead_letter_report(monkeypatch, letters, {"Short/2013": 292, "Big_2020": 1000})
    assert [" ".join(line.split()) for line in r.lines[1:]] == [
        "Short/2013 14/292 (4.8%)", "(no collection) 1", "Big_2020 1/1000 (0.1%)"]
    assert r.attention == ["Short/2013: dead-letter is 4.8% of its jobs (14/292) — over 3.0% threshold"]


def test_dead_letter_by_collection_reads_every_page_and_counts_a_job_once(monkeypatch):
    letters = [(i, ["Big_2020"]) for i in range(1000)] + [(999, ["Big_2020"]), (1000, ["Big_2020"])]
    r = dead_letter_report(monkeypatch, letters, {"Big_2020": 100_000})
    assert r.lines[1].split() == ["Big_2020", "1001/100000", "(1.0%)"]


def test_workflow_section_breaks_dead_letters_down_when_there_are_any(monkeypatch):
    calls = []
    monkeypatch.setattr(mod, "dead_letter_by_collection", lambda r, args, wf: calls.append(wf["id"]))
    assess(monkeypatch, [])
    assert calls == []
    assess(monkeypatch, [], jobs=100, dead=1)
    assert calls == [7]


def test_metaphlan_task_with_no_exit_code_is_an_abort_not_oom(monkeypatch):
    r = assess(monkeypatch, [("2147483647", None, 2)])
    assert r.verdict() == "GREEN"
    assert "killed/aborted" in r.notes[0]


def test_blocked_daemon_is_flagged(monkeypatch):
    now = mod.datetime.now(mod.timezone.utc).isoformat()
    daemons = [{"agent_id": a, "is_active": True, "last_seen_at": now, "blocked_reason": reason}
               for a, reason in (("ok", None), ("bad", "GITHUB_TOKEN is missing"))]
    monkeypatch.setattr(mod, "get", lambda *a, **k: daemons)
    monkeypatch.setattr(mod, "check_client_drift", lambda r, d: None)
    r = mod.Report()
    mod.daemons_section(r, argparse.Namespace(api="x", daemon_stale_min=15))
    assert r.attention == ["daemon bad is claiming nothing: GITHUB_TOKEN is missing"]


def test_failures_are_counted_by_cluster_with_blank_as_unknown(monkeypatch):
    rows = [("alpine", "failed"), ("alpine", "completed"), ("anvil", "completed"), ("anvil", "expired"),
            (None, "failed"), ("", "completed")]
    listed = [{"run_name": f"r{i}", "cluster": c, "status": s} for i, (c, s) in enumerate(rows)]
    listed.append({"run_name": "old", "status": "failed"})  # a Worker from before the column
    monkeypatch.setattr(mod, "get", lambda api, path: {"runs": listed} if path == "/api/runs" else {})
    r = mod.Report()
    mod.runs_section(r, argparse.Namespace(api="", daemon_stale_min=15, run_max_hours=18))
    assert "  failed or expired, by cluster (newest 7 runs): alpine 1/2, anvil 1/2, unknown 2/3" in r.lines
    assert r.verdict() == "GREEN"


def _breakers(monkeypatch, *rows):
    base = {"failed_launches": 0, "wait_seconds": None, "opened_at": None, "probe_at": None,
            "probe_run": None, "reason": None}
    monkeypatch.setattr(mod, "get", lambda api, path: [{**base, **b} for b in rows])
    r = mod.Report()
    mod.breakers_section(r, argparse.Namespace(api=""))
    return r


def test_open_breakers_are_flagged_with_what_happens_next(monkeypatch):
    since = {"opened_at": "T0", "reason": "run r1: wrapper exited 1"}
    r = _breakers(monkeypatch,
                  {"cluster": "alpine", "state": "open", "failed_launches": 2, "probe_at": "T1", **since},
                  {"cluster": "anvil", "state": "open", "probe_at": "T1", "probe_run": "r9", **since},
                  {"cluster": "fasrc", "state": "held", "opened_at": "T0", "reason": "maintenance"})
    assert r.attention == [
        "alpine gets no work, its circuit breaker is open (run r1: wrapper exited 1); next probe at T1",
        "anvil gets no work, its circuit breaker is open (run r1: wrapper exited 1); probe r9 is in flight",
        "fasrc gets no work, its circuit breaker is held (maintenance); "
        "an admin must close it: POST /api/admin/breakers/fasrc/close",
    ]


def test_a_closed_breaker_is_not_flagged_but_shows_when_it_last_opened(monkeypatch):
    r = _breakers(monkeypatch, {"cluster": "alpine", "state": "closed", "opened_at": "T0", "reason": "why"},
                  {"cluster": "anvil", "state": "closed"})
    assert r.verdict() == "GREEN"
    assert "  alpine    closed, 0 failed launch(es) in a row; last opened T0 (why)" in r.lines
    assert "  anvil     closed, 0 failed launch(es) in a row" in r.lines


def test_a_worker_without_breakers_is_not_an_error(monkeypatch):
    def missing(api, path):
        raise mod.urllib.error.HTTPError(path, 404, "Not Found", None, None)
    monkeypatch.setattr(mod, "get", missing)
    r = mod.Report()
    mod.breakers_section(r, argparse.Namespace(api=""))
    assert r.verdict() == "GREEN"

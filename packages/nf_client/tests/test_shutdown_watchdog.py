"""Tests for the shutdown-hang watchdog (#350).

LOG is what Nextflow 25.10.8 wrote when its weblog endpoint stopped answering;
a small script that writes it and sleeps stands in for the hung Nextflow.
"""
from __future__ import annotations

import json
import shlex

import httpx
import pytest
import respx

from nf_client import run_wrapper, shutdown_watchdog

BASE = "http://telemetry.test/api"
WEBLOG = "http://telemetry.test/telemetry"


def _task(name: str, exit_code: int = 0, error: str = "-") -> str:
    return (
        "Dec-23 15:18:07.327 [Task monitor] DEBUG n.processor.TaskPollingMonitor - Task completed > "
        f"TaskHandler[jobId: 71; id: 5; name: {name}; status: COMPLETED; exit: {exit_code}; "
        f"error: {error}; workDir: /w/10/6b8cbf started: 1; exited: 2026-12-23T22:18:07Z; ]\n"
    )


TASKS = _task("SUB:WORK (s1)") + _task("SUB:MARK_COMPLETE (s1)") + _task("SUB:MARK_COMPLETE (s2)")
BARRIERS = "Dec-23 15:18:07.437 [main] DEBUG nextflow.Session - Session await > all barriers passed\n"
STATS = "Dec-23 15:18:07.444 [main] DEBUG n.trace.WorkflowStatsObserver - Workflow completed > WorkflowStats[]\n"
PUBLISHING = (
    "Dec-23 15:18:07.445 [main] DEBUG nextflow.util.ThreadPoolHelper - "
    "Waiting for file transfers to complete (3 files)\n"
)
TRACE = "Dec-23 15:18:07.935 [main] DEBUG nextflow.trace.TraceFileObserver - Workflow completed -- saving trace file\n"
SENT = (
    "Dec-23 15:18:07.940 [Actor Thread 26] DEBUG nextflow.weblog.WebLogObserver - "
    "Successfully sent message to http://telemetry.test/telemetry -- received status code 200.\n"
)
CACHE_CLOSED = "Dec-23 15:20:03.134 [main] DEBUG nextflow.cache.CacheDB - Closing CacheDB done\n"
ABORTED = "Dec-23 15:18:06.000 [Task monitor] DEBUG nextflow.Session - Session aborted -- Cause: boom\n"
SIGTERM = (
    "Dec-23 15:30:00.000 [SIGTERM handler] DEBUG nextflow.Session - Session aborted -- Cause: SIGTERM\n"
    "Dec-23 15:30:00.100 [SIGTERM handler] DEBUG nextflow.trace.TraceFileObserver - "
    "Workflow completed -- saving trace file\n"
)
LOG = TASKS + BARRIERS + STATS + TRACE


def _hung(tmp_path, text):
    path = tmp_path / ".nextflow.log"
    path.write_text(text)
    return shutdown_watchdog.hung_at_shutdown(path)


@pytest.mark.parametrize("text", [LOG, LOG + SENT, LOG + SIGTERM])
def test_hang_is_recognised(tmp_path, text):
    assert _hung(tmp_path, text) == {"s1": "SUB:MARK_COMPLETE", "s2": "SUB:MARK_COMPLETE"}


@pytest.mark.parametrize("text", [
    "",
    TASKS,                                      # tasks may still be running
    TASKS + BARRIERS + PUBLISHING,              # outputs still being published
    TASKS + BARRIERS + STATS,                   # reports still being rendered
    LOG + CACHE_CLOSED,                         # past the weblog queue
    TASKS + TRACE,                              # no proof that the tasks ended
    TASKS + ABORTED + BARRIERS + TRACE,         # aborted run
    TASKS + BARRIERS + SIGTERM,                 # that line, but not from [main]
])
def test_a_nextflow_that_may_be_working_is_not_hung(tmp_path, text):
    assert _hung(tmp_path, text) is None


def test_only_successful_mark_complete_tasks_are_collected(tmp_path):
    missing_output = (
        "Dec-23 15:18:07.400 [TaskFinalizer-1] INFO  nextflow.processor.TaskProcessor - [10/6b8cbf] NOTE: "
        "Missing output file(s) `MARK_COMPLETE` expected by process `SUB:MARK_COMPLETE (s2)` -- Error is ignored\n"
    )
    failed = _task("SUB:MARK_COMPLETE (s3)", exit_code=1) + _task("SUB:MARK_COMPLETE (s4)", error="boom")
    text = TASKS + missing_output + failed + BARRIERS + TRACE
    assert _hung(tmp_path, text) == {"s1": "SUB:MARK_COMPLETE"}


def _run(tmp_path, monkeypatch, log_text, *, then, weblog=True, timeout="0.4"):
    """Run the wrapper on a fake nextflow: write *log_text*, then run shell *then*.

    The fake is `sh -c <script> nextflow -with-weblog URL`. Returns (rc, requests).
    """
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(shutdown_watchdog, "_TERM_GRACE_SECONDS", 0.2)
    script = f"printf %s {shlex.quote(log_text)} > .nextflow.log; {then}"
    cmd = ["sh", "-c", script, "nextflow", *(["-with-weblog", WEBLOG] if weblog else [])]
    return run_wrapper.main([
        "--run-name", "r-hang", "--telemetry-url", BASE, "--heartbeat-seconds", "0",
        "--hang-timeout-seconds", timeout, "--", *cmd,
    ])


@pytest.fixture
def server():
    with respx.mock(assert_all_called=False) as rx:
        rx.post(f"{BASE}/runs/r-hang/event").mock(return_value=httpx.Response(201, json={}))
        rx.post(WEBLOG, name="weblog").mock(return_value=httpx.Response(200, json={}))
        yield rx


def test_hung_nextflow_is_replayed_then_killed(tmp_path, monkeypatch, server):
    # Like the real one, it ignores SIGTERM.
    rc = _run(tmp_path, monkeypatch, LOG, then="trap '' TERM; exec sleep 60")

    assert rc == 137
    bodies = [json.loads(c.request.content) for c in server["weblog"].calls]
    assert [(b["runName"], b["event"], b["trace"]) for b in bodies] == [
        ("r-hang", "process_completed", {"process": "SUB:MARK_COMPLETE", "tag": tag, "status": "COMPLETED"})
        for tag in ("s1", "s2")
    ]
    # The run closes after the replay: closing sweeps the jobs that are still open.
    last = server.calls[-1].request
    assert last.url.path == "/api/runs/r-hang/event"
    assert b"wrapper_exited" in last.content and b'name="nextflow_log"' in last.content


@pytest.mark.parametrize("log_text, then, weblog, timeout", [
    (TASKS + BARRIERS + PUBLISHING, "sleep 1.5", True, "0.4"),
    # The weblog queue is slow but moving, so the log keeps changing.
    (LOG, "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do echo sent >> .nextflow.log; sleep 0.1; done", True, "0.8"),
    (LOG, "sleep 1.5", False, "0.4"),
    (LOG, "sleep 1.5", True, "0"),
], ids=["publishing", "queue-draining", "no-weblog", "disabled"])
def test_nextflow_is_left_alone(tmp_path, monkeypatch, server, log_text, then, weblog, timeout):
    assert _run(tmp_path, monkeypatch, log_text, then=then, weblog=weblog, timeout=timeout) == 0
    assert not server["weblog"].called


def test_not_killed_until_the_server_accepts_the_replay(tmp_path, monkeypatch, server):
    """Killing it first would close the run and send finished samples back to run again."""
    server["weblog"].mock(side_effect=[
        httpx.ConnectError("unreachable"), httpx.Response(503),
        httpx.Response(200), httpx.Response(200),
    ])
    assert _run(tmp_path, monkeypatch, LOG, then="exec sleep 60") == 143
    assert server["weblog"].call_count == 4

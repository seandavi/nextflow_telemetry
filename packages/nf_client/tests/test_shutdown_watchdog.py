"""Tests for the shutdown-hang watchdog (#350).

LOG and WEBLOG_STACK are what Nextflow 25.10.8 wrote, without a trace report, when its
weblog endpoint stopped answering; a small script that writes the log, answers SIGQUIT
with a thread dump and sleeps stands in for the hung Nextflow.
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
ABORTED = "Dec-23 15:18:06.000 [Task monitor] DEBUG nextflow.Session - Session aborted -- Cause: boom\n"
SIGTERM = (
    "Dec-23 15:30:00.000 [SIGTERM handler] DEBUG nextflow.Session - Session aborted -- Cause: SIGTERM\n"
    "Dec-23 15:30:00.100 [SIGTERM handler] DEBUG nextflow.trace.TraceFileObserver - "
    "Workflow completed -- saving trace file\n"
)
LOG = TASKS + BARRIERS + STATS

# The top of the main thread in a thread dump.
WEBLOG_STACK = (
    "\tat groovyx.gpars.agent.AgentBase.await(AgentBase.java:227)\n"
    "\tat nextflow.weblog.WebLogObserver.onFlowComplete(WebLogObserver.groovy:159)\n"
)
TRACE_STACK = (
    "\tat groovyx.gpars.agent.AgentBase.await(AgentBase.java:227)\n"
    "\tat nextflow.trace.TraceFileObserver.onFlowComplete(TraceFileObserver.groovy:149)\n"
)
# Another thread is sending: that alone doesn't mean that Nextflow waits for it.
SENDER = (
    '"Actor Thread 1" #37 daemon prio=5 os_prio=0 cpu=60.31ms elapsed=23.32s\n'
    "\tat nextflow.weblog.WebLogObserver.sendHttpMessage(WebLogObserver.groovy:238)\n\n"
)


def _marks(tmp_path, text):
    path = tmp_path / ".nextflow.log"
    path.write_text(text)
    return shutdown_watchdog.finished_marks(path)


@pytest.mark.parametrize("text", [LOG, LOG + TRACE, LOG + SENT, LOG + SIGTERM])
def test_finished_run_yields_its_marks(tmp_path, text):
    assert _marks(tmp_path, text) == {"s1": "SUB:MARK_COMPLETE", "s2": "SUB:MARK_COMPLETE"}


@pytest.mark.parametrize("text", [
    "",
    TASKS,                                      # tasks may still be running
    TASKS + STATS,                              # no proof that the tasks ended
    TASKS + ABORTED + BARRIERS + STATS,         # aborted run
    TASKS + BARRIERS + SIGTERM,                 # stopped while publishing
])
def test_unfinished_run_yields_nothing(tmp_path, text):
    assert _marks(tmp_path, text) is None


def test_only_successful_mark_complete_tasks_are_collected(tmp_path):
    missing_output = (
        "Dec-23 15:18:07.400 [TaskFinalizer-1] INFO  nextflow.processor.TaskProcessor - [10/6b8cbf] NOTE: "
        "Missing output file(s) `MARK_COMPLETE` expected by process `SUB:MARK_COMPLETE (s2)` -- Error is ignored\n"
    )
    failed = _task("SUB:MARK_COMPLETE (s3)", exit_code=1) + _task("SUB:MARK_COMPLETE (s4)", error="boom")
    text = TASKS + missing_output + failed + BARRIERS + STATS
    assert _marks(tmp_path, text) == {"s1": "SUB:MARK_COMPLETE"}


IDLE = "while :; do sleep 0.05; done"
IDLE_THEN_EXIT = "i=0; while [ $i -lt 30 ]; do sleep 0.05; i=$((i+1)); done; exit 0"


def _run(tmp_path, monkeypatch, log_text, *, then, weblog=True, timeout="0.4",
         stack=WEBLOG_STACK, open_log="exec 3> .nextflow.log", on_quit=None):
    """Run the wrapper on a fake nextflow: write *log_text*, then run shell *then*.

    The fake is `sh -c <script> nextflow -with-weblog URL`. Like the JVM it keeps its
    log open and answers SIGQUIT with a thread dump, whose main thread is in *stack*.
    """
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(shutdown_watchdog, "_TERM_GRACE_SECONDS", 0.2)
    monkeypatch.setattr(shutdown_watchdog, "_DUMP_TIMEOUT", 2)
    (tmp_path / "dump").write_text(
        f'"main" #1 prio=5 os_prio=0 cpu=1522.39ms\n   java.lang.Thread.State: WAITING (parking)\n{stack}\n{SENDER}'
    )
    dump = (
        "n=$((n+1)); echo; echo \"Full thread dump OpenJDK 64-Bit Server VM (17.0.21.1 $n):\"; "
        "cat dump; echo 'JNI global refs: 31, weak refs: 0'"
    )
    script = (
        f"trap {shlex.quote(on_quit or dump)} QUIT; {open_log}; "
        f"printf %s {shlex.quote(log_text)} >&3; {then}"
    )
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
    rc = _run(tmp_path, monkeypatch, LOG, then=f"trap '' TERM; {IDLE}")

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
    (TASKS, IDLE_THEN_EXIT, True, "0.4"),
    # The weblog queue is slow but moving, so the log keeps changing.
    (LOG, "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do echo sent >&3; sleep 0.1; done", True, "0.8"),
    (LOG, IDLE_THEN_EXIT, False, "0.4"),
    (LOG, IDLE_THEN_EXIT, True, "0"),
], ids=["tasks-running", "queue-draining", "no-weblog", "disabled"])
def test_nextflow_is_left_alone(tmp_path, monkeypatch, server, log_text, then, weblog, timeout):
    assert _run(tmp_path, monkeypatch, log_text, then=then, weblog=weblog, timeout=timeout) == 0
    assert not server["weblog"].called


@pytest.mark.parametrize("log_text, stack", [
    (TASKS + BARRIERS + PUBLISHING, "\tat nextflow.util.ThreadPoolHelper.await(ThreadPoolHelper.groovy:43)\n"),
    (LOG + TRACE, TRACE_STACK),
], ids=["publishing", "writing-trace"])
def test_left_alone_while_main_thread_is_elsewhere(tmp_path, monkeypatch, server, log_text, stack):
    """A stalled trace file looks finished in the log; it may still be completed."""
    assert _run(tmp_path, monkeypatch, log_text, then=IDLE_THEN_EXIT, stack=stack) == 0
    assert not server["weblog"].called


def test_left_alone_when_it_ignores_the_dump_request(tmp_path, monkeypatch, server):
    assert _run(tmp_path, monkeypatch, LOG, then=IDLE_THEN_EXIT, on_quit=":") == 0
    assert not server["weblog"].called


def test_no_sigquit_when_it_would_kill(tmp_path, monkeypatch, server):
    """A JVM run with -Xrs doesn't catch SIGQUIT."""
    assert _run(tmp_path, monkeypatch, LOG, then="exec sleep 1.5") == 0
    assert not server["weblog"].called


def test_log_of_an_earlier_run_is_not_used(tmp_path, monkeypatch, server):
    """With `-log current.log`, .nextflow.log is a leftover of an earlier hung run."""
    (tmp_path / ".nextflow.log").write_text(LOG)
    assert _run(tmp_path, monkeypatch, TASKS, then=IDLE_THEN_EXIT, open_log="exec 3> current.log") == 0
    assert not server["weblog"].called


def test_log_appended_to_an_earlier_one_is_not_used(tmp_path, monkeypatch, server):
    """Nextflow appends to the old log when it can't rename it (read-only directory)."""
    (tmp_path / ".nextflow.log").write_text(_task("SUB:MARK_COMPLETE (stale)") + BARRIERS + STATS)
    assert _run(tmp_path, monkeypatch, LOG, then=IDLE_THEN_EXIT, open_log="exec 3>> .nextflow.log") == 0
    assert not server["weblog"].called


def test_earlier_log_that_was_rotated_does_not_matter(tmp_path, monkeypatch, server):
    (tmp_path / ".nextflow.log").write_text(_task("SUB:MARK_COMPLETE (stale)") + BARRIERS + STATS)
    rotate = "mv .nextflow.log .nextflow.log.1; exec 3> .nextflow.log"
    assert _run(tmp_path, monkeypatch, LOG, then=IDLE, open_log=rotate) == 143
    tags = [json.loads(c.request.content)["trace"]["tag"] for c in server["weblog"].calls]
    assert tags == ["s1", "s2"]


def test_not_killed_until_the_server_accepts_the_replay(tmp_path, monkeypatch, server):
    """Killing it first would close the run and send finished samples back to run again."""
    server["weblog"].mock(side_effect=[
        httpx.ConnectError("unreachable"), httpx.Response(503),
        httpx.Response(200), httpx.Response(200),
    ])
    assert _run(tmp_path, monkeypatch, LOG, then=IDLE) == 143
    assert server["weblog"].call_count == 4

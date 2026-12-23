"""End a Nextflow that hangs at shutdown on a stalled weblog POST (#350).

The nf-weblog plugin sends events one at a time over a connection without a
timeout, and Nextflow waits for that queue before it exits. One POST that never
returns blocks the exit for good, and the events behind it are lost, among them
the MARK_COMPLETE ones that complete the jobs.

Once `.nextflow.log` proves that hang, the watchdog sends the MARK_COMPLETE
events again and then kills Nextflow, so the wrapper can close the run.
"""
from __future__ import annotations

import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

HANG_TIMEOUT_SECONDS_DEFAULT = 600
_POLL_SECONDS_MAX = 30
_POST_TIMEOUT = 10
_TERM_GRACE_SECONDS = 30

# "exit: 0; error: -" matters: a failed task also logs "status: COMPLETED".
_MARK_COMPLETE_RE = re.compile(
    r"Task completed > TaskHandler\[.*?\bname: (?P<process>\S*MARK_COMPLETE) \((?P<tag>[^)]+)\); "
    r"status: COMPLETED; exit: 0; error: -;"
)


def hung_at_shutdown(log_path: Path) -> dict[str, str] | None:
    """Return {tag: process} of the successful MARK_COMPLETE tasks, or None unless
    the main thread is where a stalled weblog leaves it.

    A clean shutdown logs, on [main]: all barriers passed (no task is left), the
    thread pools closed (every file is published), the reports, "TraceFileObserver -
    Workflow completed", and after the weblog queue drains "Closing CacheDB". So the
    evidence is the TraceFileObserver line being the last one from [main]. It is
    written after the publishing and the reports, which can take hours; the
    "Workflow completed" lines of other observers are not. An aborted run doesn't
    count, because its tasks may still be running.
    """
    marks: dict[str, str] = {}
    barriers_passed = aborted = hung = False
    with log_path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if m := _MARK_COMPLETE_RE.search(line):
                marks[m["tag"]] = m["process"]
            elif " NOTE: " in line:
                # The task failed after it was logged as completed (missing output).
                for tag, process in list(marks.items()):
                    if f"`{process} ({tag})`" in line:
                        del marks[tag]
            elif not hung and ("Session aborted" in line or "Execution cancelled" in line):
                aborted = True
            if " [main] " in line:
                barriers_passed = barriers_passed or "Session await > all barriers passed" in line
                hung = (
                    barriers_passed and not aborted
                    and "TraceFileObserver - Workflow completed" in line
                )
    return marks if hung else None


def _weblog_url(nextflow_cmd: list[str]) -> str | None:
    try:
        return nextflow_cmd[nextflow_cmd.index("-with-weblog") + 1]
    except (ValueError, IndexError):
        return None


def _replay(url: str, run_name: str, marks: dict[str, str]) -> bool:
    """POST each MARK_COMPLETE to the weblog endpoint; False at the first failure.

    The server completes a job only while it is still open under this run, so a
    repeat of an event it already has changes nothing. There is no task_id, so the
    server stores no task row and the original event, if it ever lands, still can.
    """
    try:
        with httpx.Client(timeout=_POST_TIMEOUT) as client:
            for tag, process in marks.items():
                client.post(url, json={
                    "runName": run_name,
                    "event": "process_completed",
                    "utcTime": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "trace": {"process": process, "tag": tag, "status": "COMPLETED"},
                }).raise_for_status()
    except httpx.HTTPError as e:
        _say(f"MARK_COMPLETE replay failed, leaving nextflow alone for now: {e}")
        return False
    return True


def _say(message: str) -> None:
    print(f"[run_wrapper] {message}", file=sys.stderr, flush=True)


def _log_state(log_path: Path) -> tuple[int, int] | None:
    try:
        st = log_path.stat()
    except OSError:
        return None
    return st.st_size, st.st_mtime_ns


def wait(
    proc: subprocess.Popen,
    *,
    nextflow_cmd: list[str],
    log_path: Path,
    run_name: str,
    hang_timeout: float,
) -> int:
    """`proc.wait()`, but end *proc* once it is hung at shutdown.

    Acts only when the log hasn't changed for *hang_timeout* seconds and
    `hung_at_shutdown` agrees. A weblog queue that is slow but moving logs every
    response, so it keeps the log changing. Nextflow is killed only after every
    MARK_COMPLETE was accepted: closing the run first would send those jobs back to
    be run again. If the server can't be reached it is left running, and the replay
    is tried again after another *hang_timeout*.
    """
    url = _weblog_url(nextflow_cmd)
    if hang_timeout <= 0 or url is None:
        return proc.wait()

    seen = _log_state(log_path)
    idle_since = time.monotonic()
    while True:
        try:
            return proc.wait(timeout=min(_POLL_SECONDS_MAX, hang_timeout / 2))
        except subprocess.TimeoutExpired:
            pass
        state = _log_state(log_path)
        if state is None or state != seen:
            seen, idle_since = state, time.monotonic()
            continue
        if time.monotonic() - idle_since < hang_timeout:
            continue
        idle_since = time.monotonic()
        try:
            marks = hung_at_shutdown(log_path)
            if marks is None or not _replay(url, run_name, marks):
                continue
        except Exception as e:  # the watchdog must never fail the run
            _say(f"shutdown watchdog error: {e}")
            continue
        if _log_state(log_path) != seen:
            continue  # it moved during the replay, so it isn't stuck
        _say(
            f"nextflow is hung at shutdown on its weblog queue (#350): log idle for "
            f"{hang_timeout:g}s; replayed {len(marks)} MARK_COMPLETE event(s), killing it"
        )
        proc.terminate()
        try:
            return proc.wait(timeout=_TERM_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            proc.kill()
            return proc.wait()

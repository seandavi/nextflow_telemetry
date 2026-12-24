"""End a Nextflow that hangs at shutdown on a stalled weblog POST (#350).

The nf-weblog plugin sends events one at a time over a connection without a
timeout, and Nextflow waits for that queue before it exits. One POST that never
returns blocks the exit for good, and the events behind it are lost, among them
the MARK_COMPLETE ones that complete the jobs.

Once a thread dump of the running JVM proves that hang, the watchdog sends the
MARK_COMPLETE events again and then kills Nextflow, so the wrapper can close the run.
"""
from __future__ import annotations

import os
import re
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

import httpx

HANG_TIMEOUT_SECONDS_DEFAULT = 600
_POLL_SECONDS_MAX = 30
_POST_TIMEOUT = 10
_TERM_GRACE_SECONDS = 30
_DUMP_TIMEOUT = 10

# "exit: 0; error: -" matters: a failed task also logs "status: COMPLETED".
_MARK_COMPLETE_RE = re.compile(
    r"Task completed > TaskHandler\[.*?\bname: (?P<process>\S*MARK_COMPLETE) \((?P<tag>[^)]+)\); "
    r"status: COMPLETED; exit: 0; error: -;"
)


_DUMP_RE = re.compile(r"^Full thread dump .*?^JNI global refs", re.MULTILINE | re.DOTALL)
_MAIN_THREAD_RE = re.compile(r'^"main" #1 .*?(?=^\s*$)', re.MULTILINE | re.DOTALL)
_WEBLOG_WAIT = "at nextflow.weblog.WebLogObserver.onFlowComplete("


def finished_marks(log_path: Path) -> dict[str, str] | None:
    """Return {tag: process} of the successful MARK_COMPLETE tasks, or None while
    tasks may still be running.

    "All barriers passed" on [main] means no task is left. An aborted run gets there
    without finishing its tasks, so it doesn't count; an abort after the observers
    were told the workflow completed is only someone trying to stop the hang.
    """
    marks: dict[str, str] = {}
    barriers_passed = completed = False
    with log_path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if m := _MARK_COMPLETE_RE.search(line):
                marks[m["tag"]] = m["process"]
            elif " NOTE: " in line:
                # The task failed after it was logged as completed (missing output).
                for tag, process in list(marks.items()):
                    if f"`{process} ({tag})`" in line:
                        del marks[tag]
            elif not completed and ("Session aborted" in line or "Execution cancelled" in line):
                return None
            elif " [main] " in line:
                barriers_passed = barriers_passed or "Session await > all barriers passed" in line
                completed = completed or (barriers_passed and "Observer - Workflow completed" in line)
    return marks if barriers_passed else None


def log_id(log_path: Path) -> tuple[int, int] | None:
    """The device and inode of *log_path*, or None if it doesn't exist."""
    try:
        st = log_path.stat()
    except OSError:
        return None
    return st.st_dev, st.st_ino


def _owns_log(pid: int, log_path: Path, previous_log: tuple[int, int] | None) -> bool:
    """True if process *pid* has *log_path* open and the file is new since *previous_log*.

    The file may instead be left over from an earlier run (`-log`, NXF_LOG_FILE).
    Nextflow renames such a file at startup, but appends to it when it can't, and
    then the tasks in it are not all from this run.
    Without /proc, or when *pid* only launched the JVM, there is no proof.
    """
    if log_id(log_path) == previous_log:
        return False
    try:
        for fd in Path(f"/proc/{pid}/fd").iterdir():
            try:
                if os.path.samefile(fd, log_path):
                    return True
            except OSError:
                continue
    except OSError:
        pass
    return False


def _catches_sigquit(pid: int) -> bool:
    """A JVM answers SIGQUIT with a thread dump, but one run with -Xrs dies of it."""
    try:
        status = Path(f"/proc/{pid}/status").read_text()
    except OSError:
        return False
    m = re.search(r"^SigCgt:\s*([0-9a-f]+)", status, re.MULTILINE)
    return m is not None and bool(int(m[1], 16) >> (signal.SIGQUIT - 1) & 1)


def _last_dump(output: str) -> str | None:
    dumps = _DUMP_RE.findall(output)
    return dumps[-1] if dumps else None


def _waits_for_weblog(proc: subprocess.Popen, output: Callable[[], str]) -> bool:
    """Ask the JVM for a thread dump: is its main thread waiting for the weblog queue?

    Nextflow gets there after the last task ended and every file was published. The
    log can't tell: it looks the same while an observer writes the trace or a report.
    SIGQUIT works with a plain JRE, unlike jstack; the dump comes in on stdout.
    """
    if not _catches_sigquit(proc.pid):
        return False
    previous = _last_dump(output())
    proc.send_signal(signal.SIGQUIT)
    deadline = time.monotonic() + _DUMP_TIMEOUT
    while time.monotonic() < deadline:
        time.sleep(0.1)
        dump = _last_dump(output())
        if dump is not None and dump != previous:  # its timings differ every time
            main_thread = _MAIN_THREAD_RE.search(dump)
            return main_thread is not None and _WEBLOG_WAIT in main_thread[0]
    return False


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
    previous_log: tuple[int, int] | None,
    run_name: str,
    hang_timeout: float,
    output: Callable[[], str],
) -> int:
    """`proc.wait()`, but end *proc* once it is hung at shutdown.

    Acts only when the log hasn't changed for *hang_timeout* seconds, *proc* is the
    one writing it, its tasks are finished and its main thread waits for the weblog
    queue. *previous_log* is the `log_id` from before *proc* started: a log that was
    already there is not used. *output* returns what *proc* has printed so far. A weblog
    queue that is slow but moving logs every response, so it keeps the log changing. Nextflow is killed only after every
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
            if not _owns_log(proc.pid, log_path, previous_log):
                continue
            marks = finished_marks(log_path)
            if marks is None or not _waits_for_weblog(proc, output):
                continue
            if not _replay(url, run_name, marks):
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

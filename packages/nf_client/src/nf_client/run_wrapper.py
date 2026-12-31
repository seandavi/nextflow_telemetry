"""Instrumentation wrapper around `nextflow run`.

Runs inside a SLURM job (or any executor) and emits run-lifecycle events
to the telemetry server before, during, and after the nextflow subprocess.
Implements Phase 3 of issue #62 / sub-issue #67.

Event sequence per run:

    wrapper_started   — wrapper began execution on a compute node
    pre_nextflow      — about to exec nextflow (queue wait recorded)
    heartbeat         — every N seconds while nextflow is alive
    wrapper_exited    — nextflow returned (any exit code); .nextflow.log attached

Telemetry POSTs are best-effort; any failure is logged to stderr and
swallowed. The wrapper must never fail a run because of instrumentation.
Only wrapper_exited is retried, for up to 3 minutes: it closes the run, and
without it the server waits for the liveness timeout and never gets the log (#558).
"""
from __future__ import annotations

import argparse
import collections
import errno
import json
import os
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TextIO

import httpx

from . import shutdown_watchdog


_HEARTBEAT_SECONDS_DEFAULT = 60
_LOG_UPLOAD_TIMEOUT = 60
_EVENT_POST_TIMEOUT = 10
# Limit on everything wrapper_exited may take: requests, waits and the last try
# without logs. It has to fit in the 10 minutes between the submit template's USR1
# and the walltime kill, next to Nextflow's shutdown and the removal of the run directory.
_EXIT_TOTAL_SECONDS = 180.0
# The part of that limit kept for sending the event without its logs.
_EXIT_NO_LOGS_SECONDS = 20.0
_EXIT_RETRY_DELAY_FIRST = 2.0
_EXIT_RETRY_DELAY_MAX = 30.0
# Server caps at 4 MB; keep some headroom for multipart overhead.
_WRAPPER_LOG_MAX_CHARS = 3 * 1024 * 1024


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _post_event(client: httpx.Client | None, run_name: str, body: dict) -> None:
    """POST a run-lifecycle event once. Errors are logged and swallowed.

    Logs both transport-level failures (network down, timeout) and HTTP-level
    failures (4xx/5xx). httpx does not raise on non-2xx responses, so a
    server-side rejection (e.g. the orphan-log 404 from PR #64) would otherwise
    look like a successful no-op in the wrapper logs.

    Accepts ``client=None`` (no-op telemetry mode) for the case where the
    httpx client could not be constructed — see main(); the run still runs.

    The path is *relative* (``runs/{run_name}/event``) so it composes
    cleanly with whatever path prefix the operator chose for ``base_url``.
    Mirrors the JobClient convention: ``base_url`` ends with ``/`` and is
    treated as the API root.
    """
    if client is None:
        return
    outcome = _send(client, run_name, body, None, _EVENT_POST_TIMEOUT)
    if not _delivered(outcome):
        _log_failure(body, outcome)


def _send(
    client: httpx.Client, run_name: str, body: dict, files: dict | None, timeout: float,
) -> httpx.Response | Exception:
    try:
        return client.post(
            f"runs/{run_name}/event",
            data={"event": json.dumps(body)},
            files=files,
            timeout=timeout,
        )
    except Exception as e:
        return e


def _delivered(outcome: httpx.Response | Exception) -> bool:
    return isinstance(outcome, httpx.Response) and outcome.is_success


def _log_failure(body: dict, outcome: httpx.Response | Exception) -> None:
    event_type = body.get("type", "<unknown>")
    if isinstance(outcome, httpx.Response):
        # Truncate body so a stray HTML error page doesn't flood the log.
        body_preview = outcome.text[:500].replace("\n", " ")
        message = f"returned {outcome.status_code}: {body_preview}"
    else:
        message = f"failed: {outcome or type(outcome).__name__}"
    print(f"[run_wrapper] telemetry POST {event_type} {message}", file=sys.stderr, flush=True)


def _send_within(
    seconds: float, client: httpx.Client, run_name: str, body: dict, files: dict | None, timeout: float,
) -> httpx.Response | Exception:
    """`_send`, but give up waiting after *seconds*.

    httpx timeouts apply to each connect, read and write, not to the request as a
    whole, and not to a DNS lookup. So the request runs in a daemon thread, which is
    left behind when time is up. If it still arrives, the server sees a repeat.
    """
    outcomes: list[httpx.Response | Exception] = []
    thread = threading.Thread(
        target=lambda: outcomes.append(_send(client, run_name, body, files, timeout)),
        daemon=True, name="nf-exit-post",
    )
    try:
        thread.start()
    except RuntimeError as e:  # can't start new thread
        return e
    thread.join(timeout=seconds)
    return outcomes[0] if outcomes else httpx.TimeoutException(f"no answer within {seconds:.0f}s")


def _worth_retrying(outcome: httpx.Response | Exception) -> bool:
    if isinstance(outcome, httpx.Response):
        return outcome.status_code == 429 or outcome.status_code >= 500
    return isinstance(
        outcome,
        (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError, httpx.ProxyError),
    )


def _post_exit_event(
    client: httpx.Client | None, run_name: str, body: dict, files: dict | None,
) -> None:
    """POST wrapper_exited, retrying until it arrives or _EXIT_TOTAL_SECONDS are over.

    The logs are dropped when the server finds them too large (413) and for the last
    _EXIT_NO_LOGS_SECONDS: closing the run matters more. A repeat of an event that did
    arrive changes nothing on the server (contract/test_wrapper.py).
    """
    if client is None:
        return
    deadline = time.monotonic() + _EXIT_TOTAL_SECONDS
    delay = _EXIT_RETRY_DELAY_FIRST

    def seconds_left() -> float:
        return deadline - time.monotonic() - (_EXIT_NO_LOGS_SECONDS if files else 0)

    while True:
        left = seconds_left()
        if left <= 0 and files:
            print("[run_wrapper] sending wrapper_exited without logs", file=sys.stderr, flush=True)
            files, delay = None, _EXIT_RETRY_DELAY_FIRST
            continue
        if left <= 0:
            break
        timeout = min(left, _LOG_UPLOAD_TIMEOUT if files else _EVENT_POST_TIMEOUT)
        outcome = _send_within(left, client, run_name, body, files, timeout)
        if _delivered(outcome):
            return
        _log_failure(body, outcome)
        if files and isinstance(outcome, httpx.Response) and outcome.status_code == 413:
            files = None
            continue
        if not _worth_retrying(outcome):
            return
        left = seconds_left()
        if not files and delay >= left:
            break
        time.sleep(max(0.0, min(delay, left)))
        delay = min(delay * 2, _EXIT_RETRY_DELAY_MAX)
    print("[run_wrapper] giving up on wrapper_exited", file=sys.stderr, flush=True)


def _wait_seconds_from_slurm() -> int | None:
    """Compute submit→start queue wait from SLURM env, if available.

    Both SLURM_SUBMIT_TIME and SLURM_JOB_START_TIME are unix timestamps
    (string-encoded integers). Returns None when either is absent,
    unparseable, or when the computed delta is negative (which would
    indicate inconsistent env vars and is never a meaningful queue wait).
    The caller still includes the key in the event payload (as null) so
    the schema is uniform across SLURM and non-SLURM runs.
    """
    submit = os.environ.get("SLURM_SUBMIT_TIME")
    start = os.environ.get("SLURM_JOB_START_TIME")
    if not submit or not start:
        return None
    try:
        delta = int(start) - int(submit)
    except ValueError:
        return None
    return delta if delta >= 0 else None


def _hostname() -> str:
    return os.environ.get("HOSTNAME") or os.uname().nodename


def _read_nextflow_log(log_path: Path, max_bytes: int = 16 * 1024 * 1024) -> bytes | None:
    """Best-effort read of the .nextflow.log file, capped at the server's size limit.

    Returns None if the file is missing or unreadable. Truncates from the
    *front* (keeps the tail) on oversized files, since the failure context
    we care about is at the end.
    """
    if not log_path.is_file():
        return None
    try:
        size = log_path.stat().st_size
        with log_path.open("rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
            return fh.read()
    except Exception as e:
        print(f"[run_wrapper] could not read {log_path}: {e}", file=sys.stderr, flush=True)
        return None


class _CaptureBuffer:
    """Bounded append-only string buffer for the wrapper's combined output.

    Trims from the *front* when oversize: the failure context we care about
    lives at the tail (the last things printed before nextflow died), so
    keeping the tail is correct. Thread-safe; the reader thread and the
    Python `print` callsites in the main thread share one buffer.
    """

    def __init__(self, max_chars: int = _WRAPPER_LOG_MAX_CHARS) -> None:
        self._chunks: collections.deque[str] = collections.deque()
        self._chars = 0
        self._max = max_chars
        self._lock = threading.Lock()

    def append(self, data: str) -> None:
        if not data:
            return
        with self._lock:
            self._chunks.append(data)
            self._chars += len(data)
            while self._chars > self._max and self._chunks:
                evicted = self._chunks.popleft()
                self._chars -= len(evicted)

    def text(self) -> str:
        with self._lock:
            return "".join(self._chunks)

    def encoded(self) -> bytes:
        return self.text().encode("utf-8", errors="replace")

    def is_empty(self) -> bool:
        with self._lock:
            return not self._chunks


class _TeeWriter:
    """File-like wrapper that writes to *primary* and also appends to *buffer*.

    Replaces ``sys.stdout`` / ``sys.stderr`` so every ``print()`` from the
    wrapper or from libraries it calls accumulates in the capture buffer
    in addition to reaching the slurm-job stdout/stderr file as before.

    Subprocesses inherit the real underlying file descriptors (via
    ``fileno()``), not this Python wrapper — so the nextflow subprocess's
    output bypasses the tee. The reader thread set up around its
    ``stdout=PIPE`` captures that stream separately and feeds it into
    the same buffer.
    """

    def __init__(self, primary: TextIO, buffer: _CaptureBuffer) -> None:
        self._primary = primary
        self._buffer = buffer

    def write(self, data: str) -> int:
        self._buffer.append(data)
        return self._primary.write(data)

    def flush(self) -> None:
        self._primary.flush()

    def isatty(self) -> bool:
        return False

    def fileno(self) -> int:
        return self._primary.fileno()

    def __getattr__(self, name: str):
        # encoding, errors, newlines, mode, name, … all delegate to primary
        return getattr(self._primary, name)


def _spawn_capture_reader(
    proc: subprocess.Popen,
    buffer: _CaptureBuffer,
    echo_to: TextIO,
) -> threading.Thread:
    """Stream the subprocess's merged stdout/stderr to *echo_to* and *buffer*.

    The subprocess must have been launched with ``stdout=PIPE``,
    ``stderr=STDOUT``, ``bufsize=1``, ``text=True`` so we get one decoded
    line per ``readline()`` call. ``echo_to`` should be the *underlying*
    stdout (e.g. ``sys.__stdout__``), not the tee — otherwise lines would
    end up in the capture buffer twice.
    """
    def _reader() -> None:
        assert proc.stdout is not None
        try:
            for line in iter(proc.stdout.readline, ""):
                buffer.append(line)
                echo_to.write(line)
                echo_to.flush()
        finally:
            try:
                proc.stdout.close()
            except Exception:
                pass

    thread = threading.Thread(target=_reader, daemon=True, name="nf-capture")
    thread.start()
    return thread


class _Heartbeat:
    """Daemon thread that POSTs heartbeat events on a fixed interval.

    Pass ``interval_seconds <= 0`` to disable heartbeats entirely (start()
    becomes a no-op, no thread is created). Otherwise the value is the
    number of seconds between heartbeats; sub-second values are allowed
    so tests can exercise the loop without real waits.
    """

    def __init__(self, client: httpx.Client | None, run_name: str, interval_seconds: float) -> None:
        self._client = client
        self._run_name = run_name
        self._interval = interval_seconds
        self._stop = threading.Event()
        self._enabled = interval_seconds > 0
        self._thread = (
            threading.Thread(target=self._loop, daemon=True, name="nf-heartbeat")
            if self._enabled else None
        )

    def start(self) -> None:
        if self._thread is not None:
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def join(self, timeout: float | None = None) -> None:
        """Block until the heartbeat thread exits (or *timeout* seconds elapse).

        The caller should call stop() first; join() guarantees that any
        in-flight heartbeat POST completes before resources (like the httpx
        client) are torn down.
        """
        if self._thread is not None:
            self._thread.join(timeout=timeout)

    def _loop(self) -> None:
        # First heartbeat fires after one full interval — Nextflow startup
        # is fast and we don't want to double up with pre_nextflow.
        while not self._stop.wait(self._interval):
            _post_event(
                self._client, self._run_name,
                {"type": "heartbeat", "utc_time": _now_iso()},
            )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m nf_client.run_wrapper",
        description="Instrumentation wrapper around `nextflow run`.",
    )
    parser.add_argument("--run-name", required=True, help="Nextflow run name (-name).")
    parser.add_argument(
        "--telemetry-url", required=True,
        help=(
            "API base URL of the telemetry server (the same value as "
            "ClientConfig.event_url, e.g. 'https://nf-telemetry.example.com/api'). "
            "Trailing slash is optional; we append one. The wrapper POSTs to "
            "<base>/runs/<run_name>/event."
        ),
    )
    parser.add_argument(
        "--heartbeat-seconds", type=float, default=_HEARTBEAT_SECONDS_DEFAULT,
        help=(
            f"Heartbeat interval in seconds (default {_HEARTBEAT_SECONDS_DEFAULT}). "
            "Set to 0 (or negative) to disable heartbeats."
        ),
    )
    parser.add_argument(
        "--nextflow-log", type=Path, default=Path.cwd() / ".nextflow.log",
        help="Path to .nextflow.log to upload on exit (default: cwd/.nextflow.log).",
    )
    parser.add_argument(
        "--hang-timeout-seconds", type=float,
        default=shutdown_watchdog.HANG_TIMEOUT_SECONDS_DEFAULT,
        help=(
            "Kill a nextflow that finished its work but hangs on its weblog queue, once "
            "its log has been idle this long (default "
            f"{shutdown_watchdog.HANG_TIMEOUT_SECONDS_DEFAULT}). 0 disables."
        ),
    )
    parser.add_argument(
        "nextflow_cmd", nargs="+",
        help="The nextflow command to run, e.g. `nextflow run repo -revision X ...`. "
             "Use `--` before the command if any of its args start with `-`.",
    )
    args = parser.parse_args(argv)

    # httpx.Client(base_url=...) can raise for malformed URLs. Telemetry
    # must NEVER prevent the run, so fall back to no-op mode (client=None
    # → _post_event silently returns) and still execute the subprocess.
    #
    # httpx resolves relative paths against base_url per RFC 3986: without a
    # trailing slash, the last segment of base_url is replaced. We force a
    # trailing slash so callers can pass `.../api` or `.../api/`
    # interchangeably and our `runs/{run_name}/event` path always appends.
    base_url = args.telemetry_url.rstrip("/") + "/"
    client: httpx.Client | None
    try:
        client = httpx.Client(base_url=base_url)
    except Exception as e:
        print(
            f"[run_wrapper] could not construct httpx.Client for "
            f"'{base_url}': {e}; continuing with telemetry disabled.",
            file=sys.stderr, flush=True,
        )
        client = None

    # Tee sys.stdout / sys.stderr into a capture buffer so every ``print``
    # from this wrapper (and any library it calls) lands in both the
    # operator-visible slurm-log stream AND a bounded buffer we upload as
    # the ``wrapper_output_log`` multipart attachment on ``wrapper_exited``.
    # (Note: distinct from the ``wrapper_log`` *event type* in models.py,
    # which carries per-line streaming via a different mechanism.) The
    # nextflow subprocess's output is captured separately via stdout=PIPE
    # + reader thread below.
    capture = _CaptureBuffer()
    orig_stdout, orig_stderr = sys.stdout, sys.stderr
    sys.stdout = _TeeWriter(orig_stdout, capture)
    sys.stderr = _TeeWriter(orig_stderr, capture)
    prev_term = signal.getsignal(signal.SIGTERM)

    try:
        host = _hostname()
        slurm_job_id = os.environ.get("SLURM_JOB_ID")

        # 1. wrapper_started — first thing, even before queue-wait calculation
        _post_event(client, args.run_name, {
            "type": "wrapper_started",
            "utc_time": _now_iso(),
            "hostname": host,
            "slurm_job_id": slurm_job_id,
        })

        # 2. pre_nextflow — we have a node, computing queue wait
        _post_event(client, args.run_name, {
            "type": "pre_nextflow",
            "utc_time": _now_iso(),
            "hostname": host,
            "wait_seconds": _wait_seconds_from_slurm(),
        })

        # 3. spawn nextflow. If Popen itself fails (command-not-found,
        # permission denied, ENOEXEC) we want a wrapper_exited event with a
        # conventional shell-style exit code so the failure is observable
        # via telemetry — otherwise an OSError here would crash silently
        # before any "I tried to run nextflow" signal reached the server.
        #
        # stdout=PIPE + stderr=STDOUT + bufsize=1 + text=True gives us
        # line-buffered, merged, decoded output that the capture reader
        # thread can stream to both the buffer AND the operator's stdout
        # in real time.
        start_ts = time.time()
        previous_log = shutdown_watchdog.log_id(args.nextflow_log)
        try:
            proc = subprocess.Popen(
                args.nextflow_cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=1,
                text=True,
            )
        except OSError as e:
            # POSIX shell convention: 127 = command not found, 126 = found
            # but not executable (permission, wrong format). The wrapper's
            # diagnostic print below lands in *capture* via the tee, so it
            # rides home on the wrapper_output_log attachment — exactly
            # the pre-Nextflow failure surface this PR (#88) exists to
            # make visible from the dashboard.
            exec_exit_code = 126 if e.errno in (errno.EACCES, errno.ENOEXEC) else 127
            print(
                f"[run_wrapper] could not start nextflow subprocess "
                f"({args.nextflow_cmd[0]!r}): {e}",
                file=sys.stderr, flush=True,
            )
            signal.signal(signal.SIGTERM, signal.SIG_IGN)  # restored in `finally`
            _post_exit_event(
                client, args.run_name,
                {
                    "type": "wrapper_exited",
                    "utc_time": _now_iso(),
                    "exit_code": exec_exit_code,
                    "duration_seconds": int(time.time() - start_ts),
                },
                files=_wrapper_log_files(capture),
            )
            return exec_exit_code

        capture_reader = _spawn_capture_reader(proc, capture, orig_stdout)

        heartbeat = _Heartbeat(client, args.run_name, args.heartbeat_seconds)
        heartbeat.start()

        # SLURM sends SIGTERM before the wall-time hard kill; forward it
        # to nextflow so it has a chance to write a final .nextflow.log
        # before SIGKILL hits. We capture the previous handlers so we can
        # restore them in `finally` — main() must not leave process-wide
        # signal state mutated for callers (which matters for tests that
        # invoke main() repeatedly in the same interpreter). The SIGTERM one
        # stays until wrapper_exited is sent: once nextflow is gone it does
        # nothing, so a late SIGTERM can't cut the retries short.
        def _forward_signal(signum, _frame):
            try:
                proc.send_signal(signum)
            except ProcessLookupError:
                pass

        signal.signal(signal.SIGTERM, _forward_signal)
        prev_int = signal.signal(signal.SIGINT, _forward_signal)

        # 4. wait for nextflow to finish (any exit code is fine), or end it
        # when it is hung at shutdown (#350).
        # subprocess.wait() returns a negative number when the child is
        # killed by a signal (-SIGTERM == -15). Returning that from main()
        # would propagate as Python's `sys.exit(-15)` → 241 (256+(-15)),
        # which is meaningless to operators. Normalize using POSIX shell
        # convention: signal-killed → 128 + signum.
        try:
            raw_exit = shutdown_watchdog.wait(
                proc,
                nextflow_cmd=args.nextflow_cmd,
                log_path=args.nextflow_log,
                previous_log=previous_log,
                run_name=args.run_name,
                hang_timeout=args.hang_timeout_seconds,
                output=capture.text,
            )
            exit_code = (128 - raw_exit) if raw_exit < 0 else raw_exit
        finally:
            # From here on Ctrl-C ends the wrapper again.
            signal.signal(signal.SIGINT, prev_int)
            # Drain the capture reader before tearing down anything — once
            # proc has exited the pipe will EOF promptly, so this is a
            # tight join. Without it the wrapper_output_log we upload
            # below could miss the final few lines that mattered most.
            capture_reader.join(timeout=_EVENT_POST_TIMEOUT)
            # Stop the heartbeat thread AND wait for any in-flight POST to
            # return before the outer `finally` closes the httpx client.
            # Without the join, a heartbeat could try to use a closed client.
            heartbeat.stop()
            heartbeat.join(timeout=_EVENT_POST_TIMEOUT + 1)
        duration = int(time.time() - start_ts)

        # 5. read .nextflow.log and upload as the wrapper_exited attachment
        log_bytes = _read_nextflow_log(args.nextflow_log)
        files = _wrapper_log_files(capture)
        if log_bytes is not None:
            files = files or {}
            files["nextflow_log"] = (".nextflow.log", log_bytes, "text/plain")

        _post_exit_event(
            client, args.run_name,
            {
                "type": "wrapper_exited",
                "utc_time": _now_iso(),
                "exit_code": exit_code,
                "duration_seconds": duration,
            },
            files=files,
        )

        return exit_code
    finally:
        # Restore Python's standard streams so callers (tests, future
        # in-process invokers) aren't left with a tee wrapper installed.
        sys.stdout = orig_stdout
        sys.stderr = orig_stderr
        if client is not None:
            client.close()
        signal.signal(signal.SIGTERM, prev_term)


def _wrapper_log_files(capture: _CaptureBuffer) -> dict | None:
    """Return the multipart files dict for the wrapper_output_log attachment.

    Field name on the wire is ``wrapper_output_log`` (distinct from the
    ``wrapper_log`` event *type* used for per-line streaming). Returns
    None when the buffer is empty (don't attach an empty file).
    """
    if capture.is_empty():
        return None
    return {"wrapper_output_log": ("wrapper_output.log", capture.encoded(), "text/plain")}


if __name__ == "__main__":
    sys.exit(main())

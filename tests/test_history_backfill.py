"""One-time load of the R2 event log into task_events and the runs payloads (#446).

Each test works on a scratch database at `-n planetscale head` and a local directory laid
out like the bucket (`telemetry/events/dt=…/….ndjson.gz`); nothing touches R2.
"""
from __future__ import annotations

import asyncio
import gzip
import json
import socket
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pytest
from obstore.store import LocalStore
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from nextflow_telemetry import history_backfill
from nextflow_telemetry.history_backfill import backfill, run_payload, task_event_row
from nextflow_telemetry.services import v2_api
from nextflow_telemetry.services.event_archive import EventArchive
from test_control_plane_migration import _scratch_db
from test_planetscale_migrations import _alembic

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT / "cf/test/fixtures/historical-parity.json").read_text())
EVENTS = FIXTURE["events"]
TASK_LINES = [e for e in EVENTS if e["source"] == "weblog" and e["event"].startswith("process_")]
FIRST_KEY = "telemetry/events/dt=2026-11-01/000000-00000001.ndjson.gz"
SECOND_KEY = "telemetry/events/dt=2026-11-02/000000-00000002.ndjson.gz"
RECEIVED = "2026-12-01T00:00:00.500+00:00"


def write_object(root: Path, key: str, events: list[dict[str, Any]]) -> None:
    path = root / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress("".join(json.dumps(e) + "\n" for e in events).encode()))


def write_fixture(root: Path) -> None:
    write_object(root, FIRST_KEY, EVENTS[: len(EVENTS) // 2])
    write_object(root, SECOND_KEY, EVENTS[len(EVENTS) // 2:])


def envelope(payload: dict[str, Any], **kw: Any) -> dict[str, Any]:
    return {"source": "weblog", "received_at": RECEIVED, "payload": payload, **kw}


def process_payload(**kw: Any) -> dict[str, Any]:
    trace = {"task_id": 7, "tag": "s1", "process": "P:X", "status": "COMPLETED", "hash": "ab/cdef01", "name": "X (s1)"}
    trace.update(kw.pop("trace", {}))
    return {"runName": "run-a", "runId": "id-a", "event": "process_completed", "utcTime": "2026-11-01T01:02:03.456Z",
            "trace": trace, **kw}


@pytest.fixture()
def url(db_url: str) -> str:
    url = _scratch_db(db_url, "nf_history_backfill")
    _alembic(url, "upgrade", "head")
    return url


def run_sql(url: str, statement: str, **params: Any) -> list[Any]:
    async def go() -> list[Any]:
        engine = create_async_engine(url)
        try:
            async with engine.begin() as con:
                result = await con.execute(text(statement), params)
                return list(result.all()) if result.returns_rows else []
        finally:
            await engine.dispose()
    return asyncio.run(go())


def seed_runs(url: str) -> None:
    for name in ("run-a", "run-b"):
        run_sql(url, "insert into runs (run_name, status, completed_at) values (:n, 'completed', now())", n=name)


def run_backfill(url: str, root: Path, *, after: str = "") -> history_backfill.BackfillResult:
    async def go() -> history_backfill.BackfillResult:
        engine = create_async_engine(url)
        try:
            return await backfill(engine, LocalStore(str(root)), after=after)
        finally:
            await engine.dispose()
    return asyncio.run(go())


def run_main(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], url: str, *args: str) -> tuple[int, str, str]:
    monkeypatch.setenv("SQLALCHEMY_URI", url)
    with pytest.raises(SystemExit) as exit_info:
        history_backfill.main(list(args))
    out = capsys.readouterr()
    return int(exit_info.value.code or 0), out.out, out.err


# --- derivation ---------------------------------------------------------------

def test_task_event_row_derivation() -> None:
    row = task_event_row(envelope(process_payload(trace={
        "attempt": 2.0, "exit": 137, "error_action": "RETRY", "realtime": "61000", "cpus": 4, "memory": 8 * 2**30,
        "time": 3600000, "%cpu": "99.5", "%mem": 12.25, "peak_rss": 1024, "read_bytes": 10, "write_bytes": 20,
        "rchar": 30, "wchar": 40, "tag": "s1:run-a"})))
    assert row == {
        "run_name": "run-a", "run_id": "id-a", "sample_id": "s1", "task_id": "7", "task_hash": "ab/cdef01",
        "event": "process_completed", "utc_time": datetime(2026, 11, 1, 1, 2, 3, 456000, tzinfo=timezone.utc),
        "process": "P:X", "name": "X (s1)", "status": "COMPLETED", "attempt": 2, "exit_code": "137",
        "error_action": "RETRY", "realtime_ms": 61000.0, "requested_cpus": 4.0, "requested_memory_bytes": 8.0 * 2**30,
        "requested_time_ms": 3600000.0, "pct_cpu": 99.5, "pct_mem": 12.25, "peak_rss": 1024.0, "read_bytes": 10.0,
        "write_bytes": 20.0, "rchar": 30.0, "wchar": 40.0,
        "raw": process_payload(trace={
            "attempt": 2.0, "exit": 137, "error_action": "RETRY", "realtime": "61000", "cpus": 4, "memory": 8 * 2**30,
            "time": 3600000, "%cpu": "99.5", "%mem": 12.25, "peak_rss": 1024, "read_bytes": 10, "write_bytes": 20,
            "rchar": 30, "wchar": 40, "tag": "s1:run-a"}),
    }


@pytest.mark.parametrize("attempt, expected", [("2", 2), (3.7, 3), (None, 1), ("x", 1), (0, 0), (True, 1)])
def test_attempt_is_a_float_truncated_or_one(attempt: Any, expected: int) -> None:
    trace = {} if attempt is None else {"attempt": attempt}
    row = task_event_row(envelope(process_payload(trace=trace)))
    assert row is not None and row["attempt"] == expected


def test_missing_trace_values_default_like_the_worker() -> None:
    payload = process_payload(trace={"process": None, "status": None, "tag": None, "cpus": "", "memory": "nan"})
    row = task_event_row(envelope(payload))
    assert row is not None
    assert (row["process"], row["status"], row["sample_id"], row["requested_cpus"], row["requested_memory_bytes"]) == ("", "", None, None, None)


def test_time_falls_back_to_received_at_and_reads_epoch_ms() -> None:
    row = task_event_row(envelope(process_payload(utcTime=None)))
    assert row is not None and row["utc_time"] == datetime.fromisoformat(RECEIVED)
    row = task_event_row(envelope(process_payload(utcTime=1_700_000_000_123)))
    assert row is not None and row["utc_time"] == datetime(2023, 11, 14, 22, 13, 20, 123000, tzinfo=timezone.utc)
    row = task_event_row(envelope(process_payload(utcTime=None, timestamp="2026-11-03T00:00:00")))
    assert row is not None and row["utc_time"] == datetime(2026, 11, 3, tzinfo=timezone.utc)


def test_nul_is_stripped_from_raw_and_text_columns() -> None:
    row = task_event_row(envelope(process_payload(trace={"name": "a\x00b"}, extra={"k\x00": ["v\x00"]})))
    assert row is not None
    assert row["name"] == "ab"
    assert row["raw"]["extra"] == {"k": ["v"]} and row["raw"]["trace"]["name"] == "ab"


def test_run_name_falls_back_to_snake_case() -> None:
    payload = process_payload(run_id="id-snake")
    payload.pop("runName"), payload.pop("runId")
    row = task_event_row(envelope({**payload, "run_name": "run-snake"}))
    assert row is not None and (row["run_name"], row["run_id"]) == ("run-snake", "id-snake")


@pytest.mark.parametrize("line, reason", [
    (envelope({"runName": "r", "event": "heartbeat"}, source="run_event"), "not_weblog"),
    (envelope({"runName": "r", "event": "started"}), "other_event"),
    (envelope({"runName": "r", "event": "process_completed"}), "no_trace"),
    (envelope(process_payload(trace={"task_id": None})), "no_task_id"),
    (envelope({**process_payload(), "runName": ""}), "no_run_name"),
    ({"source": "weblog", "payload": "nope"}, "malformed"),
])
def test_lines_that_make_no_row_are_counted(line: dict[str, Any], reason: str) -> None:
    skipped: Counter[str] = Counter()
    assert task_event_row(line, skipped) is None
    assert skipped == {reason: 1}


def test_run_payload_takes_started_and_completed_with_a_run_name() -> None:
    assert run_payload(envelope({"runName": "r", "event": "started", "a\x00": 1})) == ("started", "r", {"runName": "r", "event": "started", "a": 1})
    assert run_payload(envelope({"run_name": "r", "event": "completed"})) is not None
    assert run_payload(envelope({"event": "started"})) is None
    assert run_payload(envelope({"runName": "r", "event": "process_completed"})) is None
    assert run_payload(envelope({"runName": "r", "event": "started"}, source="run_event")) is None


# --- against Postgres ----------------------------------------------------------

def test_rows_match_event_archive(url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    write_fixture(tmp_path / "bucket")
    monkeypatch.setattr(v2_api, "run_workflows", lambda _url, _names: {})
    archive = EventArchive(source=str(tmp_path / "bucket/telemetry/events"), v2_api_url="http://v2.invalid", refresh_seconds=0)
    columns = ("run_name, run_id, sample_id, event, utc_time, task_id, task_hash, process, name, status, attempt, "
               "exit_code, error_action, realtime_ms, requested_cpus, requested_memory_bytes, requested_time_ms, "
               "pct_cpu, pct_mem, peak_rss, read_bytes, write_bytes, rchar, wchar")
    duck = archive.query(f"select {columns} from events where event like 'process_%' order by run_name, task_id, event")

    result = run_backfill(url, tmp_path / "bucket")
    assert result.task_lines == len(TASK_LINES) == len(duck)
    pg = [dict(r._mapping) for r in run_sql(url, f"select {columns} from task_events order by run_name, task_id, event")]
    assert pg == duck


def test_backfill_is_idempotent_and_fills_payloads(url: str, tmp_path: Path) -> None:
    seed_runs(url)
    run_sql(url, """update runs set started_payload = '{"pre": true}'::jsonb where run_name = 'run-b'""")
    write_fixture(tmp_path)

    first = run_backfill(url, tmp_path)
    assert first.objects == 2 and first.task_lines == len(TASK_LINES)
    assert run_sql(url, "select count(*) from task_events")[0][0] == len(TASK_LINES)
    started = run_sql(url, "select run_name, started_payload, completed_payload from runs order by run_name")
    assert started[0][1]["event"] == "started" and started[0][2]["event"] == "completed"
    assert started[1][1] == {"pre": True}  # a payload already there is never overwritten
    assert started[1][2]["event"] == "completed"

    second = run_backfill(url, tmp_path)
    assert second.task_lines == len(TASK_LINES)
    assert run_sql(url, "select count(*) from task_events")[0][0] == len(TASK_LINES)
    assert run_sql(url, "select run_name, started_payload, completed_payload from runs order by run_name") == started
    assert first.last_key == SECOND_KEY


def test_after_skips_earlier_keys(url: str, tmp_path: Path) -> None:
    write_fixture(tmp_path)
    result = run_backfill(url, tmp_path, after=FIRST_KEY)
    assert (result.objects, result.last_key) == (1, SECOND_KEY)
    in_second = [e for e in EVENTS[len(EVENTS) // 2:] if e in TASK_LINES]
    assert run_sql(url, "select count(*) from task_events")[0][0] == len(in_second)


def test_main_reports_size_and_duplicates(url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    write_fixture(tmp_path)
    write_object(tmp_path, "telemetry/events/dt=2026-11-03/000000-00000003.ndjson.gz", [TASK_LINES[0], {"nope": 1}])
    code, out, err = run_main(monkeypatch, capsys, url, str(tmp_path))
    assert code == 0, err
    report = json.loads(out)
    assert report["task_events_before"] == 0
    assert report["inserted"] == report["table"]["rows"] == len(TASK_LINES)
    assert report["not_inserted"] == 1  # the duplicated line
    assert report["result"]["skipped"]["not_weblog"] == 1  # the run_event line
    assert report["result"]["skipped"]["malformed"] == 1  # the envelope with no payload
    assert report["table"]["total_bytes"] > 0
    assert {m["month"] for m in report["table"]["months"]} == {"2026-10", "2026-11"}
    assert sum(m["rows"] for m in report["table"]["months"]) == len(TASK_LINES)


def test_main_rejects_dir_without_events_prefix(url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    code, _, err = run_main(monkeypatch, capsys, url, str(tmp_path))
    assert code == 2
    assert "has no telemetry/events/ directory" in err


def test_main_hides_database_url(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    (tmp_path / "telemetry/events").mkdir(parents=True)
    with socket.socket() as s:  # a port nothing listens on
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    uri = f"postgresql://operator:hunter2secret@localhost.invalid:{port}/nf_telemetry"
    code, out, err = run_main(monkeypatch, capsys, uri, str(tmp_path))
    assert code == 2
    for stream in (out, err):
        assert "hunter2secret" not in stream and "localhost.invalid" not in stream and "operator" not in stream
    assert "database operation failed" in err


@pytest.mark.parametrize("module", ["history_backfill", "v2_import"])
def test_batch_jobs_read_only_local_directories(module: str) -> None:
    source = (ROOT / f"src/nextflow_telemetry/{module}.py").read_text()
    assert "blob_store" not in source and "R2_" not in source

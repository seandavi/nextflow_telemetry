"""One-time load of the R2 event log (telemetry/events/) into task_events and the runs
payloads (ADR-0014 §5, #446). Idempotent: rerunning inserts nothing new. Deleted at M10
with the R2 prefix.

    python -m nextflow_telemetry.history_backfill EVENTS_DIR [--after KEY]

EVENTS_DIR is a local directory laid out like the bucket:
EVENTS_DIR/telemetry/events/dt=YYYY-MM-DD/<hhmmss>-<seq>.ndjson.gz. This module never
talks to R2; ops.yml fetches the prefix in its own step.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import sys
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from obstore.exceptions import BaseError as ObstoreError
from obstore.store import LocalStore, ObjectStore
from sqlalchemy import text
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from .config import _normalize_sqlalchemy_uri
from .log import logger
from .services import event_ingest
from .services.transitions import _int, _str

TASK_EVENTS = ("process_submitted", "process_started", "process_completed")
FLUSH_ROWS = 5_000
READ_CONCURRENCY = 64  # objects read at once (asyncio.gather per group)

# Own MetaData: the 7f3c2a10 columns, as the #442 spec says Python defines its own Table.
_metadata = sa.MetaData()
task_events_tbl = sa.Table(
    "task_events", _metadata,
    sa.Column("run_name", sa.String, primary_key=True),
    sa.Column("run_id", sa.String),
    sa.Column("sample_id", sa.String),
    sa.Column("task_id", sa.String, primary_key=True),
    sa.Column("task_hash", sa.String),
    sa.Column("event", sa.String, primary_key=True),
    sa.Column("utc_time", sa.DateTime(timezone=True), nullable=False),
    sa.Column("process", sa.String, nullable=False),
    sa.Column("name", sa.String),
    sa.Column("status", sa.String, nullable=False),
    sa.Column("attempt", sa.Integer, nullable=False),
    sa.Column("exit_code", sa.String),
    sa.Column("error_action", sa.String),
    *[sa.Column(c, sa.Float) for c in (
        "realtime_ms", "requested_cpus", "requested_memory_bytes", "requested_time_ms", "pct_cpu", "pct_mem",
        "peak_rss", "read_bytes", "write_bytes", "rchar", "wchar")],
    sa.Column("raw", postgresql.JSONB),
)

# trace key -> task_events column, for the metric columns
_METRICS = (
    ("realtime", "realtime_ms"), ("cpus", "requested_cpus"), ("memory", "requested_memory_bytes"),
    ("time", "requested_time_ms"), ("%cpu", "pct_cpu"), ("%mem", "pct_mem"), ("peak_rss", "peak_rss"),
    ("read_bytes", "read_bytes"), ("write_bytes", "write_bytes"), ("rchar", "rchar"), ("wchar", "wchar"),
)


@dataclass
class BackfillResult:
    objects: int = 0
    lines: int = 0
    task_lines: int = 0       # lines that produced a task_events row (before ON CONFLICT)
    payload_lines: int = 0    # weblog started/completed lines
    skipped: Counter[str] = field(default_factory=Counter)  # malformed, not_weblog, other_event, no_trace, no_task_id, no_run_name
    last_key: str = ""


def _float(v: Any) -> float | None:
    """Python `pgFloat`: finite numbers (not bools) and non-blank numeric strings."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v) if math.isfinite(v) else None
    if isinstance(v, str) and v.strip():
        try:
            n = float(v)
        except ValueError:
            return None
        return n if math.isfinite(n) else None
    return None


def _time(v: Any) -> datetime | None:
    """Python `pgTime`: an ISO string (naive means UTC) or an epoch in milliseconds."""
    try:
        if isinstance(v, str):
            t = datetime.fromisoformat(v)
            return t if t.tzinfo else t.replace(tzinfo=timezone.utc)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return datetime.fromtimestamp(v / 1000, timezone.utc)
    except (ValueError, OverflowError, OSError):
        return None
    return None


def _strip_nul(v: Any) -> Any:
    """Remove NUL from every string, keys included: jsonb rejects it."""
    if isinstance(v, str):
        return v.replace("\x00", "")
    if isinstance(v, list):
        return [_strip_nul(x) for x in v]
    if isinstance(v, dict):
        return {_strip_nul(k): _strip_nul(x) for k, x in v.items()}
    return v


def _first(p: dict[str, Any], *keys: str) -> Any:
    for k in keys:
        if p.get(k) is not None:
            return p[k]
    return None


def task_event_row(envelope: dict[str, Any], skipped: Counter[str] | None = None) -> dict[str, Any] | None:
    """The task_events row for one R2 envelope, derived as the Worker's insertTaskEvent does
    (#443). None, with the reason counted in `skipped`, when the line makes no row."""
    def skip(reason: str) -> dict[str, Any] | None:
        if skipped is not None:
            skipped[reason] += 1
        return None

    p = envelope.get("payload")
    if not isinstance(p, dict):
        return skip("malformed")
    if envelope.get("source") != "weblog":
        return skip("not_weblog")
    event = _str(p.get("event"))
    if event not in TASK_EVENTS:
        return skip("other_event")
    trace = p.get("trace")
    if not isinstance(trace, dict):
        return skip("no_trace")
    run_name = _str(_first(p, "runName", "run_name"))
    if not run_name:
        return skip("no_run_name")
    task_id = _str(trace.get("task_id"))
    if task_id is None:
        return skip("no_task_id")
    utc_time = _time(_first(p, "utcTime", "timestamp"))
    if utc_time is None:
        try:
            utc_time = datetime.fromisoformat(envelope["received_at"])
        except (KeyError, TypeError, ValueError):
            return skip("malformed")
    attempt = _int(_float(trace.get("attempt")))
    row: dict[str, Any] = {
        "run_name": run_name,
        "run_id": _str(_first(p, "runId", "run_id")),
        "sample_id": (_str(trace.get("tag")) or "").split(":")[0] or None,
        "task_id": task_id,
        "task_hash": _str(trace.get("hash")),
        "event": event,
        "utc_time": utc_time,
        "process": _str(trace.get("process")) or "",
        "name": _str(trace.get("name")),
        "status": _str(trace.get("status")) or "",
        "attempt": 1 if attempt is None else attempt,
        "exit_code": _str(trace.get("exit")),
        "error_action": _str(trace.get("error_action")),
        "raw": _strip_nul(p),
    }
    for key, column in _METRICS:
        row[column] = _float(trace.get(key))
    return row


def run_payload(envelope: dict[str, Any]) -> tuple[str, str, dict[str, Any]] | None:
    """("started" | "completed", run_name, payload) for a weblog started/completed line with a run name."""
    p = envelope.get("payload")
    if not isinstance(p, dict) or envelope.get("source") != "weblog":
        return None
    event = p.get("event")
    run_name = _str(_first(p, "runName", "run_name"))
    if event not in ("started", "completed") or not run_name:
        return None
    return event, run_name, _strip_nul(p)


_SET_PAYLOAD = {
    kind: text(f"update runs set {kind}_payload = coalesce({kind}_payload, cast(:payload as jsonb))"
               " where run_name = :run_name")
    for kind in ("started", "completed")
}


async def _flush(engine: AsyncEngine, rows: list[dict[str, Any]], payloads: dict[str, list[tuple[str, dict[str, Any]]]]) -> None:
    async with engine.begin() as con:
        if rows:
            await con.execute(
                postgresql.insert(task_events_tbl).on_conflict_do_nothing(index_elements=["run_name", "task_id", "event"]),
                rows)
        for kind, items in payloads.items():
            if items:  # the first payload wins, so a rerun or a live Worker payload is never overwritten
                await con.execute(_SET_PAYLOAD[kind], [{"run_name": n, "payload": json.dumps(p)} for n, p in items])


async def backfill(engine: AsyncEngine, store: ObjectStore, *, after: str = "") -> BackfillResult:
    result = BackfillResult()
    rows: list[dict[str, Any]] = []
    payloads: dict[str, list[tuple[str, dict[str, Any]]]] = {"started": [], "completed": []}

    async def flush() -> None:
        await _flush(engine, rows, payloads)
        rows.clear()
        for items in payloads.values():
            items.clear()
        logger.info("history_backfill.flushed", extra={
            "last_key": result.last_key, "objects": result.objects, "task_lines": result.task_lines})

    keys = await event_ingest.keys_after(store, after)
    for i in range(0, len(keys), READ_CONCURRENCY):
        group = keys[i:i + READ_CONCURRENCY]
        for key, lines in zip(group, await asyncio.gather(*(event_ingest.read_lines(store, k) for k in group))):
            for line in lines:
                result.lines += 1
                try:
                    envelope = json.loads(line)
                except json.JSONDecodeError:
                    envelope = None
                if not isinstance(envelope, dict):
                    result.skipped["malformed"] += 1
                elif (payload := run_payload(envelope)) is not None:
                    result.payload_lines += 1
                    payloads[payload[0]].append((payload[1], payload[2]))
                elif (row := task_event_row(envelope, result.skipped)) is not None:
                    result.task_lines += 1
                    rows.append(row)
            result.objects += 1
            result.last_key = key
            if len(rows) >= FLUSH_ROWS:
                await flush()
    if rows or any(payloads.values()):
        await flush()
    async with engine.begin() as con:
        await con.execute(text("analyze task_events"))
    return result


async def table_report(engine: AsyncEngine) -> dict[str, Any]:
    async with engine.connect() as con:
        report = dict((await con.execute(text("""
            select count(*) as rows, min(utc_time) as first_utc, max(utc_time) as last_utc,
                   pg_total_relation_size('task_events') as total_bytes,
                   pg_relation_size('task_events') as heap_bytes,
                   pg_table_size('task_events') - pg_relation_size('task_events') as toast_bytes,
                   pg_indexes_size('task_events') as index_bytes
              from task_events"""))).one()._mapping)
        report["months"] = [dict(r._mapping) for r in await con.execute(text("""
            select to_char(date_trunc('month', utc_time, 'UTC'), 'YYYY-MM') as month, count(*) as rows
              from task_events group by 1 order by 1"""))]
        report.update((await con.execute(text("""
            select count(started_payload) as started_payloads, count(completed_payload) as completed_payloads
              from runs"""))).one()._mapping)
    return report


async def _run(events_dir: Path, uri: str, after: str) -> dict[str, Any]:
    store = LocalStore(str(events_dir))
    engine = create_async_engine(uri)
    try:
        async with engine.connect() as con:
            before = (await con.execute(text("select count(*) from task_events"))).scalar_one()
        result = await backfill(engine, store, after=after)
        table = await table_report(engine)
    finally:
        await engine.dispose()
    inserted = table["rows"] - before
    return {
        "result": {**vars(result), "skipped": dict(result.skipped)},  # asdict() would rebuild the Counter wrongly
        "task_events_before": before,
        "task_events_after": table["rows"],
        "inserted": inserted,
        "not_inserted": result.task_lines - inserted,  # duplicates plus rows already present (Departure 6)
        "table": table,
    }


def main(argv: list[str] | None = None) -> None:
    """CLI: python -m nextflow_telemetry.history_backfill EVENTS_DIR [--after KEY]."""
    parser = argparse.ArgumentParser(prog="history_backfill", description=__doc__)
    parser.add_argument("events_dir", type=Path)
    parser.add_argument("--after", default="", help="resume after this telemetry/events/ object key")
    args = parser.parse_args(argv)

    uri = os.environ.get("SQLALCHEMY_URI", "")
    if not uri.startswith(("postgresql://", "postgresql+asyncpg://")):
        print("history backfill: set SQLALCHEMY_URI to the target PostgreSQL URI", file=sys.stderr)
        raise SystemExit(2)
    if not (args.events_dir / "telemetry/events").is_dir():
        print(f"history backfill: {args.events_dir} has no telemetry/events/ directory", file=sys.stderr)
        raise SystemExit(2)
    try:
        report = asyncio.run(_run(args.events_dir, _normalize_sqlalchemy_uri(uri), args.after))
    except (ValueError, ObstoreError) as e:
        print(f"history backfill: {e}", file=sys.stderr)
        raise SystemExit(2)
    except (SQLAlchemyError, OSError):
        # Never the exception text: asyncpg's connect errors name the host, and this repo is public.
        print("history backfill: database operation failed; check connectivity and migrations", file=sys.stderr)
        raise SystemExit(2)
    print(json.dumps(report, indent=2, default=str))
    raise SystemExit(0)


if __name__ == "__main__":
    main()

"""PlanetScale baseline 7f3c2a10 (ADR-0014, #442): the `planetscale` Alembic chain.

Each test uses its own scratch database on the session testcontainers Postgres and
runs Alembic in a subprocess against it (`-n planetscale` for the PlanetScale chain).
"""
from __future__ import annotations

import os
import subprocess
import sys
from datetime import datetime, timezone

import pytest
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection

from test_control_plane_migration import (
    REPO_ROOT,
    _all,
    _scratch_db,
    _table_names,
    _with_connection,
)

KEPT_TABLES = (
    "studies", "study_aliases", "samples", "readset_runs", "collections",
    "collection_samples", "workflows", "runs", "jobs", "dead_letter", "daemons",
    "curation_decisions", "deadline_sweep", "submissions", "cluster_breakers",
)
BASELINE_TABLES = {*KEPT_TABLES, "task_events", "alembic_version"}
NOW = datetime(2026, 11, 30, tzinfo=timezone.utc)


def _alembic(url: str, *args: str, planetscale: bool = True, check: bool = True):
    argv = ["-n", "planetscale", *args] if planetscale else list(args)
    return subprocess.run(
        [sys.executable, "-m", "alembic", *argv],
        cwd=REPO_ROOT, env={**os.environ, "SQLALCHEMY_URI": url},
        check=check, capture_output=True, text=True,
    )


@pytest.fixture(scope="module")
def baseline_url(db_asyncpg_url: str) -> str:
    url = _scratch_db(db_asyncpg_url, "nf_ps_baseline")
    _alembic(url, "upgrade", "head")
    return url


def test_baseline_tables(baseline_url: str) -> None:
    async def check(con: AsyncConnection) -> None:
        assert await _table_names(con) == BASELINE_TABLES
        assert await _all(con, "select version_num from alembic_version") == [("a7b4d0e6",)]

    _with_connection(baseline_url, check)


def _describe(sc, table: str) -> dict:
    """Inspector output for one table, in a comparable form."""
    insp = inspect(sc)
    return {
        "columns": {
            c["name"]: (str(c["type"]), c["nullable"], c["default"])
            for c in insp.get_columns(table)
        },
        "pk": insp.get_pk_constraint(table),
        "unique": sorted(
            (u["name"], tuple(u["column_names"])) for u in insp.get_unique_constraints(table)
        ),
        "check": sorted((c["name"], c["sqltext"]) for c in insp.get_check_constraints(table)),
        "indexes": sorted(
            (
                i["name"], tuple(i["column_names"]), tuple(i.get("expressions") or ()),
                bool(i["unique"]), str(i.get("dialect_options", {}).get("postgresql_where")),
            )
            for i in insp.get_indexes(table)
        ),
        "fks": sorted(
            (f["name"], f["referred_table"], tuple(f["referred_columns"]),
             tuple(f["constrained_columns"]), (f.get("options") or {}).get("ondelete"))
            for f in insp.get_foreign_keys(table)
        ),
    }


# The functions' source too: a trigger's definition only names its function.
_TRIGGERS = """
    select c.relname, t.tgname, pg_get_triggerdef(t.oid), p.prosrc
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_proc p on p.oid = t.tgfoid
     where not t.tgisinternal and c.relnamespace = 'public'::regnamespace
     order by c.relname, t.tgname"""


def test_kept_tables_match_pg_main_chain(db_asyncpg_url: str, baseline_url: str) -> None:
    main_url = _scratch_db(db_asyncpg_url, "nf_ps_pg_main")
    _alembic(main_url, "upgrade", "head", planetscale=False)

    described: dict[str, dict[str, dict]] = {}
    triggers: dict[str, list[tuple]] = {}

    def collect(label: str):
        async def _collect(con: AsyncConnection) -> None:
            described[label] = {
                t: await con.run_sync(lambda sc, t=t: _describe(sc, t)) for t in KEPT_TABLES
            }
            triggers[label] = [r for r in await _all(con, _TRIGGERS) if r[0] in KEPT_TABLES]
        return _collect

    _with_connection(main_url, collect("main"))
    _with_connection(baseline_url, collect("planetscale"))

    main, ps = described["main"], described["planetscale"]
    # Allowed differences: two runs payload columns, and no catalog FK.
    for col in ("started_payload", "completed_payload"):
        assert ps["runs"]["columns"].pop(col)[:2] == ("JSONB", True)
    assert main["submissions"]["fks"] == [
        ("fk_submissions_source_snapshot", "metadata_source_snapshots",
         ("source_id", "asset_id", "version"),
         ("source_snapshot_source_id", "source_snapshot_asset_id", "source_snapshot_version"),
         None),
    ]
    main["submissions"]["fks"] = []
    # fa0b1c2d renames the v1 tables but not their constraints, so on pg_main the new
    # tables' auto-named FKs come out as `<table>_<col>_fkey1`. A fresh database gets
    # `_fkey`. That suffix is the only name difference allowed.
    for t in KEPT_TABLES:
        main[t]["fks"] = sorted(
            (n.removesuffix("1") if n.endswith("_fkey1") else n, *rest)
            for n, *rest in main[t]["fks"]
        )
    for t in KEPT_TABLES:
        assert ps[t] == main[t], t
    assert [r[1] for r in triggers["planetscale"]] == ["trg_workflows_bundle_immutable"]
    assert triggers["planetscale"] == triggers["main"]


def test_task_events_storage(baseline_url: str) -> None:
    async def check(con: AsyncConnection) -> None:
        assert await _all(con, """
            select 1 from pg_attribute
             where attrelid = 'task_events'::regclass and attname = 'raw' and not attisdropped""") == []
        reloptions = (await _all(con, "select reloptions from pg_class where oid = 'task_events'::regclass"))[0][0]
        assert "toast_tuple_target=256" in reloptions
        assert await _all(con, """
            select 1 from pg_indexes
             where tablename = 'task_events' and indexname = 'ix_task_events_process_utc_time'""")
        pk = await con.run_sync(lambda sc: inspect(sc).get_pk_constraint("task_events"))
        assert pk["constrained_columns"] == ["run_name", "task_id", "event"]

    _with_connection(baseline_url, check)


def test_task_events_utc_time_index(db_asyncpg_url: str) -> None:
    url = _scratch_db(db_asyncpg_url, "nf_ps_utc_time_index")
    query = """select 1 from pg_indexes
                where tablename = 'task_events' and indexname = 'ix_task_events_utc_time'"""
    _alembic(url, "upgrade", "head")

    async def present(con: AsyncConnection) -> None:
        assert await _all(con, query)

    async def absent(con: AsyncConnection) -> None:
        assert not await _all(con, query)

    _with_connection(url, present)
    _alembic(url, "downgrade", "7f3c2a10")
    _with_connection(url, absent)


def _task_event(event: str) -> dict:
    return {"run_name": "r1", "task_id": "1", "event": event, "utc_time": NOW,
            "process": "P", "status": "COMPLETED"}


_INSERT_TASK_EVENT = text("""
    insert into task_events (run_name, task_id, event, utc_time, process, status)
    values (:run_name, :task_id, :event, :utc_time, :process, :status)
    on conflict (run_name, task_id, event) do nothing""")


def test_task_events_idempotent_insert(baseline_url: str) -> None:
    async def check(con: AsyncConnection) -> None:
        for _ in range(2):
            await con.execute(_INSERT_TASK_EVENT, _task_event("process_completed"))
        assert await _all(con, "select count(*) from task_events") == [(1,)]
        with pytest.raises(IntegrityError, match="ck_task_events_event"):
            await con.execute(_INSERT_TASK_EVENT, _task_event("started"))

    _with_connection(baseline_url, check)


def test_submission_snapshot_check_without_fk(baseline_url: str) -> None:
    insert = text("""
        insert into submissions (submission_id, method, submitted_by, status, created_at,
            source_snapshot_source_id, source_snapshot_asset_id, source_snapshot_version)
        values (:id, 'accession', 'me', 'ok', :now, :s, :a, :v)""")

    async def check(con: AsyncConnection) -> None:
        # A full triple that matches no catalog row: accepted (there is no catalog here).
        await con.execute(insert, {"id": "s1", "now": NOW, "s": "src", "a": "asset", "v": "v1"})
        with pytest.raises(IntegrityError, match="ck_submissions_source_snapshot"):
            await con.execute(insert, {"id": "s2", "now": NOW, "s": "src", "a": None, "v": None})

    _with_connection(baseline_url, check)


def test_round_trip(db_asyncpg_url: str) -> None:
    url = _scratch_db(db_asyncpg_url, "nf_ps_round_trip")
    _alembic(url, "upgrade", "head")
    _alembic(url, "downgrade", "base")

    async def after_downgrade(con: AsyncConnection) -> None:
        assert await _table_names(con) == {"alembic_version"}

    _with_connection(url, after_downgrade)
    _alembic(url, "upgrade", "head")

    async def after_upgrade(con: AsyncConnection) -> None:
        assert await _table_names(con) == BASELINE_TABLES

    _with_connection(url, after_upgrade)


def test_chains_refuse_each_other(db_asyncpg_url: str) -> None:
    ps_url = _scratch_db(db_asyncpg_url, "nf_ps_refuse_ps")
    main_url = _scratch_db(db_asyncpg_url, "nf_ps_refuse_main")
    _alembic(ps_url, "upgrade", "head")
    _alembic(main_url, "upgrade", "head", planetscale=False)

    tables: dict[str, set[str]] = {}

    def snapshot(label: str):
        async def _snap(con: AsyncConnection) -> None:
            tables[label] = await _table_names(con)
        return _snap

    _with_connection(ps_url, snapshot("ps_before"))
    _with_connection(main_url, snapshot("main_before"))

    assert _alembic(ps_url, "upgrade", "head", planetscale=False, check=False).returncode != 0
    assert _alembic(main_url, "upgrade", "head", check=False).returncode != 0

    _with_connection(ps_url, snapshot("ps_after"))
    _with_connection(main_url, snapshot("main_after"))
    assert tables["ps_after"] == tables["ps_before"]
    assert tables["main_after"] == tables["main_before"]

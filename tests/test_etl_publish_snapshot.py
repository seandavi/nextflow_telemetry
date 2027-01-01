"""A release reads every lake input at the one snapshot it records (#328), whatever is
written to the lake while it builds. The metadata store here has the real views
(``meta.store.views_sql``) over base tables."""
from __future__ import annotations

import json
from datetime import UTC, datetime

import pytest
from cmgd_release_fixture import MPA, RELEASE_DAY, build_lake, sample_keys
from test_meta import _base_schema

from nextflow_telemetry.etl import bucketed, cli, publish
from nextflow_telemetry.etl.v2 import CompletedJob, Registration
from nextflow_telemetry.meta import store

M = store.S
READ_AT = datetime(2026, 10, 8, 12, tzinfo=UTC)
KEYS = sample_keys(MPA[0], "ZellerG_2014")
JOBS = [CompletedJob(k, "2026-10-01T00:00:00Z", None, k, ("ZellerG_2014",)) for k in KEYS]
REG = Registration(7, *MPA, {}, "rev", "https://example.org/repo")


@pytest.fixture
def con(tmp_path):
    con = build_lake(tmp_path / "lake")
    _base_schema(con)  # memory.m, copied into the lake
    con.execute(f"CREATE SCHEMA {M}")
    for (table,) in con.execute("SELECT table_name FROM duckdb_tables() WHERE database_name = 'memory' "
                                "AND schema_name = 'm'").fetchall():
        if table not in ("source_releases", "sample_xref"):
            con.execute(f"CREATE TABLE {M}.{table} AS FROM memory.m.{table}")
    con.execute(f"UPDATE {M}.cmd_sample_values SET study_name = 'ZellerG_2014'")
    con.execute(f"""CREATE TABLE {M}.source_releases AS SELECT source, release, NULL::VARCHAR AS package_version,
        NULL::VARCHAR AS doi, 'l' AS license, 'u' AS url, 'x' AS sha256, now() AS loaded_at, pinned
        FROM (VALUES ('olm', 'R1', true), ('cmd', 'abc', true), ('cmd', 'def', false)) t(source, release, pinned)""")
    con.execute(f"""CREATE TABLE {M}.sample_xref AS SELECT '{KEYS[0]}' AS readset_id,
        unnest(['SRR1', 'SRR2']) AS run_accession, 'SAMEA1' AS biosample, 'PRJEB1' AS bioproject""")
    for name, sql in store.views_sql().items():
        con.execute(f"CREATE VIEW {M}.{name} AS {sql}")
    yield con
    con.close()


def _move_on(con) -> None:
    """A metadata load, pin move, xref rebuild, seed change and view change."""
    con.execute(f"INSERT INTO {M}.cmd_sample_values SELECT * REPLACE ('def' AS release, 'Kenya' AS value) "
                f"FROM {M}.cmd_sample_values WHERE field = 'country'")
    con.execute(f"UPDATE {M}.source_releases SET pinned = (release = 'def') WHERE source = 'cmd'")
    con.execute(f"UPDATE {M}.sample_xref SET readset_id = '{KEYS[1]}', biosample = 'SAMEA2', bioproject = 'PRJEB2'")
    con.execute(f"UPDATE {M}.olm_sample_values SET value_raw = 'female' WHERE source_field = 'sex'")
    con.execute(f"DELETE FROM {M}.field_map WHERE field = 'country'")
    con.execute(f"DROP VIEW {M}.compare_cmd_olm")
    con.execute(f"DELETE FROM lake.cmgd.qc_metrics WHERE sample_key = '{KEYS[1]}'")


def _publish(con, root, **kw):
    m = publish.publish(con, *MPA, root, jobs=JOBS, registration=REG, today=RELEASE_DAY,
                        jobs_read_at=READ_AT, **kw)
    return m, root / m["dataset"] / m["release"], {t["name"]: t["sha256"] for t in m["tables"]}


def _bucketed(con, root, **kw):
    m = bucketed.release(con, *MPA, root, jobs=JOBS, registration=REG, today=RELEASE_DAY,
                         jobs_read_at=READ_AT, **kw)
    return m, root / m["dataset"] / m["release"], {
        t["name"]: [f["sha256"] for f in t["files"]] for t in m["tables"]}


@pytest.mark.parametrize(("build", "module", "first_read"), [
    (_publish, publish, "_snapshot"), (_bucketed, bucketed, "_hub")])
def test_lake_changes_during_a_build_do_not_reach_the_release(con, tmp_path, monkeypatch, build, module, first_read):
    before, before_dir, want = build(con, tmp_path / "before")
    assert set(publish.META_TABLES) <= set(want) and all(
        t["row_count"] for t in before["tables"] if t["name"] in publish.META_TABLES)
    sid = con.sql("SELECT max(snapshot_id) FROM lake.snapshots()").fetchall()[0][0]

    real, moved = getattr(module, first_read), []

    def move_then_read(*args):  # the snapshot is chosen; nothing has been read yet
        if not moved:
            _move_on(con)
            moved.append(True)
        return real(*args)

    monkeypatch.setattr(module, first_read, move_then_read)
    _, during_dir, got = build(con, tmp_path / "during")
    assert moved and got == want
    prov = json.loads((during_dir / "provenance.json").read_text())
    assert prov == json.loads((before_dir / "provenance.json").read_text())
    cmgd = prov["cmgd"]
    assert cmgd["lake_snapshot"] == sid
    assert {(s["source"], s["release"]) for s in cmgd["metadata_sources"]} == {("olm", "R1"), ("cmd", "abc")}

    # the changes were real: a build that starts now differs, and an explicit snapshot does not
    _, _, after = build(con, tmp_path / "after")
    assert "metadata_comparison" not in after
    assert all(after[t] != want[t] for t in ("samples", "sample_metadata_cmd", "sample_metadata_olm",
                                             "sample_metadata_harmonized", "metadata_sources"))
    assert build(con, tmp_path / "pinned", snapshot=sid)[2] == want


@pytest.mark.parametrize("build", [_publish, _bucketed])
@pytest.mark.parametrize(("age", "age_years", "want"), [
    ("30", "30", "30.0"), (None, "23", "23.0"), (None, "Not applicable", None)])
def test_a_release_has_one_normalized_cmd_age(con, tmp_path, build, age, age_years, want):  # #288
    con.execute(f"DELETE FROM {M}.cmd_sample_values WHERE field = 'age'")
    for field, value in (("age", age), ("age_years", age_years)):
        if value:
            con.execute(f"INSERT INTO {M}.cmd_sample_values VALUES ('cmd', 'abc', 'ZellerG_2014', 's1', "
                        "'SRR1;SRR2', 'c', ?, ?, NULL, NULL)", [field, value])
    _, rdir, _ = build(con, tmp_path / "store")

    def rows(table, where):
        return con.sql(f"SELECT value FROM read_parquet('{rdir}/tables/{table}/data/**/*.parquet') "
                       f"WHERE {where}").fetchall()

    assert rows("sample_metadata_cmd", "field IN ('age', 'age_years')") == [(want,)]
    assert rows("sample_metadata_harmonized", "field = 'age_years'") == ([(want,)] if want else [])


def test_metadata_views_read_their_tables_at_the_snapshot(con):
    """``AT`` on a view must reach every table under it, through nested views too."""
    sid = con.sql("SELECT max(snapshot_id) FROM lake.snapshots()").fetchall()[0][0]
    views = list(store.views_sql())
    want = {v: con.sql(f"FROM {M}.{v} ORDER BY ALL").fetchall() for v in views}
    assert all(want.values())
    for (table,) in con.execute("SELECT table_name FROM duckdb_tables() WHERE database_name = 'lake' "
                                "AND schema_name = 'cmgd_meta'").fetchall():
        con.execute(f"DELETE FROM {M}.{table}")
    assert {v: con.sql(f"FROM {publish._meta_at(v, sid)} ORDER BY ALL").fetchall() for v in views} == want


def test_a_release_before_the_metadata_store_has_no_metadata(tmp_path):
    con = build_lake(tmp_path / "lake")
    sid = con.sql("SELECT max(snapshot_id) FROM lake.snapshots()").fetchall()[0][0]
    con.execute(f"CREATE SCHEMA {M}")
    con.execute(f"CREATE TABLE {M}.sample_xref (readset_id VARCHAR, biosample VARCHAR, bioproject VARCHAR)")
    assert publish._has_meta(con, "sample_xref", sid + 2) and not publish._has_meta(con, "sample_xref", sid)
    assert not set(_publish(con, tmp_path / "store", snapshot=sid)[2]) & set(publish.META_TABLES)
    con.close()


@pytest.mark.parametrize("build", [_publish, _bucketed])
def test_v2_jobs_are_recorded_apart_from_the_lake_snapshot(con, tmp_path, build):
    prov = json.loads((build(con, tmp_path / "store")[1] / "provenance.json").read_text())
    assert prov["cmgd"]["v2_jobs"] == {"registration_id": 7, "n_jobs": len(JOBS),
                                       "read_at": "2026-10-08T12:00:00+00:00"}
    versions = {s["ref"]: s["version"] for s in prov.get("source_asset_versions", [])}
    assert not versions.get("nf_telemetry.v2.jobs", "").startswith("snapshot:")


@pytest.mark.parametrize(("command", "registered"), [
    ("publish", True), ("publish", False), ("bucketed", True)])  # bucketed needs a study, so jobs
def test_cli_records_a_jobs_read_time_only_when_it_read_jobs(tmp_path, monkeypatch, command, registered):
    import cdsci.lake

    con = build_lake(tmp_path / "lake")
    monkeypatch.setattr(cdsci.lake, "lake_connect", lambda read_only: con)
    monkeypatch.setattr(cli.v2, "registrations", lambda client: [REG] if registered else [])
    monkeypatch.setattr(cli.v2, "completed_jobs", lambda client, reg: JOBS)
    cli.main([command, "--registration", "/".join(MPA), "--out", str(tmp_path / "store")])
    [path] = (tmp_path / "store").glob("*/*/provenance.json")
    read = json.loads(path.read_text())["cmgd"]["v2_jobs"]
    assert (read["registration_id"], read["n_jobs"]) == ((7, len(JOBS)) if registered else (None, 0))
    assert (read["read_at"] is not None) == registered

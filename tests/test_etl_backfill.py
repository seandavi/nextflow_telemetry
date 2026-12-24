"""``nf-etl backfill``: a new table for samples that are already in the lake (#538), here
BAQLaVa's for cmgd_humann4a2/2.4.2, from the published files to both release layouts."""
from __future__ import annotations

import json

import cdsci.lake as cdsci_lake
import duckdb
import pytest
from cdsci.lake import Settings, ops
from cmgd_release_fixture import RELEASE_DAY
from test_etl_deliver import BAQLAVA
from test_etl_ingest import con, job, publish, storage  # noqa: F401 -- con and storage are fixtures
from test_etl_parsers import manifest_230

from nextflow_telemetry.etl import bucketed, cli, engine, lake, source, specs, v2
from nextflow_telemetry.etl import publish as release

REG = v2.Registration(14, "cmgd_humann4a2", "2.4.2", {"skip_humann": False, "skip_baqlava": False})
LABEL = (REG.workflow_id, REG.version)
KEYS = ["RS.a", "RS.b", "RS.c", "RS.empty"]
JOBS = [job(k, None) for k in KEYS]
VGBS = [("VGB_1", "Canhaevirus hiberniae", 62.5775156082), ("VGB_100062", "VGB_100062", 26.4528426797),
        ("VGB_1593", "VGB_1593", 43.5)]


def profile_path(r2, key):
    return r2 / REG.workflow_id / REG.version / key / "baqlava" / f"{key}_BAQLaVa_profile.txt"


def publish_sample(r2, key):
    publish(r2, REG, key, manifest_230("humann4.0.0a2", "mpa4.1.1_vOct22"),
            {"bundle": "humann4.0.0a1", "gf": "out_2_genefamilies.tsv", "pa": "out_4_pathabundance.tsv"})
    humann = r2 / REG.workflow_id / REG.version / key / "humann"
    (humann / "humann4.0.0a1").rename(humann / "humann4.0.0a2")
    text = BAQLAVA.format(key=key)
    path = profile_path(r2, key)
    path.parent.mkdir()
    path.write_text(text.splitlines(keepends=True)[0] if key == "RS.empty" else text)


@pytest.fixture()
def ingested(storage, con, monkeypatch):  # noqa: F811
    """The samples ingested before the registration had the BAQLaVa spec, by a lake
    that had no such table."""
    r2, _ = storage
    for k in KEYS:
        publish_sample(r2, k)
    with monkeypatch.context() as m:
        m.setitem(specs.SPECS, LABEL, [s for s in specs.SPECS[LABEL] if s.table != "baqlava_vgb"])
        assert engine.process(con, REG, JOBS)["ingested"] == len(KEYS)
    con.execute("DROP TABLE lake.cmgd.baqlava_vgb")
    return r2


def snapshot(con) -> int:  # noqa: F811
    return con.execute("SELECT max(snapshot_id) FROM lake.snapshots()").fetchone()[0]


def tables(con) -> dict[str, list]:  # noqa: F811
    return {t: con.execute(f"SELECT rowid, * FROM lake.cmgd.{t} ORDER BY ALL").fetchall()
            for t in lake.SCHEMAS if t != "baqlava_vgb"}


def test_backfill_fills_only_the_new_table_and_both_layouts_publish_it(ingested, con, tmp_path):  # noqa: F811
    before, at, watermark = tables(con), snapshot(con), ops.get_watermark(con, "cmgd", "/".join(LABEL))
    dry = engine.backfill(con, REG, "baqlava_vgb", dry_run=True)  # the table doesn't exist yet
    assert (dry["filled"], dry["no_rows"], dry["rows"], dry["runs"]) == (3, 1, 9, [])
    assert snapshot(con) == at

    lake.ensure_schema(con)
    s = engine.backfill(con, REG, "baqlava_vgb", batch_size=2)
    assert {k: s[k] for k in ("samples_without_rows", "filled", "no_rows", "failed", "rows")} == {
        "samples_without_rows": 4, "filled": 3, "no_rows": 1, "failed": 0, "rows": 9}
    assert len(s["runs"]) == 2
    assert con.execute("SELECT * FROM lake.cmgd.baqlava_vgb ORDER BY sample_key, vgb").fetchall() == [
        (k, None, k, "ZellerG_2014", con.execute("SELECT run_ids FROM lake.cmgd.qc_metrics "
         "WHERE sample_key = ?", [k]).fetchone()[0], *LABEL, *v) for k in KEYS[:3] for v in VGBS]
    assert tables(con) == before  # same rows, not rewritten ones
    assert ops.get_watermark(con, "cmgd", "/".join(LABEL)) == watermark

    at, runs = snapshot(con), con.execute("SELECT count(*) FROM ops.lake_ops.run").fetchone()
    again = engine.backfill(con, REG, "baqlava_vgb")
    assert (again["samples_without_rows"], again["filled"], again["no_rows"], again["runs"]) == (1, 0, 1, [])
    assert snapshot(con) == at
    assert con.execute("SELECT count(*) FROM ops.lake_ops.run").fetchone() == runs

    m = release.publish(con, *LABEL, tmp_path / "store", jobs=JOBS, registration=REG, today=RELEASE_DAY)
    b = bucketed.release(con, *LABEL, tmp_path / "store", jobs=JOBS, registration=REG, today=RELEASE_DAY)
    for manifest, sort in ((m, None), (b, ["sample_accession", "sample_key", "vgb"])):
        t = next(t for t in manifest["tables"] if t["table"] == "baqlava_vgb")
        assert (t["row_count"], t["license"]) == (9, "CC0-1.0")
        assert "v1.2.0-devel" in t["description"] and "database has no version" in t["description"]
        assert "not comparable with MetaPhlAn" in t["description"]
        docs = {c["name"]: c["doc"] for c in t["columns"]}
        assert "RPK" in docs["abundance"] and "HUMAnN" not in docs["abundance"]
        # the shared description still holds for the other table with that column
        other = next(t for t in manifest["tables"] if t["table"] == "humann_pathabundance")
        assert "HUMAnN" in next(c["doc"] for c in other["columns"] if c["name"] == "abundance")
        rdir = tmp_path / "store" / manifest["dataset"] / manifest["release"]
        path = t["files"][0]["path"] if sort else t["path"]
        assert duckdb.sql(f"SELECT sample_key, vgb, reference_species, abundance FROM '{rdir / path}'"
                          ).fetchall() == [(k, *v) for k in KEYS[:3] for v in VGBS]
        assert "v1.2.0-devel" in (rdir / "README.md").read_text()
        if sort:
            assert t["sort_by"] == sort


def test_backfill_carries_on_after_failures(ingested, con, monkeypatch, caplog):  # noqa: F811
    """An unreadable file leaves only its sample out; a run that dies keeps its
    finished batches. The next run adds the rest, once."""
    lake.ensure_schema(con)
    lost = profile_path(ingested, "RS.a")
    content = lost.read_text()
    lost.unlink()
    s = engine.backfill(con, REG, "baqlava_vgb", limit=2)
    assert (s["filled"], s["failed"]) == (1, 1) and "RS.a" in caplog.text
    lost.write_text(content)

    write, calls = lake.write_batch, []

    def dies_on_the_second(*args):
        calls.append(args)
        if len(calls) == 2:
            raise RuntimeError("catalog gone")
        return write(*args)

    with monkeypatch.context() as m:
        m.setattr(lake, "write_batch", dies_on_the_second)
        with pytest.raises(RuntimeError, match="catalog gone"):
            engine.backfill(con, REG, "baqlava_vgb", batch_size=1)
    s = engine.backfill(con, REG, "baqlava_vgb")
    assert (s["samples_without_rows"], s["filled"], s["no_rows"]) == (2, 1, 1)
    assert con.execute("SELECT sample_key, count(*) FROM lake.cmgd.baqlava_vgb GROUP BY 1 ORDER BY 1"
                       ).fetchall() == [(k, 3) for k in KEYS[:3]]


def test_new_samples_get_the_table_from_a_normal_ingest(storage, con):  # noqa: F811
    r2, _ = storage
    publish_sample(r2, "RS.a")
    publish_sample(r2, "RS.b")
    profile_path(r2, "RS.b").unlink()
    s = engine.process(con, REG, JOBS[:2])
    assert (s["ingested"], s["failed"], s["tables"]["baqlava_vgb"]) == (1, 1, 3)  # the file is required
    skips = v2.Registration(14, *LABEL, {"skip_baqlava": True})
    s = engine.process(con, skips, JOBS[1:2])
    assert (s["ingested"], s["skipped_outputs"]) == (1, {"skip_baqlava": 1})
    with pytest.raises(ValueError, match="writes 'humann_pathcoverage'"):
        engine.backfill(con, REG, "humann_pathcoverage")


def test_backfill_command_dry_run_is_read_only_and_failures_exit_nonzero(ingested, con, monkeypatch,  # noqa: F811
                                                                         tmp_path, capsys):
    settings = Settings(_env_file=None, lake_backend="local", storage_base_uri=f"file://{tmp_path}/lake")
    con.close()  # the command opens the same lake itself
    connect = cdsci_lake.lake_connect
    monkeypatch.setattr(cdsci_lake, "lake_connect", lambda **kw: connect(settings, **kw))
    monkeypatch.setattr(lake, "get_settings", lambda: settings)
    monkeypatch.setattr(v2, "registrations", lambda client: [REG])
    command = ["backfill", "--registration", "/".join(LABEL), "--table", "baqlava_vgb"]

    def run(*args):
        cli.main([*command, *args])
        return json.loads(capsys.readouterr().out.partition(": ")[2])

    def in_lake():
        c = connect(settings, read_only=True)
        try:
            return snapshot(c), len(lake.samples_without(c, *LABEL, "baqlava_vgb"))
        finally:
            c.close()

    before = in_lake()
    assert before[1] == 4 and run("--dry-run")["rows"] == 9 and in_lake() == before
    monkeypatch.setattr(source, "_cat", lambda p, cat=source._cat: None if "RS.a_BAQ" in p else cat(p))
    with pytest.raises(SystemExit, match="1 sample"):
        cli.main(command)
    assert in_lake()[1] == 2

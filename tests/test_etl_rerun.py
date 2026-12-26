"""``nf-etl rerun``: completed samples run again, and their old results leave the lake."""
from __future__ import annotations

import os

import pytest
from test_etl_ingest import MPA, con, job, publish, storage  # noqa: F401 -- con and storage are fixtures
from test_etl_parsers import manifest_230

from nextflow_telemetry.etl import engine, lake, source

KEYS = ["RS.a", "RS.b", "RS.c"]


def items(**status):
    return [{"job_id": n, "sample_key": f"RS.{k}", "status": s} for n, (k, s) in enumerate(status.items(), 1)]


@pytest.fixture()
def loaded(storage, con, monkeypatch):  # noqa: F811
    r2, _ = storage
    monkeypatch.setattr(source, "unpublish", lambda p: os.remove(f"{p}/MARK_COMPLETE"))
    for k in KEYS:
        publish(r2, MPA, k, manifest_230(None))
    assert engine.process(con, MPA, [job(k, None) for k in KEYS])["ingested"] == 3
    return r2


def keys_in(con, table):  # noqa: F811
    return [r[0] for r in con.execute(f"SELECT DISTINCT sample_key FROM lake.cmgd.{table} ORDER BY 1").fetchall()]


def test_rerun_replaces_a_samples_results(loaded, con):  # noqa: F811
    asked = []
    out = engine.rerun(con, MPA, ["RS.a", "RS.b", "RS.nojob"], lambda ids: asked.extend(ids) or ids,
                       items(a="completed", b="running", c="completed"))
    assert asked == [1]
    assert out == {"requeued": 1, "lake_samples_deleted": 1, "skipped": ["RS.b", "RS.nojob"]}
    for table in ("qc_metrics", "taxonomic_profile_metaphlan", "marker_abundance", "resistome"):
        assert keys_in(con, table) == ["RS.b", "RS.c"]

    # The old files are still there but no longer count; the rerun's do.
    todo = engine.pending([job(k, None) for k in KEYS], lake.ingested_keys(con, MPA.workflow_id, MPA.version))
    assert [j.sample_key for j in todo] == ["RS.a"]
    assert engine.process(con, MPA, todo)["skipped_unpublished"] == 1
    publish(loaded, MPA, "RS.a", manifest_230(None))
    assert engine.process(con, MPA, todo)["ingested"] == 1
    assert keys_in(con, "qc_metrics") == KEYS


def test_a_rerun_that_stopped_halfway_is_finished_by_the_next(loaded, con):  # noqa: F811
    # The first try returned the job to pending and then died.
    out = engine.rerun(con, MPA, ["RS.a"], lambda ids: pytest.fail("nothing to reset"), items(a="pending"))
    assert (out["requeued"], out["lake_samples_deleted"]) == (1, 1)
    # Nothing left to do, whether or not the marker exists.
    again = engine.rerun(con, MPA, ["RS.a"], lambda ids: pytest.fail("nothing to reset"), items(a="pending"))
    assert again["lake_samples_deleted"] == 0


def test_a_job_the_server_did_not_reset_keeps_its_results(loaded, con):  # noqa: F811
    out = engine.rerun(con, MPA, ["RS.a"], lambda ids: [], items(a="completed"))
    assert out == {"requeued": 0, "lake_samples_deleted": 0, "skipped": ["RS.a"]}
    assert keys_in(con, "qc_metrics") == KEYS

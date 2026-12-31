"""scripts/delete_rarefied.py deletes only unchanged, inventoried rarefied.fastq files (#555)."""
from __future__ import annotations

import importlib.util
from pathlib import Path

import obstore
import pytest
from obstore.store import MemoryStore

_path = Path(__file__).resolve().parent.parent / "scripts/delete_rarefied.py"
_spec = importlib.util.spec_from_file_location("delete_rarefied", _path)
mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mod)

A, B, C = (f"cmgd_mpa4.2/2.3.0/RS.{x}" for x in "abc")


@pytest.fixture
def bucket(monkeypatch, tmp_path):
    s = MemoryStore()
    for p in (A, B, C):
        obstore.put(s, p + mod.SUFFIX, b"reads")
        obstore.put(s, p + "/MARK_COMPLETE", b"x")
    monkeypatch.setattr(mod, "store", lambda: s)
    monkeypatch.setattr(mod, "candidates", lambda s: {A + mod.SUFFIX, B + mod.SUFFIX, "cmgd_mpa4.2/2.3.0/RS.none" + mod.SUFFIX})
    inv = tmp_path / "inv.tsv"
    mod.inventory(inv)
    return s, inv


def paths(s) -> set[str]:
    return {m["path"] for page in obstore.list(s) for m in page}


def test_dry_run_then_resumable_delete(bucket):
    s, inv = bucket
    before = paths(s)
    mod.delete(inv, None, execute=False)
    assert paths(s) == before
    mod.delete(inv, 1, execute=True)
    assert before - paths(s) == {A + mod.SUFFIX}
    mod.delete(inv, None, execute=True)
    assert before - paths(s) == {A + mod.SUFFIX, B + mod.SUFFIX}  # C was not in the inventory


def test_rewritten_file_stops_the_batch(bucket):
    s, inv = bucket
    before = paths(s)
    obstore.put(s, B + mod.SUFFIX, b"new reads")
    with pytest.raises(SystemExit, match="rewritten"):
        mod.delete(inv, None, execute=True)
    assert paths(s) == before


@pytest.mark.parametrize("key", [A + "/MARK_COMPLETE", A + "/x" + mod.SUFFIX, "other/1.0.0/a" + mod.SUFFIX, A + mod.SUFFIX + ".gz"])
def test_other_keys_are_refused(key):
    with pytest.raises(SystemExit, match="refusing"):
        mod.check(key)

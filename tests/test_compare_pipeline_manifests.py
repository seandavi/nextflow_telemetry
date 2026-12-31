"""Provenance comparison of a GitHub launch and a pipeline-copy launch (#565)."""
from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path

import pytest

_path = Path(__file__).resolve().parent.parent / "scripts" / "compare_pipeline_manifests.py"
_spec = importlib.util.spec_from_file_location("compare_pipeline_manifests", _path)
mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mod)

# The shape pipeline 2.5.2 writes (bin/build_manifest.py).
GITHUB = {
    "sample_id": "s1",
    "provenance": {
        "pipeline_name": "cmgd", "pipeline_version": "2.5.2", "nextflow_version": "25.10.8",
        "command_line": "nextflow run https://github.com/o/p -revision 2.5.2", "run_name": "r1",
        "session_id": "a", "start_time": "t1", "git_commit": "c" * 40, "git_revision": "2.5.2",
        "input_ids": ["SRR1"],
    },
    "read_accounting": {"raw": {"number_reads": 10}},
}


def _run(tmp_path, capsys, **provenance):
    mirror = copy.deepcopy(GITHUB)
    mirror["provenance"] |= {"command_line": "nextflow run file:/m/p.git", "run_name": "r2", "session_id": "b",
                             "start_time": "t2", **provenance}
    mirror["read_accounting"]["raw"]["number_reads"] = 11
    paths = [tmp_path / "github.json", tmp_path / "mirror.json"]
    for path, manifest in zip(paths, (GITHUB, mirror), strict=True):
        path.write_text(json.dumps(manifest))
    return mod.main([str(p) for p in paths]), capsys.readouterr().out


def test_same_code_passes_and_other_differences_are_notes(tmp_path, capsys):
    rc, out = _run(tmp_path, capsys)
    assert rc == 0
    assert out.splitlines() == [
        "note  read_accounting.raw.number_reads: GitHub 10, mirror 11",
        f"OK    same commit {'c' * 40} and revision 2.5.2",
    ]


@pytest.mark.parametrize("provenance", [{"git_commit": "d" * 40}, {"git_revision": None}, {"git_revision": "2.5.2-rc"}])
def test_different_or_missing_provenance_fails(tmp_path, capsys, provenance):
    rc, out = _run(tmp_path, capsys, **provenance)
    assert rc == 1
    assert f"FAIL  provenance.{next(iter(provenance))}" in out and "OK" not in out


def test_two_stub_manifests_fail():
    stub = {"sample_id": "s1", "stub": True}
    assert len(mod.compare(stub, stub)[0]) == 4

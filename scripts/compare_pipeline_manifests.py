"""Check that a run launched from the cluster's pipeline copy records the same provenance (#565).

Give it two manifest.json files of the same sample: one from a run that cloned the pipeline
from GitHub, one from a run with `submission.pipeline_mirror` set. Both runs publish to the
same place, so save the first file before the second run (docs/hpc-deployment.md).

    compare_pipeline_manifests.py github.json mirror.json

Exits 1 if either file lacks a commit or revision, or if anything that says which code ran on
which input differs. Other differences are printed but don't fail. Stdlib only.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

REQUIRED = ("provenance.git_commit", "provenance.git_revision")
MUST_MATCH = REQUIRED + (
    "sample_id", "provenance.pipeline_name", "provenance.pipeline_version", "provenance.nextflow_version",
    "provenance.input_ids",
)
# Different in every run. The command line also names the copy instead of the GitHub URL.
EXPECTED = ("provenance.command_line", "provenance.run_name", "provenance.session_id", "provenance.start_time")


def flatten(value: Any, prefix: str = "") -> dict[str, Any]:
    if isinstance(value, dict) and value:
        return {k: v for name, item in value.items() for k, v in flatten(item, f"{prefix}{name}.").items()}
    return {prefix.rstrip("."): value}


def compare(github: dict[str, Any], mirror: dict[str, Any]) -> tuple[list[str], list[str]]:
    """(failures, other differences), one line each."""
    a, b = flatten(github), flatten(mirror)
    failures = [f"{key}: missing from the {name} manifest"
                for key in REQUIRED for name, side in (("GitHub", a), ("mirror", b)) if not side.get(key)]
    notes = []
    for key in sorted(a.keys() | b.keys()):
        if key in EXPECTED or a.get(key) == b.get(key):
            continue
        line = f"{key}: GitHub {a.get(key)!r}, mirror {b.get(key)!r}"
        (failures if key in MUST_MATCH else notes).append(line)
    return failures, notes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("github", type=Path, help="manifest.json from a run that cloned from GitHub")
    parser.add_argument("mirror", type=Path, help="manifest.json from a run launched from the pipeline copy")
    args = parser.parse_args(argv)
    github, mirror = (json.loads(p.read_text()) for p in (args.github, args.mirror))
    failures, notes = compare(github, mirror)
    for line in failures:
        print(f"FAIL  {line}")
    for line in notes:
        print(f"note  {line}")
    if not failures:
        p = mirror["provenance"]
        print(f"OK    same commit {p['git_commit']} and revision {p['git_revision']}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

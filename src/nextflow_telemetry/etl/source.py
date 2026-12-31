"""Reads published outputs from object storage via rclone.

We never LIST — every path is reconstructed from ``(workflow_id, version,
sample_key)``. Outputs publish to ``<base>/<workflow_id>/<version>/<sample_key>/``
(ADR-0008, #220). The default base is R2 ``r2:cmgd-raw`` (``ETL_SOURCE_BASE``
overrides it); ``cmgd_nextflow 2.2.1`` also has a legacy GCS base, tried after
R2. rclone reuses the ``r2:`` and ``gs1:`` remotes already configured on
onclappc02, so there's no new credential wiring.
"""
from __future__ import annotations

import os
import subprocess

SOURCE_BASE = os.environ.get("ETL_SOURCE_BASE", "r2:cmgd-raw")
# Pre-R2 publish bases, tried in order after SOURCE_BASE (ADR-0008: GCS gets no
# new writes and is deleted once the v2 re-run replaces it).
LEGACY_BASES: dict[tuple[str, str], tuple[str, ...]] = {
    ("cmgd_nextflow", "2.2.1"): ("gs1:cmgd-data/results/cMDv4",),
}


# rclone's exit codes for "directory not found" and "file not found". On a bucket
# remote a missing object is usually exit 0 with no output instead.
_NOT_FOUND = (3, 4)


class StorageError(RuntimeError):
    """An object couldn't be read, so whether it exists is unknown."""


class MissingOutput(StorageError):
    """Storage answered, but an object that must be there is absent or empty."""


def _rclone(command: str, path: str) -> bytes:
    """rclone's stdout; empty if ``path`` doesn't exist. Any other failure (auth,
    network, server, config), after rclone's own low-level retries, raises."""
    r = subprocess.run(["rclone", command, path], capture_output=True)
    if r.returncode in _NOT_FOUND:
        return b""
    if r.returncode:
        raise StorageError(f"rclone {command} {path}: exit {r.returncode}: "
                           f"{r.stderr.decode('utf-8', 'replace').strip()[-500:]}")
    return r.stdout


def _exists(path: str) -> bool:
    return bool(_rclone("lsf", path).strip())


def _cat(path: str) -> bytes | None:
    return _rclone("cat", path) or None


def locate(workflow_id: str, version: str, sample_key: str) -> str | None:
    """The sample's publish prefix, or None if it isn't published yet.

    MARK_COMPLETE is the last object the pipeline writes, so its presence means
    the full output set is durably there. One stat per base, never a LIST. Raises
    StorageError if a base can't be read."""
    for base in (SOURCE_BASE, *LEGACY_BASES.get((workflow_id, version), ())):
        prefix = f"{base}/{workflow_id}/{version}/{sample_key}"
        if _exists(f"{prefix}/MARK_COMPLETE"):
            return prefix
    return None


def unpublish(prefix: str) -> None:
    """Delete a sample's MARK_COMPLETE, so its files don't count as published until a
    rerun writes it again. The other files stay and are overwritten."""
    _rclone("deletefile", f"{prefix}/MARK_COMPLETE")


def fetch(prefix: str, subpath: str) -> bytes | None:
    """Fetch one object's bytes; None if it's absent (or empty). Raises StorageError
    if it couldn't be read."""
    return _cat(f"{prefix}/{subpath}")


def require(prefix: str, subpath: str) -> bytes:
    """Fetch an object that must exist; raises MissingOutput if it doesn't."""
    data = fetch(prefix, subpath)
    if data is None:
        raise MissingOutput(f"{prefix}/{subpath}: missing or empty")
    return data

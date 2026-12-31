"""The generic ingest engine: locate → gate → parse → attach common columns →
stage → write one batch per ``ops.run``. Written once; the per-registration
variation lives entirely in the spec registry.
"""
from __future__ import annotations

import hashlib
import json
import logging
import time
from collections import defaultdict
from collections.abc import Callable, Collection
from concurrent.futures import ThreadPoolExecutor, as_completed

import duckdb
from cdsci.lake import ops  # type: ignore[import-untyped]

from . import lake, source
from .parsers import parse_qc
from .specs import BRANCHES, DEFAULT_METAPHLAN_PROFILE, SKIP_RAREFIED, SPECS
from .v2 import CompletedJob, Registration

logger = logging.getLogger(__name__)

BATCH_SIZE = 500  # samples per lake write: ~one file per table per batch
FETCH_WORKERS = 8  # samples fetched + parsed concurrently


def pending(jobs: list[CompletedJob], ingested: set[str]) -> list[CompletedJob]:
    """Completed jobs not yet in the lake, oldest completion first."""
    return sorted((j for j in jobs if j.sample_key not in ingested),
                  key=lambda j: j.completed_at or "")


def next_window(con: duckdb.DuckDBPyConnection, reg: Registration, todo: list[CompletedJob],
                limit: int) -> list[CompletedJob]:
    """The ``limit`` pending jobs a tick attempts. When the backlog doesn't fit, each
    tick continues where the previous one stopped and wraps around, so samples that
    keep failing can't keep the others from their turn. A rotation ends at the newest
    job present when it began (``until``): later arrivals wait for the next one, so
    they can't put off the wrap. The cursor (an ops watermark of its own) moves
    before the attempt, so an aborted tick moves on too."""
    if len(todo) <= limit:
        return todo

    def position(j: CompletedJob) -> list[str]:
        return [j.completed_at or "", j.sample_key]

    todo = sorted(todo, key=position)
    name = f"{reg.workflow_id}/{reg.version}/tick"
    cursor = ops.get_watermark(con, lake.SOURCE.name, name)

    def in_rotation(j: CompletedJob) -> bool:
        return bool(cursor) and cursor["after"] < position(j) <= cursor["until"]

    rest = [j for j in todo if in_rotation(j)]
    until = cursor["until"] if cursor and len(rest) >= limit else position(todo[-1])
    window = (rest + [j for j in todo if not in_rotation(j)])[:limit]
    if window:
        ops.set_watermark(con, lake.SOURCE.name, name,
                          {"after": position(window[-1]), "until": until})
    return window


def _collect(reg: Registration, job: CompletedJob, profile: str,
             tables: Collection[str] | None = None) -> tuple[dict[str, list[dict]], set[str]] | None:
    """Fetch and parse one sample's outputs (only those of ``tables``, if given): (rows
    by table, the pipeline's skip_* parameters that explain outputs not fetched); None
    if unpublished. Raises StorageError unless every output that wasn't skipped was read."""
    prefix = source.locate(reg.workflow_id, reg.version, job.sample_key)
    if prefix is None:
        return None
    manifest = source.require(prefix, "manifest.json")
    # The manifest records skip_humann and skip_rarefied; skip_kraken,
    # skip_resistome and skip_baqlava are only in the registration's params.
    params = {**reg.params, **(json.loads(manifest).get("parameters") or {})}
    skipped: set[str] = set()

    def skips(param: str | None) -> bool:
        if param is None or params.get(param) is not True:
            return False
        skipped.add(param)
        return True

    branch_dirs = [(prefix, {"data_type": "full_data"})] if skips(SKIP_RAREFIED) \
        else [(f"{prefix}/{b}", {"data_type": b}) for b in BRANCHES]

    qc_row = next(parse_qc(manifest), {})
    common = {
        "sample_key": job.sample_key,
        "sample_id": job.sample_id,
        "readset_id": job.readset_id,
        "study_name": job.study_name,
        "run_ids": qc_row.get("run_ids"),
        "workflow_id": reg.workflow_id,
        "version": reg.version,
        "metaphlan_profile": profile,
    }
    rel = f"/{reg.workflow_id}/{reg.version}/{job.sample_key}"
    base = prefix.removesuffix(rel)

    rows_by_table: dict[str, list[dict]] = defaultdict(list)
    for spec in SPECS[(reg.workflow_id, reg.version)]:
        if tables is not None and spec.table not in tables:
            continue
        if spec.table == "qc_metrics":
            # The manifest's own profile/bundle win over the registration's.
            rows_by_table["qc_metrics"].append({**common, **qc_row})
            continue
        if skips(spec.skip_param):
            continue
        subpath = spec.path(job.sample_key)
        for p, branch in branch_dirs if spec.branched else [(prefix, {})]:
            data = source.require(p, subpath)
            if spec.indexed:  # the object's index row, not its contents
                tags = {**common, **branch, **spec.tags}
                rows_by_table[spec.table].append({
                    **tags, "branch": tags.get("data_type"),
                    "key": f"{p}/{subpath}".removeprefix(f"{base}/"),
                    "size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                    "rows": sum(1 for _ in spec.parser(data))})
            else:
                rows_by_table[spec.table].extend(
                    {**common, **branch, **spec.tags, **r} for r in spec.parser(data))
    return rows_by_table, skipped


def _stage_batch(con: duckdb.DuckDBPyConnection, reg: Registration, batch: list[CompletedJob],
                 summary: dict, tables: Collection[str] | None = None) -> list[CompletedJob]:
    """Collect ``batch`` into the staging tables; returns the jobs that were staged and
    counts the others in ``summary``."""
    profile = reg.params.get("metaphlan_profile", DEFAULT_METAPHLAN_PROFILE)
    lake.drop_stage(con)
    staged = []
    # Fetching is rclone-bound (~0.4 s per object), so samples are fetched and
    # parsed in parallel; staging stays on the one DuckDB connection, in
    # completion order so one slow sample doesn't buffer the rest in memory.
    with ThreadPoolExecutor(FETCH_WORKERS) as pool:
        futures = {pool.submit(_collect, reg, j, profile, tables): j for j in batch}
        for fut in as_completed(futures):
            j = futures[fut]
            try:
                collected = fut.result()
            except source.StorageError as e:
                logger.warning("%s/%s %s: not ingested: %s", reg.workflow_id, reg.version,
                               j.sample_key, e)
                summary["failed"] += 1
                continue
            if collected is None:
                summary["skipped_unpublished"] += 1
                continue
            rows_by_table, skipped = collected
            for param in skipped:
                summary["skipped_outputs"][param] += 1
            for table, rows in rows_by_table.items():
                lake.stage(con, table, rows)
            staged.append(j)
    return staged


def process(con: duckdb.DuckDBPyConnection, reg: Registration, jobs: list[CompletedJob],
            batch_size: int = BATCH_SIZE) -> dict:
    """Ingest ``jobs`` in batches of ``batch_size`` samples. Each batch is one
    ``ops.run`` (one ledger row) and one attributed lake snapshot; the
    registration's watermark records progress after each batch. A sample with an
    unreadable or missing output is logged, counted as ``failed`` and left out of
    the batch entirely, so it stays pending and the next run retries it."""
    if (reg.workflow_id, reg.version) not in SPECS:
        raise ValueError(f"no OutputSpec registered for {reg.workflow_id} {reg.version}")
    label = f"{reg.workflow_id}/{reg.version}"
    ingested = lake.ingested_keys(con, reg.workflow_id, reg.version)

    summary: dict = {"ingested": 0, "skipped_unpublished": 0, "failed": 0,
                     "skipped_outputs": defaultdict(int),  # samples per skip_* parameter
                     "tables": defaultdict(int), "runs": []}
    start = time.monotonic()
    for i in range(0, len(jobs), batch_size):
        staged = _stage_batch(con, reg, jobs[i:i + batch_size], summary)
        if not staged:
            continue
        keys = [j.sample_key for j in staged]
        with ops.run(con, source=lake.SOURCE.name, target=f"lake.{lake.SCHEMA}",
                     version=label) as r:
            counts = lake.write_batch(con, r, reg.workflow_id, reg.version,
                                      [k for k in keys if k in ingested])
            r.rows = sum(counts.values())
            ingested.update(keys)
            ops.set_watermark(con, lake.SOURCE.name, label, {
                "samples": len(ingested),
                "last_completed_at": max(j.completed_at or "" for j in staged) or None,
            }, run_id=r.run_id)
        summary["ingested"] += len(staged)
        summary["runs"].append(r.run_id)
        for t, n in counts.items():
            summary["tables"][t] += n

    summary["tables"] = dict(summary["tables"])
    summary["skipped_outputs"] = dict(summary["skipped_outputs"])
    summary["seconds"] = round(time.monotonic() - start, 1)
    summary["rows_per_s"] = round(sum(summary["tables"].values()) / max(summary["seconds"], 0.1))
    return summary


def rerun(con: duckdb.DuckDBPyConnection, reg: Registration, keys: list[str],
          reset: Callable[[list[int]], list[int]], items: list[dict]) -> dict:
    """Run completed samples again: ``reset`` returns their jobs (``items``, as v2 lists
    them) to pending, then their MARK_COMPLETE and lake rows are deleted, so the next tick
    ingests the new results as it would a new sample's.

    In that order: once a job is pending, no tick can ingest the old files again. Keys whose
    job isn't completed are skipped, except that one already waiting to run (pending) is
    cleaned up again, so repeating a rerun that stopped halfway finishes it."""
    by_key = {i["sample_key"]: i for i in items}
    done = {by_key[k]["job_id"]: k for k in keys if k in by_key and by_key[k]["status"] == "completed"}
    clear = [k for k in keys if k in by_key and by_key[k]["status"] == "pending"]
    clear += [done[i] for i in (reset(list(done)) if done else [])]
    for k in clear:
        if prefix := source.locate(reg.workflow_id, reg.version, k):
            source.unpublish(prefix)
    old = sorted(lake.ingested_keys(con, reg.workflow_id, reg.version) & set(clear))
    if old:
        lake.drop_stage(con)
        with ops.run(con, source=lake.SOURCE.name, target=f"lake.{lake.SCHEMA}",
                     version=f"{reg.workflow_id}/{reg.version}") as r:
            r.rows = 0
            lake.write_batch(con, r, reg.workflow_id, reg.version, old)  # nothing staged: only deletes
    return {"requeued": len(clear), "lake_samples_deleted": len(old),
            "skipped": sorted(set(keys) - set(clear))}


def backfill(con: duckdb.DuckDBPyConnection, reg: Registration, table: str,
             limit: int | None = None, batch_size: int = BATCH_SIZE, dry_run: bool = False) -> dict:
    """Fill one new ``table`` for a registration's samples that are already in the lake,
    reading only that table's outputs and writing only that table.

    The samples are the ingested ones with no row in it, so a run after a failure
    carries on, and one with nothing left to add writes nothing. A sample whose output
    has no rows or was skipped (``no_rows``) can't be told from one not filled yet, so every run reads
    it again. ``dry_run`` reads and counts the same but doesn't write; it works on a
    read-only connection. The rows get the ids of the sample's qc_metrics row."""
    label = f"{reg.workflow_id}/{reg.version}"
    if table not in {s.table for s in SPECS.get((reg.workflow_id, reg.version), [])}:
        raise ValueError(f"no OutputSpec of {label} writes {table!r}")
    todo = [CompletedJob(r["sample_key"], None, r["sample_id"], r["readset_id"],
                         (r["study_name"],) if r["study_name"] else ())
            for r in lake.samples_without(con, reg.workflow_id, reg.version, table)]
    summary: dict = {"table": table, "dry_run": dry_run, "samples_without_rows": len(todo),
                     "filled": 0, "no_rows": 0, "failed": 0, "skipped_unpublished": 0,
                     "skipped_outputs": defaultdict(int), "rows": 0, "runs": []}
    todo = todo[:limit]
    for i in range(0, len(todo), batch_size):
        staged = _stage_batch(con, reg, todo[i:i + batch_size], summary, {table})
        lake.stage(con, table, [])  # exists even if every sample failed or was skipped
        rows, filled = con.execute(
            f"SELECT count(*), count(DISTINCT sample_key) FROM stage_{table}").fetchall()[0]
        if rows and not dry_run:
            with ops.run(con, source=lake.SOURCE.name, target=f"lake.{lake.SCHEMA}.{table}",
                         version=label) as r:
                r.rows = sum(lake.write_batch(con, r, reg.workflow_id, reg.version,
                                              [j.sample_key for j in staged], [table]).values())
            summary["runs"].append(r.run_id)
        summary["rows"] += rows
        summary["filled"] += filled
        summary["no_rows"] += len(staged) - filled
    lake.drop_stage(con)
    summary["skipped_outputs"] = dict(summary["skipped_outputs"])
    return summary

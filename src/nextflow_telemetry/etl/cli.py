"""nf-etl — the ETL command line. Plain scripts, no orchestrator.

Registrations and their completed jobs come from the v2 API (``NF_TELEMETRY_URL``);
every registration with an OutputSpec is processed, narrowed by ``--workflow`` /
``--version``. Writes go to ``lake.cmgd.*`` through cdsci.lake (backend from its
``CU_OPENALEX_*`` settings; docs/etl-runbook.md).

  nf-etl status  [--stall-hours 48]                 per-registration ingested + backlog; exits 1 on a
                                                    stalled ingest
  nf-etl --workflow W --version V parse --sample K  dry-run: per-table row counts (no lake)
  nf-etl ingest  [--limit N] [--batch-size 500]     ingest pending completed samples
  nf-etl tick    [--threshold 500]                  ingest iff backlog >= threshold or age fallback
  nf-etl backfill --registration W/V --table T [--dry-run]
                                                    fill one new table for samples already in the lake
  nf-etl rerun --registration W/V --keys FILE [--execute]
                                                    run completed samples again and drop their old results
  nf-etl volumes                                    measured sizes + extrapolations (markdown)
  nf-etl publish --registration W/V [--out DIR]     build a public release into the local store
  nf-etl publish --registration W/V --sync          upload the built dataset to r2:cmgd-public
  nf-etl bucketed --registration W/V [--sync]       preview release in the bucketed layout (<dataset>-preview)
  nf-etl mirror  --registration W/V --to zenodo|hf  copy a built release (Zenodo draft / HF repo)
  nf-etl deliver --registration W/V --collection C [--collection ...] --name N [--no-olm] [--sync]
                                                    scoped, expiring wide-TSV hand-off (#302)
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import UTC, datetime
from pathlib import Path

import httpx
from cdsci.lake import ops  # type: ignore[import-untyped]

from . import engine, lake, publish, source, v2
from .specs import BRANCHES, RELEASE_HOLDS, SPECS

logger = logging.getLogger(__name__)


def _registrations(a) -> list[v2.Registration]:
    with httpx.Client(timeout=60) as client:
        regs = v2.registrations(client)
    return [r for r in regs
            if (r.workflow_id, r.version) in SPECS
            and a.workflow in (None, r.workflow_id) and a.version in (None, r.version)]


def _pending(reg: v2.Registration, ingested: set[str]) -> list[v2.CompletedJob]:
    with httpx.Client(timeout=60) as client:
        return engine.pending(v2.completed_jobs(client, reg), ingested)


def _age_hours(job: v2.CompletedJob) -> float | None:
    if not job.completed_at:
        return None
    return (datetime.now(UTC) - datetime.fromisoformat(job.completed_at)).total_seconds() / 3600


def _label(reg: v2.Registration) -> str:
    return f"{reg.workflow_id} {reg.version}"


def _each(a, run) -> None:
    """Open the lake once, call ``run(con, reg, ingested, todo)`` per registration.
    ``run`` returns how many samples failed, if any; the command then exits nonzero,
    after every registration had its turn."""
    failed = 0
    con = lake.connect()
    try:
        for reg in _registrations(a):
            ingested = lake.ingested_keys(con, reg.workflow_id, reg.version)
            failed += run(con, reg, ingested, _pending(reg, ingested)) or 0
    finally:
        con.close()
    if failed:
        raise SystemExit(f"{failed} sample(s) not ingested: unreadable or missing outputs "
                         "(logged above); they stay pending")


def cmd_status(a) -> None:
    """Print each registration's state. A registration is stalled when its oldest pending
    sample completed more than ``--stall-hours`` ago and nothing was ingested in that time:
    each one is logged as an error, and the command exits 1 after printing them all."""
    stalled: list[str] = []

    def run(con, reg, ingested, todo):
        wm = ops.get_watermark(con, lake.SOURCE.name, f"{reg.workflow_id}/{reg.version}")
        # Not todo[0]: a job without completed_at sorts first and has no age.
        wait_h = max((h for j in todo if (h := _age_hours(j)) is not None), default=None)
        last = lake.last_ingest(con, reg.workflow_id, reg.version)
        since_h = (datetime.now(UTC) - last).total_seconds() / 3600 if last else None
        wait = f"{wait_h:.1f}h" if wait_h is not None else "-"
        ago = f"{last:%Y-%m-%dT%H:%M:%SZ} ({since_h:.1f}h ago)" if last else "never"
        print(f"{_label(reg)}: ingested {len(ingested)}, backlog {len(todo)}, oldest wait {wait}, "
              f"last ingest {ago}, watermark {json.dumps(wm)}")
        if (wait_h is not None and wait_h > a.stall_hours
                and (since_h is None or since_h > a.stall_hours)):
            logger.error("%s: ingest stalled: backlog %d, oldest wait %s, last ingest %s "
                         "(limit %gh)", _label(reg), len(todo), wait, ago, a.stall_hours)
            stalled.append(_label(reg))
    _each(a, run)
    if stalled:
        raise SystemExit(f"ingest stalled for {len(stalled)} registration(s): {', '.join(stalled)}")


def cmd_ingest(a) -> None:
    def run(con, reg, _ingested, todo):
        todo = todo[: a.limit] if a.limit is not None else todo
        if not todo:
            print(f"{_label(reg)}: nothing to ingest")
            return 0
        summary = engine.process(con, reg, todo, a.batch_size)
        print(f"{_label(reg)}: {json.dumps(summary)}")
        return summary["failed"]
    _each(a, run)


def cmd_tick(a) -> None:
    def run(con, reg, _ingested, todo):
        oldest_h = _age_hours(todo[0]) if todo else None
        if not (len(todo) >= a.threshold or (todo and oldest_h and oldest_h >= a.max_age_hours)):
            age = f"{oldest_h:.1f}h" if oldest_h else "-"
            print(f"{_label(reg)}: backlog {len(todo)} < {a.threshold} "
                  f"(oldest {age} < {a.max_age_hours}h) — skipping")
            return 0
        summary = engine.process(con, reg, engine.next_window(con, reg, todo, a.limit),
                                 a.batch_size)
        print(f"{_label(reg)}: {json.dumps(summary)}")
        return summary["failed"]
    _each(a, run)


def cmd_parse(a) -> None:
    """Dry-run: fetch + parse one sample, print per-table row counts. No lake."""
    if not (a.workflow and a.version):
        raise SystemExit("parse needs --workflow and --version")
    specs = SPECS.get((a.workflow, a.version))
    if specs is None:
        raise SystemExit(f"no spec for {a.workflow} {a.version}")
    prefix = source.locate(a.workflow, a.version, a.sample)
    if prefix is None:
        raise SystemExit(f"{a.sample}: no MARK_COMPLETE under any source base")
    counts: dict[str, int] = defaultdict(int)
    for spec in specs:
        for p in ([prefix] if not spec.branched else [f"{prefix}/{b}" for b in BRANCHES]):
            data = source.fetch(p, spec.path(a.sample))
            if data:
                counts[spec.table] += 1 if spec.indexed else sum(1 for _ in spec.parser(data))
    print(json.dumps({"prefix": prefix, **counts}))


def cmd_backfill(a) -> None:
    """Fill one new table for the samples of a registration that are already in the lake
    (``engine.backfill``). --dry-run opens the lake read-only."""
    from cdsci.lake import lake_connect  # type: ignore[import-untyped]

    workflow_id, version = publish.parse_registration(a.registration)
    with httpx.Client(timeout=60) as client:
        reg = next((r for r in v2.registrations(client)
                    if (r.workflow_id, r.version) == (workflow_id, version)), None)
    if reg is None:
        raise SystemExit(f"{a.registration}: not registered in v2")
    con = lake_connect(read_only=True) if a.dry_run else lake.connect()
    try:
        summary = engine.backfill(con, reg, a.table, a.limit, a.batch_size, a.dry_run)
    finally:
        con.close()
    print(f"{_label(reg)}: {json.dumps(summary)}")
    if failed := summary["failed"] + summary["skipped_unpublished"]:
        raise SystemExit(f"{failed} sample(s) not read: unreadable, missing or unpublished "
                         "outputs; the next run tries them again")


def cmd_rerun(a) -> None:
    """Run completed samples again (``engine.rerun``). Without --execute, only counts."""
    workflow_id, version = publish.parse_registration(a.registration)
    keys = list(dict.fromkeys(Path(a.keys).read_text().split()))
    with httpx.Client(timeout=60) as client:
        reg = next((r for r in v2.registrations(client)
                    if (r.workflow_id, r.version) == (workflow_id, version)), None)
        if reg is None:
            raise SystemExit(f"{a.registration}: not registered in v2")
        items = v2.jobs(client, reg)
        wanted = set(keys)
        found = Counter(i["status"] for i in items if i["sample_key"] in wanted)
        print(f"{_label(reg)} at revision {reg.revision}: {len(keys)} keys, jobs {dict(found)}, "
              f"{len(keys) - found.total()} without a job")
        if not a.execute:
            print("dry run; --execute reruns the completed ones and deletes their old results")
            return
        token = os.environ.get("NF_OPERATOR_TOKEN")
        if not token:
            raise SystemExit("set NF_OPERATOR_TOKEN (docs/hpc-layout.md)")
        con = lake.connect()
        try:
            summary = engine.rerun(con, reg, keys, lambda ids: v2.rerun_completed(client, ids, token), items)
        finally:
            con.close()
    print(f"{_label(reg)}: {json.dumps(summary)}")


def cmd_volumes(a) -> None:
    con = lake.connect()
    try:
        print(lake.volumes(con))
    finally:
        con.close()


def _releasable(registration: str) -> tuple[str, str]:
    """``publish.parse_registration``, refusing a registration in ``RELEASE_HOLDS``."""
    key = publish.parse_registration(registration)
    if why := RELEASE_HOLDS.get(key):
        raise SystemExit(f"{registration} is on hold, not released: {why}")
    return key


def cmd_publish(a) -> None:
    """Build one public release of a registration (ADR-0011), or with --sync upload
    the already-built local dataset. Building never touches the bucket."""
    workflow_id, version = _releasable(a.registration)
    if a.sync:
        publish.sync(a.out, publish.dataset_id(workflow_id, version), a.remote, dry_run=a.dry_run)
        return
    from cdsci.lake import lake_connect  # type: ignore[import-untyped]

    with httpx.Client(timeout=60) as client:
        reg = next((r for r in v2.registrations(client)
                    if (r.workflow_id, r.version) == (workflow_id, version)), None)
        jobs_read_at = datetime.now(UTC) if reg else None  # None: no jobs request made
        jobs = v2.completed_jobs(client, reg) if reg else []
    con = lake_connect(read_only=True)
    try:
        m = publish.publish(con, workflow_id, version, a.out, jobs=jobs, registration=reg,
                            jobs_read_at=jobs_read_at)
    finally:
        con.close()
    rows = {t["name"]: t["row_count"] for t in m["tables"]}
    print(f"{m['dataset']} {m['release']} -> {a.out}/{m['dataset']}/{m['release']}: {json.dumps(rows)}")


def cmd_bucketed(a) -> None:
    """Build a preview release in the bucketed layout (etl/bucketed.py) into the local
    store as ``<dataset>-preview``, or with --sync upload the built one. Building reads
    the lake and never touches the bucket."""
    from . import bucketed

    workflow_id, version = _releasable(a.registration)
    if a.sync:
        for cmd in bucketed.sync_commands(a.out, workflow_id, version, a.remote):
            print(" ".join(cmd))
            if not a.dry_run:
                subprocess.run(cmd, check=True)
        return
    from cdsci.lake import lake_connect  # type: ignore[import-untyped]

    with httpx.Client(timeout=60) as client:
        reg = next((r for r in v2.registrations(client)
                    if (r.workflow_id, r.version) == (workflow_id, version)), None)
        jobs_read_at = datetime.now(UTC) if reg else None  # None: no jobs request made
        jobs = v2.completed_jobs(client, reg) if reg else []
    con = lake_connect(read_only=True)
    try:
        m = bucketed.release(con, workflow_id, version, a.out, jobs=jobs, registration=reg,
                             jobs_read_at=jobs_read_at, bucket_samples=a.bucket_samples,
                             target_bytes=a.target_mb * 1_000_000,
                             memory_limit=a.memory_limit, threads=a.threads,
                             exclude_studies=a.exclude_study)
    finally:
        con.close()
    print(f"{m['dataset']} {m['release']} -> {a.out}/{m['dataset']}/{m['release']}: "
          + json.dumps({"samples": m["samples"], **m["build"]}))


def cmd_mirror(a) -> None:
    """Copy a built release to Zenodo (as an unpublished draft) or a Hugging Face
    Dataset repo (private unless --public). Never builds; never mints a DOI."""

    from . import mirror

    workflow_id, version = publish.parse_registration(a.registration)
    did = publish.dataset_id(workflow_id, version)
    release = a.release or json.loads((Path(a.out) / did / "latest.json").read_text())["release"]
    rdir = Path(a.out) / did / release
    if a.to == "zenodo":
        out = mirror.zenodo_deposit(rdir, publish.PUBLIC_BASE_URL, previous=a.previous,
                                    dry_run=a.dry_run)
    else:
        out = mirror.hf_upload(rdir, a.repo, publish.PUBLIC_BASE_URL, public=a.public,
                               dry_run=a.dry_run)
    print(json.dumps(out, indent=2))


def cmd_deliver(a) -> None:
    """Build a scoped deliverable (#302) locally; with --sync also upload it to
    <remote>/deliverables/<name>/<date>/ (--dry-run: print the rclone command)."""
    from . import deliver

    workflow_id, version = publish.parse_registration(a.registration)
    if why := RELEASE_HOLDS.get((workflow_id, version)):
        print(f"warning: {a.registration}: {why}; the deliverable's caveats say so",
              file=sys.stderr)
    with httpx.Client(timeout=60) as client:
        reg = next((r for r in v2.registrations(client)
                    if (r.workflow_id, r.version) == (workflow_id, version)), None)
        if reg is None:
            raise SystemExit(f"{a.registration}: not registered in v2")
        items = v2.jobs(client, reg)
        bs = v2.biosamples(client, a.collection) if not a.no_olm else {}
    for i in items:
        i.setdefault("biosample_id", bs.get(i.get("sample_id") or ""))
    if a.issue:
        a.issue = deliver.issue_url(a.issue)  # fail before the build, not after the upload
    d = deliver.build(reg, items, a.collection, a.name, a.out, olm=not a.no_olm)
    print(f"{a.name} -> {d}: {', '.join(sorted(p.name for p in d.iterdir()))}")
    if a.sync or a.dry_run:
        deliver.sync(d, a.name, a.remote, dry_run=a.dry_run or not a.sync)
    if a.sync and not a.dry_run:
        con = lake.connect()
        print(json.dumps(deliver.record(con, d, a.name, reg, a.collection, a.recipient, a.issue),
                         default=str))


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="nf-etl", description="cMD output-catalog ETL")
    p.add_argument("--workflow", default=None, help="registration workflow_id (default: all with a spec)")
    p.add_argument("--version", default=None, help="registration version (default: all)")
    sub = p.add_subparsers(dest="cmd", required=True)

    st = sub.add_parser("status")
    st.add_argument("--stall-hours", type=float, default=48.0,
                    help="exit 1 if samples have waited longer than this with nothing ingested")
    ing = sub.add_parser("ingest")
    ing.add_argument("--limit", type=int, default=None, help="max samples per registration")
    tick = sub.add_parser("tick")
    tick.add_argument("--threshold", type=int, default=500)
    tick.add_argument("--max-age-hours", type=float, default=24.0)
    tick.add_argument("--limit", type=int, default=1000, help="max samples per registration")
    for sp in (ing, tick):
        sp.add_argument("--batch-size", type=int, default=engine.BATCH_SIZE,
                        help="samples per lake write (one ops run, one snapshot)")
    pr = sub.add_parser("parse")
    pr.add_argument("--sample", required=True)
    bf = sub.add_parser("backfill", help="fill one new table for samples already in the lake")
    bf.add_argument("--registration", required=True, help="<workflow_id>/<version>")
    bf.add_argument("--table", required=True, help="lake.cmgd table one of its specs writes")
    bf.add_argument("--limit", type=int, default=None, help="try only the first N samples")
    bf.add_argument("--batch-size", type=int, default=engine.BATCH_SIZE,
                    help="samples per lake write (one ops run, one snapshot)")
    bf.add_argument("--dry-run", action="store_true", help="read and count, write nothing")
    rr = sub.add_parser("rerun", help="run completed samples again and drop their old results")
    rr.add_argument("--registration", required=True, help="<workflow_id>/<version>")
    rr.add_argument("--keys", required=True, help="file of sample keys, one per line")
    rr.add_argument("--execute", action="store_true", help="do it (default: only count)")
    sub.add_parser("volumes")
    pub = sub.add_parser("publish", help="public release of one registration (docs/data-access.md)")
    pub.add_argument("--registration", required=True, help="<workflow_id>/<version>")
    pub.add_argument("--out", default=publish.PUBLISH_ROOT, help="local release store")
    pub.add_argument("--sync", action="store_true",
                     help="upload the already-built local dataset to --remote (no build)")
    pub.add_argument("--remote", default=publish.SYNC_REMOTE)
    pub.add_argument("--dry-run", action="store_true", help="with --sync: print the rclone commands")

    bk = sub.add_parser("bucketed", help="preview release in the bucketed, multi-file layout")
    bk.add_argument("--registration", required=True, help="<workflow_id>/<version>")
    bk.add_argument("--out", default=publish.PUBLISH_ROOT, help="local release store")
    bk.add_argument("--exclude-study", action="append", default=[],
                    help="collection not to publish as a study (repeatable)")
    bk.add_argument("--bucket-samples", type=int, default=500, help="samples sorted together")
    bk.add_argument("--target-mb", type=int, default=700, help="approximate file size")
    bk.add_argument("--memory-limit", default="32GB", help="DuckDB memory_limit")
    bk.add_argument("--threads", type=int, default=16)
    bk.add_argument("--sync", action="store_true",
                    help="upload the already-built preview dataset to --remote (no build)")
    bk.add_argument("--remote", default=publish.SYNC_REMOTE)
    bk.add_argument("--dry-run", action="store_true", help="with --sync: print the rclone commands")

    mir = sub.add_parser("mirror", help="copy a built release to Zenodo (draft) or Hugging Face")
    mir.add_argument("--registration", required=True, help="<workflow_id>/<version>")
    mir.add_argument("--release", default=None, help="release id (default: latest.json)")
    mir.add_argument("--to", required=True, choices=("zenodo", "hf"))
    mir.add_argument("--out", default=publish.PUBLISH_ROOT, help="local release store")
    mir.add_argument("--previous", type=int, default=None,
                     help="zenodo: deposition id to add a new version to (one concept DOI)")
    mir.add_argument("--repo", default="cancerdatasci/curatedMetagenomicData",
                     help="hf: dataset repo id")
    mir.add_argument("--public", action="store_true", help="hf: create the repo public")
    mir.add_argument("--dry-run", action="store_true", help="print the upload set, upload nothing")

    dl = sub.add_parser("deliver", help="scoped, time-limited wide-TSV deliverable (not a release)")
    dl.add_argument("--registration", required=True, help="<workflow_id>/<version>")
    dl.add_argument("--collection", required=True, action="append", help="repeatable")
    dl.add_argument("--name", required=True, help="deliverable name (the URL path segment)")
    dl.add_argument("--out", default=f"{publish.PUBLISH_ROOT}/deliverables",
                    help="local root; writes <out>/<name>/<date>/")
    dl.add_argument("--no-olm", action="store_true", help="no olm_* metadata columns")
    dl.add_argument("--sync", action="store_true", help="also upload to --remote")
    dl.add_argument("--remote", default=publish.SYNC_REMOTE)
    dl.add_argument("--dry-run", action="store_true", help="print the rclone command, upload nothing")
    dl.add_argument("--recipient", help="with --sync: who it is for (lake.cmgd.deliveries)")
    dl.add_argument("--issue", help="with --sync: tracking issue URL (lake.cmgd.deliveries)")

    a = p.parse_args(argv)
    {"status": cmd_status, "ingest": cmd_ingest, "tick": cmd_tick, "parse": cmd_parse,
     "backfill": cmd_backfill, "rerun": cmd_rerun, "volumes": cmd_volumes, "publish": cmd_publish, "bucketed": cmd_bucketed,
     "mirror": cmd_mirror,
     "deliver": cmd_deliver}[a.cmd](a)


if __name__ == "__main__":
    main()

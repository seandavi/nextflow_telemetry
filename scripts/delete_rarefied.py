#!/usr/bin/env python3
"""Delete published rarefied.fastq files from r2:cmgd-raw (#555). R2 has no undo.

    uv run python scripts/delete_rarefied.py inventory inv.tsv      # read-only
    uv run python scripts/delete_rarefied.py delete inv.tsv [--limit N] [--execute]

`inventory` builds each key from the API's job list (every status) and HEADs it: no bucket
LIST. Versions whose jobs have left the API are few and small, so EXTRA lists those.
`delete` touches only keys in the inventory, and only if each still has the same ETag. It
appends what it deleted to <inventory>.deleted, so a second run resumes.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import subprocess
import sys
import urllib.request
from collections import Counter
from pathlib import Path

import obstore
from obstore.store import S3Store

API = "https://nf-telemetry.seandavi.workers.dev/api"
SUFFIX = "/rarefied_data/rarefaction/rarefied.fastq"
KEY = re.compile(r"cmgd_[\w.]+/\d+\.\d+\.\d+/[\w.-]+" + re.escape(SUFFIX))
# Published versions with no (or not all) jobs in the API any more.
EXTRA = ("cmgd_nextflow/2.2.1", "cmgd_nextflow/2.2.3", "cmgd_humann4a2/2.4.0", "cmgd_humann4a2/2.4.1")
BATCH = 1000  # DeleteObjects' limit


def store() -> S3Store:
    cfg = json.loads(subprocess.run(["rclone", "config", "dump"], capture_output=True, check=True).stdout)["r2"]
    return S3Store("cmgd-raw", endpoint=cfg["endpoint"], region="auto",
                   access_key_id=cfg["access_key_id"], secret_access_key=cfg["secret_access_key"])


def get(path: str):
    req = urllib.request.Request(API + path, headers={"User-Agent": "delete-rarefied"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def check(key: str) -> str:
    if not KEY.fullmatch(key):
        sys.exit(f"refusing key {key!r}")
    return key


def candidates(s: S3Store) -> set[str]:
    keys: set[str] = set()
    for wf in get("/workflows"):
        prefix, after, n = f"{wf['workflow_id']}/{wf['version']}", 0, 0
        while items := get(f"/workflows/{wf['id']}/jobs?limit=5000&after={after}")["items"]:
            keys |= {check(f"{prefix}/{j['sample_key']}{SUFFIX}") for j in items}
            after, n = items[-1]["job_id"], n + len(items)
        print(f"{prefix}: {n} jobs", file=sys.stderr)
    for prefix in EXTRA:
        dirs = obstore.list_with_delimiter(s, prefix + "/")["common_prefixes"]
        keys |= {check(d.rstrip("/") + SUFFIX) for d in dirs}
        print(f"{prefix}: {len(dirs)} folders listed", file=sys.stderr)
    return keys


async def heads(s: S3Store, keys: list[str]) -> list[dict]:
    """Metadata for the keys that exist. Any error but not-found stops the run."""
    sem = asyncio.Semaphore(64)

    async def one(k: str):
        async with sem:
            try:
                return await obstore.head_async(s, k)
            except FileNotFoundError:
                return None

    return [m for m in await asyncio.gather(*(one(k) for k in keys)) if m]


def inventory(out: Path) -> None:
    s = store()
    keys = sorted(candidates(s))
    found = asyncio.run(heads(s, keys))
    out.write_text("".join(f"{m['path']}\t{m['size']}\t{m['e_tag']}\t{m['last_modified']:%Y-%m-%dT%H:%M:%SZ}\n" for m in found))
    tried, n, size = Counter(), Counter(), Counter()
    for k in keys:
        tried[k.rsplit("/", 4)[0]] += 1
    for m in found:
        v = m["path"].rsplit("/", 4)[0]
        n[v] += 1
        size[v] += m["size"]
    for v in sorted(tried):
        print(f"{v:<24} {tried[v]:>7} keys {n[v]:>7} files {size[v] / 1e12:8.3f} TB")
    print(f"{'total':<24} {len(keys):>7} keys {len(found):>7} files {sum(size.values()) / 1e12:8.3f} TB")


def delete(inv: Path, limit: int | None, execute: bool) -> None:
    log = Path(f"{inv}.deleted")
    done = set(log.read_text().split()) if log.exists() else set()
    rows = [line.split("\t") for line in inv.read_text().splitlines()]
    todo = [(check(r[0]), int(r[1]), r[2]) for r in rows if r[0] not in done][:limit]
    print(f"{len(done)} already deleted; {len(todo)} to go, {sum(t[1] for t in todo) / 1e12:.3f} TB")
    if not execute:
        print("dry run; pass --execute to delete")
        return
    s = store()
    with log.open("a") as f:
        for i in range(0, len(todo), BATCH):
            batch = {k: etag for k, _, etag in todo[i:i + BATCH]}
            now = {m["path"]: m["e_tag"] for m in asyncio.run(heads(s, list(batch)))}
            if changed := [k for k in now if now[k] != batch[k]]:
                sys.exit(f"{len(changed)} file(s) rewritten since the inventory, e.g. {changed[0]}; run inventory again")
            obstore.delete(s, sorted(batch))
            f.write("".join(k + "\n" for k in sorted(batch)))
            f.flush()
            print(f"deleted {i + len(batch)}/{len(todo)}", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("inventory").add_argument("path", type=Path)
    d = sub.add_parser("delete")
    d.add_argument("path", type=Path)
    d.add_argument("--limit", type=int)
    d.add_argument("--execute", action="store_true")
    a = ap.parse_args()
    if a.cmd == "inventory":
        inventory(a.path)
    else:
        delete(a.path, a.limit, a.execute)

"""Nextflow smoke tests of the v2 control plane: the `v2-seed`, `v2-run`, `v2-e2e` and `v2-reset` recipes.

Everything here writes, so the target is checked before any credential is read or request sent:
loopback is always allowed, production never, and any other host only when V2_DISPOSABLE_HOST names
it. nf-client gets its target from a generated YAML, so registration, daemon and weblog callbacks
can't point at different servers.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from contract.support import LOOPBACK_HOSTS, PRODUCTION_HOSTS  # noqa: E402

LOCAL_TOKEN = "contract-token"  # what `just v2-local` and `just pg-local` start with
WORKFLOW_ID = "nf_testing"
RUN_COLLECTION = "v2test"
# Plain host[:port] only. nf-client expands ${NAME} in its YAML, so a placeholder let through here
# could name another host after the check.
AUTHORITY = re.compile(r"([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?")


class Refused(Exception):
    """The command must not run against this target."""


@dataclass(frozen=True)
class Target:
    url: str  # scheme://host[:port], no path
    loopback: bool

    @property
    def client_urls(self) -> dict[str, str]:
        api = f"{self.url}/api"
        return {"server_url": api, "event_url": api, "weblog_url": f"{self.url}/telemetry"}


def resolve_target(url: str, environ: Mapping[str, str], *, loopback_only: bool = False) -> Target:
    try:
        parts = urlsplit(url)
        parts.port  # parsed on access: raises unless it is a number up to 65535
    except ValueError as e:
        raise Refused(f"v2_url must be scheme://host[:port], got {url!r}: {e}") from e
    host = (parts.hostname or "").rstrip(".")
    if host in PRODUCTION_HOSTS:
        raise Refused(f"refusing to run against production host {host}")
    if (
        parts.scheme not in ("http", "https") or not AUTHORITY.fullmatch(parts.netloc)
        or parts.path not in ("", "/") or parts.query or parts.fragment
    ):
        raise Refused(f"v2_url must be scheme://host[:port], got {url!r}")
    loopback = host in LOOPBACK_HOSTS
    if not loopback:
        if loopback_only:
            raise Refused(f"refusing to reset {host}: this command only runs against loopback")
        if host != environ.get("V2_DISPOSABLE_HOST"):
            raise Refused(f"refusing to write to {host}: not loopback; set V2_DISPOSABLE_HOST={host} if it is disposable")
    return Target(f"{parts.scheme}://{parts.netloc}", loopback)


def operator_token(target: Target, environ: Mapping[str, str]) -> str:
    """The local servers' fixed token on loopback, so an exported real token is never used there."""
    if target.loopback:
        return LOCAL_TOKEN
    token = environ.get("NF_OPERATOR_TOKEN")
    if not token:
        raise Refused(f"export NF_OPERATOR_TOKEN with the operator token of {target.url}")
    return token


class Smoke:
    def __init__(self, target: Target, environ: Mapping[str, str]) -> None:
        self.target = target
        self.token = operator_token(target, environ)
        self.env = {k: v for k, v in environ.items() if k not in ("NF_TELEMETRY_URL", "VIRTUAL_ENV")}
        self.env["NF_OPERATOR_TOKEN"] = self.token
        # Holds the client YAML and everything Nextflow writes (work/, .nextflow.log, results/).
        self.dir = Path(tempfile.mkdtemp(prefix="v2-smoke-"))
        print(f"target {target.url}, files in {self.dir}", flush=True)

    def write_config(self, profile: str) -> Path:
        path = self.dir / "client.yaml"
        path.write_text(yaml.safe_dump({
            **self.target.client_urls,
            "token": "${NF_OPERATOR_TOKEN}",  # nf-client expands it; the token stays off the disk
            "profile": profile,
            "continuous": False,
            "dispatch": {"workflow_id": WORKFLOW_ID},
            "submission": {"mode": "local"},
        }))
        return path

    def nf_client(self, config: Path, command: str, *args: str) -> None:
        loaded = yaml.safe_load(config.read_text())
        for key, expected in self.target.client_urls.items():
            if loaded.get(key) != expected:
                raise Refused(f"refusing to run nf-client {command}: {key} is {loaded.get(key)!r}, the target is {expected}")
        subprocess.run(
            ["uv", "run", "--project", str(ROOT / "packages/nf_client"), "nf-client", command, "--config", str(config), *args],
            check=True, cwd=self.dir, env=self.env,
        )

    def get(self, path: str) -> Any:
        resp = httpx.get(f"{self.target.url}/api/{path}", timeout=30)
        resp.raise_for_status()
        return resp.json()

    def register(self) -> None:
        self.nf_client(
            self.write_config("test"), "register-workflow", "--id", WORKFLOW_ID, "--version", "0.1.0",
            "--repo", str(ROOT / "nf_testing/main.nf"), "--revision", "local", "--max-retries", "1",
            "--description", "Stub pipeline for v2 E2E",
        )

    def seed(self) -> None:
        self.register()
        config = self.write_config("test")
        self.nf_client(config, "add-samples", "--tsv", str(ROOT / "ArtachoA_2021_sample.tsv"),
                       "--collection", "ArtachoA_2021", "--reconcile")
        self.nf_client(config, "add-cmd", "--study", "WirbelJ_2018", "--limit", "25", "--reconcile")

    def run(self, profile: str, srr: str) -> dict[str, int]:
        """One new sample through the daemon; returns the job counts of the `v2test` collection."""
        self.register()
        tsv = self.dir / "one.tsv"
        tsv.write_text(f"ncbi_accession\tstudy_name\n{srr}\t{RUN_COLLECTION}\n")
        config = self.write_config(profile)
        self.nf_client(config, "add-samples", "--tsv", str(tsv), "--collection", RUN_COLLECTION, "--reconcile")
        self.nf_client(config, "daemon", "--batch-size", "1")
        counts = {k: n for k, n in self.get(f"cohorts/{RUN_COLLECTION}/summary")["job_status_counts"].items() if n}
        print(f"{profile} {srr}: {counts}", flush=True)
        return counts

    def e2e(self) -> None:
        stats = self.get("admin/stats")
        if stats["samples"] or stats["workflows"]:
            raise Refused("the catalog isn't empty: restart `just v2-local`, which recreates its database")
        self.seed()
        # Large batches: one Nextflow start per seeded sample would take many minutes.
        self.nf_client(self.write_config("test"), "daemon", "--batch-size", "100")
        jobs = {k: n for k, n in self.get("admin/stats")["jobs_by_status"].items() if n}
        if set(jobs) != {"completed"}:
            raise SystemExit(f"seeded corpus: expected every job completed, got {jobs}")
        for profile, srr, expected in (
            ("test", "SRR9990001", {"completed": 1}),
            ("test,fail-mark", "SRR9990002", {"completed": 1, "failed": 1}),
            ("test,fail-fetch", "SRR9990003", {"completed": 1, "failed": 2}),
        ):
            counts = self.run(profile, srr)
            if counts != expected:
                raise SystemExit(f"{profile}: expected {expected}, got {counts}")
        # Either end is right here: a task that loses all its rolls in both runs is dead-lettered.
        counts = self.run("test,stochastic", "SRR9990004")
        if counts not in ({"completed": 2, "failed": 2}, {"completed": 1, "failed": 3}):
            raise SystemExit(f"test,stochastic: expected a finished job, got {counts}")
        stats = self.get("admin/stats")
        if stats["dead_letter_unresolved"] != counts["failed"]:
            raise SystemExit(f"expected {counts['failed']} dead letters, got {stats['dead_letter_unresolved']}")
        print(f"v2-e2e passed: {stats}", flush=True)

    def reset(self) -> None:
        resp = httpx.post(f"{self.target.url}/api/admin/reset", headers={"Authorization": f"Bearer {self.token}"}, timeout=60)
        if resp.status_code == 403:
            raise SystemExit("reset is off on this Worker: restart `just v2-local` for a fresh database")
        resp.raise_for_status()
        print(resp.text)


def main(argv: list[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="scheme://host[:port] of the server under test")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("seed", "e2e", "reset"):
        commands.add_parser(name)
    run = commands.add_parser("run")
    run.add_argument("profile")
    run.add_argument("srr")
    args = parser.parse_args(argv)
    try:
        smoke = Smoke(resolve_target(args.url, environ, loopback_only=args.command == "reset"), environ)
        if args.command == "run":
            smoke.run(args.profile, args.srr)
        else:
            getattr(smoke, args.command)()
    except Refused as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    except subprocess.CalledProcessError as e:
        print(f"error: nf-client exited with code {e.returncode}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

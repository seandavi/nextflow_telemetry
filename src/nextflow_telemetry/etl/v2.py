"""Reads the backlog from the v2 control plane (ADR-0006/0009): registrations
and their completed jobs. Read-only, unauthenticated GETs.

A job's ``sample_key`` is the id its registration dispatched and published
under: the md5 ``sample_id`` for 2.2.x, a readset id (``RS.…``, ADR-0007) for
registrations keyed that way.
"""
from __future__ import annotations

import os
from collections.abc import Sequence
from dataclasses import dataclass, field

import httpx

API_URL = os.environ.get("NF_TELEMETRY_URL", "https://nf-telemetry.seandavi.workers.dev").rstrip("/")
PAGE = 1000


@dataclass(frozen=True)
class Registration:
    pk: int
    workflow_id: str
    version: str
    params: dict = field(default_factory=dict)
    revision: str | None = None
    repository_url: str | None = None


@dataclass(frozen=True)
class CompletedJob:
    sample_key: str
    completed_at: str | None
    sample_id: str | None  # md5 content address; None when the key is a readset id
    readset_id: str | None
    collections: tuple[str, ...] = ()
    run_accessions: str | None = None  # ';'-joined, as v2 stores ncbi_accession

    @property
    def study_name(self) -> str | None:
        # ponytail: a sample in several collections gets the first by id; a
        # collection type to prefer studies would make this deterministic by meaning.
        return self.collections[0] if self.collections else None


def job_from_item(item: dict) -> CompletedJob:
    key = item["sample_key"]
    rs = key.startswith("RS.")
    return CompletedJob(
        sample_key=key,
        completed_at=item.get("completed_at"),
        sample_id=item.get("sample_id") or (None if rs else key),
        readset_id=item.get("readset_id") or (key if rs else None),
        collections=tuple(item.get("collections") or ()),
        run_accessions=item.get("ncbi_accession"),
    )


def registrations(client: httpx.Client) -> list[Registration]:
    r = client.get(f"{API_URL}/api/workflows")
    r.raise_for_status()
    return [Registration(w["id"], w["workflow_id"], w["version"], w.get("params") or {},
                         w.get("revision"), w.get("repository_url"))
            for w in r.json()]


def jobs(client: httpx.Client, reg: Registration, status: str | None = None) -> list[dict]:
    """A registration's raw job items (every status when ``status`` is None), oldest job id first."""
    out: list[dict] = []
    after = 0
    while True:
        params: dict = {"after": after, "limit": PAGE} | ({"status": status} if status else {})
        r = client.get(f"{API_URL}/api/workflows/{reg.pk}/jobs", params=params)
        r.raise_for_status()
        items = r.json()["items"]
        out.extend(items)
        if len(items) < PAGE:
            return out
        after = items[-1]["job_id"]


def rerun_completed(client: httpx.Client, job_ids: list[int], token: str) -> list[int]:
    """Return completed jobs to pending; the ids that were (the only write here)."""
    r = client.post(f"{API_URL}/api/admin/rerun-completed", json={"job_ids": job_ids},
                    headers={"Authorization": f"Bearer {token}"})
    r.raise_for_status()
    return r.json()["requeued"]


def biosamples(client: httpx.Client, collections: Sequence[str]) -> dict[str, str]:
    """sample_id -> BioSample for the samples of ``collections`` that have one
    (job items don't carry it)."""
    out: dict[str, str] = {}
    for c in collections:
        offset = 0
        while True:
            r = client.get(f"{API_URL}/api/samples",
                           params={"collection": c, "limit": 1000, "offset": offset})
            r.raise_for_status()
            page = r.json()
            out |= {s["sample_id"]: s["biosample_id"] for s in page["items"] if s.get("biosample_id")}
            offset += len(page["items"])
            if not page["items"] or offset >= page["total"]:
                break
    return out


def completed_jobs(client: httpx.Client, reg: Registration) -> list[CompletedJob]:
    """Every completed job of one registration, oldest job id first."""
    return [job_from_item(i) for i in jobs(client, reg, "completed")]

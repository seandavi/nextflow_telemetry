import json
from typing import Any

import httpx
import pytest

from contract import schemas
from contract.support import md5_sample_id, new_srr, register_sample, validate

pytestmark = pytest.mark.writes


def ndjson(api: httpx.Client, rows: list[dict[str, Any]], content_type: str = "application/x-ndjson", **params: str) -> httpx.Response:
    body = "\n".join(json.dumps(r) for r in rows) + "\n"
    return api.post("samples/bulk", content=body, params=params, headers={"Content-Type": content_type})


def row(runs: str | None = None) -> dict[str, Any]:
    runs = runs or new_srr()
    return {"sample_id": md5_sample_id(runs), "ncbi_accession": runs}


def test_bulk_registers_and_is_idempotent(api: httpx.Client, ns: str) -> None:
    collection = f"{ns}-bulk"
    rows = [row() for _ in range(3)]
    first = validate(schemas.BulkRegistered, ndjson(api, rows, collection=collection))
    assert (first.received, first.samples_inserted, first.memberships_added) == (3, 3, 3)
    assert validate(schemas.SampleList, api.get("samples", params={"collection": collection})).total == 3

    again = validate(schemas.BulkRegistered, ndjson(api, rows, collection=collection))
    assert (again.samples_inserted, again.samples_updated, again.memberships_added, again.readset_runs_added) == (0, 3, 0, 0)


def test_bulk_conflict_writes_nothing(api: httpx.Client, ns: str) -> None:
    r1, r2 = new_srr(), new_srr()
    register_sample(api, f"{ns}-clash", runs=r1)
    fresh = row()
    resp = ndjson(api, [fresh, row(f"{r1};{r2}")])
    assert resp.status_code == 409
    assert api.get(f"samples/{fresh['sample_id']}").status_code == 404


def test_bulk_rejects_bad_rows_and_types(api: httpx.Client) -> None:
    first = row()
    resp = ndjson(api, [first, {"sample_id": "no-accession"}])
    assert resp.status_code == 422 and "line 2" in resp.text
    assert api.get(f"samples/{first['sample_id']}").status_code == 404
    assert ndjson(api, [row()], content_type="text/plain").status_code == 415

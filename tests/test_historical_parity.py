"""The Python historical metrics (DuckDB over the R2 event log) on the shared parity fixture.

`cf/test/fixtures/historical-parity.json` is read by this test and by the Worker's
`cf/test/process-metrics.test.ts`. This test pins the Python reference's normalized responses
in `historical-parity.expected.json`; the Worker test asserts its SQL produces the same ones.
Regenerate the expected file with `WRITE_PARITY_EXPECTED=1 uv run pytest tests/test_historical_parity.py`.
"""
from __future__ import annotations

import gzip
import importlib.util
import json
import os
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from nextflow_telemetry.routers.cohorts import create_cohorts_router
from nextflow_telemetry.routers.process_metrics import create_process_metrics_router
from nextflow_telemetry.services import v2_api
from nextflow_telemetry.services.event_archive import EventArchive
from nextflow_telemetry.services.process_metrics import ProcessMetricsService

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "cf/test/fixtures"
FIXTURE = json.loads((FIXTURES / "historical-parity.json").read_text())
EXPECTED_PATH = FIXTURES / "historical-parity.expected.json"

_spec = importlib.util.spec_from_file_location("compare_historical_metrics", ROOT / "scripts/compare_historical_metrics.py")
assert _spec and _spec.loader
_compare = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_compare)
normalize = _compare.normalize


@pytest.fixture()
def client(tmp_path, monkeypatch):
    runs = {r["run_name"]: (r["workflow_id"], r["workflow_version"]) for r in FIXTURE["runs"]}
    active = [(w["workflow_id"], w["version"]) for w in FIXTURE["workflows"] if w["status"] == "active"]
    monkeypatch.setattr(v2_api, "run_workflows", lambda _url, names: {r: runs[r] for r in names if r in runs})
    monkeypatch.setattr(v2_api, "active_workflows", lambda _url: active)
    monkeypatch.setattr(v2_api, "collection_samples", lambda _url, cid: FIXTURE["collections"].get(cid))

    part = tmp_path / "dt=2026-11-01"
    part.mkdir()
    (part / "000000-parity.ndjson.gz").write_bytes(
        gzip.compress("".join(json.dumps(e) + "\n" for e in FIXTURE["events"]).encode()))
    archive = EventArchive(source=str(tmp_path), v2_api_url="http://v2.invalid", refresh_seconds=0)
    service = ProcessMetricsService(engine=None, archive=archive)  # type: ignore[arg-type]
    app = FastAPI()
    app.include_router(create_process_metrics_router(service))
    app.include_router(create_cohorts_router(None, service))  # type: ignore[arg-type]
    return TestClient(app)


def test_python_reference_matches_expected(client):
    got = {}
    for path in FIXTURE["requests"]:
        response = client.get(path)
        assert response.status_code == 200, (path, response.text)
        got[path] = normalize(response.json())
    if os.environ.get("WRITE_PARITY_EXPECTED") == "1":
        EXPECTED_PATH.write_text(json.dumps(got, indent=1, sort_keys=True) + "\n")
    expected = json.loads(EXPECTED_PATH.read_text())
    assert got == expected


def test_normalize_is_stable():
    body = {"generated_at_utc": "x", "rows": [{"telemetry_id": 9, "utc_time": "2026-11-01T01:00:00Z", "v": 1.23456789},
                                              {"telemetry_id": 1, "utc_time": "2026-11-01T01:00:00+00:00", "v": 2}]}
    assert normalize(body) == {"rows": [{"utc_time": "2026-11-01T01:00:00.000Z", "v": 1.234568},
                                        {"utc_time": "2026-11-01T01:00:00.000Z", "v": 2}]}

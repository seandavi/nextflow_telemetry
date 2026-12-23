import os

import httpx
import pytest

from contract import schemas
from contract.support import validate

pytestmark = pytest.mark.writes


@pytest.fixture
def ena_accession() -> str:
    """A real study to look up at ENA. Opt-in (CONTRACT_ENA_ACCESSION), so CI and `just contract` skip the tier."""
    accession = os.environ.get("CONTRACT_ENA_ACCESSION")
    if not accession:
        pytest.skip("the ENA tier needs CONTRACT_ENA_ACCESSION")
    return accession


@pytest.mark.parametrize("accession", ["SRR1", ""])
def test_submission_rejects_non_study_accession(api: httpx.Client, accession: str) -> None:
    assert api.post("submissions", json={"accession": accession}).status_code == 400


def test_submission_needs_accession(api: httpx.Client) -> None:
    assert api.post("submissions", json={}).status_code == 422


def test_unknown_submission(api: httpx.Client, ns: str) -> None:
    assert api.get(f"submissions/{ns}-nope").status_code == 404


def test_submission_round_trip(api: httpx.Client, ena_accession: str) -> None:
    dry = validate(schemas.SubmissionReceipt, api.post("submissions", json={"accession": ena_accession, "dry_run": True}), 201)
    assert dry.status == "dry_run" and dry.submission_id == "" and dry.samples_found > 0

    real = validate(schemas.SubmissionReceipt, api.post("submissions", json={"accession": ena_accession}), 201)
    assert real.status == "succeeded"
    assert real.samples_added + real.samples_existing == real.samples_found

    got = validate(schemas.Submission, api.get(f"submissions/{real.submission_id}"))
    assert got.status == "succeeded"
    assert validate(schemas.SampleList, api.get("samples", params={"collection": ena_accession.upper()})).total >= real.samples_found

    again = validate(schemas.SubmissionReceipt, api.post("submissions", json={"accession": ena_accession}), 201)
    assert again.samples_added == 0 and again.submission_id != real.submission_id

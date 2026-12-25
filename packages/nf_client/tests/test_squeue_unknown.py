"""A failed squeue means "unknown", never zero active jobs (#557)."""
from __future__ import annotations

import subprocess

import pytest
from typer.testing import CliRunner

from nf_client import cli

RUN = "r069fa00c-f146-74a9-8000-99ccb39f2d7e"


@pytest.mark.parametrize(
    ("outcome", "expected"),
    [
        (subprocess.CompletedProcess([], 1, "", "Unable to contact slurm controller"), None),
        (subprocess.TimeoutExpired("squeue", 30), None),
        (FileNotFoundError("squeue"), None),
        (subprocess.CompletedProcess([], 0, "", ""), 0),
        (subprocess.CompletedProcess([], 0, f"{RUN}\nnf-kneaddata\n", ""), 1),
    ],
    ids=["exit-1", "timeout", "missing", "empty-queue", "one-wrapper"],
)
def test_count(monkeypatch, outcome, expected):
    def run(*args, **kwargs):
        assert kwargs["timeout"]
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(cli.subprocess, "run", run)
    assert cli._count_active_slurm_jobs() == expected


def test_daemon_claims_nothing_while_blocked(monkeypatch, tmp_path):
    """Full (2 of 2), squeue down, no credentials, then room: only the last cycle claims."""
    counts = iter([2, None, 1, 1])
    problems = iter(["GITHUB_TOKEN is missing", None])
    calls: list[object] = []

    class Client:
        def __init__(self, cfg):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            pass

        async def post_heartbeat(self, payload):
            calls.append((payload["active_runs"], payload["status"], (payload["blocked_reason"] or "")[:6]))

        async def fetch_next_batch(self, limit):
            calls.append("claim")
            return None  # empty queue ends a non-continuous daemon

    monkeypatch.setattr(cli, "JobClient", Client)
    monkeypatch.setattr(cli, "_count_active_slurm_jobs", lambda: next(counts))
    monkeypatch.setattr(cli.CredentialCheck, "problem", lambda self, profile, inherits_env: next(problems))
    monkeypatch.setattr(cli.time, "sleep", lambda s: None)
    monkeypatch.setattr(cli.signal, "signal", lambda *a: None)
    config = tmp_path / "client.yaml"
    config.write_text("server_url: http://x\nsubmission: {mode: slurm, max_concurrent_runs: 2, template_path: /x/submit_slurm.sh.j2}\n")

    result = CliRunner().invoke(cli.app, ["daemon", "--config", str(config)])

    assert result.exit_code == 0, result.output
    assert calls == [
        (2, "running", ""), (2, "running", "squeue"), (1, "running", "GITHUB"), (1, "running", ""), "claim",
    ]

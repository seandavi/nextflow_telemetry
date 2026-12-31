"""The daemon's credential check (#556)."""
from __future__ import annotations

import httpx
import pytest

from nf_client import credentials

R2 = "export R2_ACCOUNT_ID=a R2_ACCESS_KEY_ID=b R2_SECRET_ACCESS_KEY=c\n"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    # What the daemon itself has must not count unless jobs inherit it.
    monkeypatch.setenv("GITHUB_TOKEN", "from-the-login-shell")
    (tmp_path / ".nf_tel.github").write_text("export GITHUB_TOKEN=good\n")
    (tmp_path / ".nf_tel.r2").write_text(R2)
    return tmp_path


@pytest.fixture
def github(monkeypatch):
    """Fake GitHub: `state` sets the answer, `state["tokens"]` records who asked."""
    state = {"status": 200, "remaining": 5000, "down": False, "tokens": [], "now": 0.0}

    def get(url, headers, timeout):
        state["tokens"].append(headers["Authorization"])
        if state["down"]:
            raise httpx.ConnectError("down")
        return httpx.Response(state["status"], json={"resources": {"core": {"remaining": state["remaining"]}}},
                              request=httpx.Request("GET", url))

    monkeypatch.setattr(credentials.httpx, "get", get)
    monkeypatch.setattr(credentials.time, "monotonic", lambda: state["now"])
    return state


def test_good_credentials_ask_github_once(home, github):
    check = credentials.CredentialCheck()
    assert [check.problem("alpine,r2") for _ in range(3)] == [None] * 3
    assert github["tokens"] == ["Bearer good"]
    github["now"] = credentials.RECHECK_ACCEPTED_SECONDS
    assert check.problem("alpine,r2") is None
    assert len(github["tokens"]) == 2


def test_missing_token_ignores_the_daemons_own(home, github):
    (home / ".nf_tel.github").unlink()
    assert "GITHUB_TOKEN is missing" in credentials.CredentialCheck().problem("alpine")
    assert github["tokens"] == []


def test_inherited_token_counts_when_jobs_inherit_the_environment(home, github):
    """Anvil sets slurm_export_none: false."""
    (home / ".nf_tel.github").unlink()
    assert credentials.CredentialCheck().problem("anvil", inherits_env=True) is None
    assert github["tokens"] == ["Bearer from-the-login-shell"]


def test_r2_keys_needed_only_with_the_r2_profile(home, github):
    (home / ".nf_tel.r2").write_text("export R2_ACCOUNT_ID=a\n")
    check = credentials.CredentialCheck()
    assert check.problem("alpine") is None
    assert check.problem("alpine,r2") == "R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY missing (~/.nf_tel.r2)"


def test_replaced_token_is_checked_at_once(home, github):
    github["status"] = 401
    check = credentials.CredentialCheck()
    reason = check.problem("alpine")
    assert "rejected" in reason and "good" not in reason
    github["status"] = 200
    assert check.problem("alpine") == reason  # cached
    (home / ".nf_tel.github").write_text("export GITHUB_TOKEN=new\n")
    assert check.problem("alpine") is None


def test_used_up_rate_limit_blocks_until_it_resets(home, github):
    github["remaining"] = 0
    check = credentials.CredentialCheck()
    assert "rate limit" in check.problem("alpine")
    github.update(remaining=5000, now=credentials.RECHECK_REJECTED_SECONDS)
    assert check.problem("alpine") is None


def test_unreachable_github_keeps_the_last_answer(home, github):
    github["down"] = True
    assert credentials.CredentialCheck().problem("alpine") is None
    github.update(down=False, status=401)
    check = credentials.CredentialCheck()
    assert "rejected" in check.problem("alpine")
    github.update(down=True, now=credentials.RECHECK_REJECTED_SECONDS)
    assert "rejected" in check.problem("alpine")


def test_launches_from_the_pipeline_copy_need_no_github_token(home, github):
    """#565: only R2 keys still count."""
    (home / ".nf_tel.github").unlink()
    check = credentials.CredentialCheck()
    assert check.problem("alpine,r2", github=False) is None
    (home / ".nf_tel.r2").unlink()
    assert "R2_ACCOUNT_ID" in check.problem("alpine,r2", github=False)
    assert github["tokens"] == []

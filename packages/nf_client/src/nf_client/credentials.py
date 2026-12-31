"""Check a cluster's credentials before the daemon claims work (#556).

A job without a GitHub token or R2 keys fails after its samples are claimed. The files are
read again on every check, the way submit_slurm.sh.j2 reads them, so a fixed file takes
effect without a restart.
"""
from __future__ import annotations

import os
import subprocess
import time

import httpx

GITHUB_RATE_LIMIT_URL = "https://api.github.com/rate_limit"  # calls to it are not counted
RECHECK_ACCEPTED_SECONDS = 30 * 60
RECHECK_REJECTED_SECONDS = 60

_VARS = ("GITHUB_TOKEN", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")
_SCRIPT = (
    'for f in ~/.nf_tel.env ~/.nf_tel.r2 ~/.nf_tel.github; do [ -r "$f" ] && source "$f" >/dev/null; done; '
    + "printf '%s\\0' " + " ".join(f'"${v}"' for v in _VARS)
)


def _job_credentials(inherits_env: bool) -> dict[str, str]:
    """The credentials a job would see: the daemon's own count only if jobs inherit them."""
    env = {k: v for k, v in os.environ.items() if inherits_env or k not in _VARS}
    out = subprocess.run(["bash", "-c", _SCRIPT], env=env, capture_output=True, text=True, timeout=30, check=True).stdout
    return dict(zip(_VARS, out.split("\0"), strict=False))


class CredentialCheck:
    """`problem(...)` names what stops jobs from running, or None. Never contains a secret."""

    def __init__(self) -> None:
        self._token: str | None = None
        self._verdict: str | None = None
        self._recheck_at = 0.0

    def problem(self, profile: str, *, inherits_env: bool = False, github: bool = True) -> str | None:
        """*github* False: jobs launch from the local pipeline copy and need no token (#565)."""
        try:
            creds = _job_credentials(inherits_env)
        except (OSError, subprocess.SubprocessError) as e:
            return f"could not read credentials: {type(e).__name__}"
        if github and not creds["GITHUB_TOKEN"]:
            return "GITHUB_TOKEN is missing (~/.nf_tel.github)"
        if "r2" in profile.split(","):
            missing = [v for v in _VARS[1:] if not creds[v]]
            if missing:
                return f"{', '.join(missing)} missing (~/.nf_tel.r2)"
        return self._github(creds["GITHUB_TOKEN"]) if github else None

    def _github(self, token: str) -> str | None:
        """Ask GitHub at startup, when the token changes, and occasionally after that."""
        if token == self._token and time.monotonic() < self._recheck_at:
            return self._verdict
        try:
            resp = httpx.get(GITHUB_RATE_LIMIT_URL, headers={"Authorization": f"Bearer {token}"}, timeout=10)
            if resp.status_code == 401:
                verdict = "GitHub rejected GITHUB_TOKEN (~/.nf_tel.github)"
            else:
                resp.raise_for_status()
                used_up = resp.json()["resources"]["core"]["remaining"] == 0
                verdict = "GitHub API rate limit is used up" if used_up else None
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            # GitHub being unreachable says nothing about the token: keep the last answer for it.
            verdict = self._verdict if token == self._token else None
        self._token, self._verdict = token, verdict
        self._recheck_at = time.monotonic() + (RECHECK_REJECTED_SECONDS if verdict else RECHECK_ACCEPTED_SECONDS)
        return verdict

"""Bare copies of the pipeline on the cluster, so jobs don't clone it from GitHub (#565).

Opt-in: `submission.pipeline_mirror` in the client yaml. The daemon keeps one bare repository
per tag and contacts GitHub only for a tag it doesn't have. Each job still makes its own
checkout, from this copy instead of GitHub (#192).

A copy holds only its own tag. Nextflow records one of the commit's tags as the revision, not
necessarily the one it was given, so a second tag would make that label depend on when the
copy was made.

A copy never changes, so a tag means the same commit for every run on the cluster even if it
is moved on GitHub. Branches move, so they are refused.
"""
from __future__ import annotations

import fcntl
import os
import re
import shutil
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

GIT_TIMEOUT_SECONDS = 120
LOCK_TIMEOUT_SECONDS = 150  # outlasts one fetch by another process

# The server's claim TTL is 5 minutes, so waiting that long keeps at most one batch held.
BACKOFF_FIRST_SECONDS = 5 * 60
BACKOFF_MAX_SECONDS = 30 * 60

# No user:password@, which would end up in the copy's git config and in error messages.
_URL = re.compile(r"(?:https|file)://(?P<path>[\w.~/-]+)")


class MirrorError(Exception):
    """The run can't be launched from the local copy; the message says why."""


@dataclass(frozen=True)
class PipelineCopy:
    """Where a job clones the pipeline from, and the commit its checkout must be at."""

    path: Path
    commit: str

    @property
    def url(self) -> str:
        return f"file:{self.path}"


def _git(*args: str, lock_fd: int | None = None) -> subprocess.CompletedProcess[str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env |= {"GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C"}
    try:
        return subprocess.run(
            ["git", *args], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
            timeout=GIT_TIMEOUT_SECONDS,
            # A git that outlives a killed daemon keeps the lock until it is done.
            pass_fds=() if lock_fd is None else (lock_fd,),
        )
    except subprocess.TimeoutExpired as e:
        raise MirrorError(f"git timed out after {GIT_TIMEOUT_SECONDS} s") from e
    except OSError as e:
        raise MirrorError(f"could not run git: {e}") from e


def _tag_commit(repo: Path, tag: str) -> str | None:
    # --verify takes the exact name, so `1.0~1` or a glob is not mistaken for a tag.
    if not repo.is_dir() or _git("-C", str(repo), "show-ref", "--verify", "--quiet", f"refs/tags/{tag}").returncode:
        return None
    result = _git("-C", str(repo), "rev-parse", "--verify", "--quiet", f"refs/tags/{tag}^{{commit}}")
    return result.stdout.strip() if result.returncode == 0 else None


@contextmanager
def _locked(path: Path) -> Iterator[int]:
    """Hold an exclusive lock on *path*, so two fetches never overlap."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w") as fh:
        deadline = time.monotonic() + LOCK_TIMEOUT_SECONDS
        while True:
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise MirrorError(f"another process holds {path}") from None
                time.sleep(1)
        yield fh.fileno()


def _fetch(repo: Path, url: str, tag: str, lock_fd: int) -> str | None:
    """Create *repo* holding only *tag*. Returns git's complaint, or None if it had none."""
    # Renamed into place when complete, so an interrupted fetch is never used.
    partial = repo.with_name(repo.name + ".partial")
    if partial.exists():
        shutil.rmtree(partial)
    partial.parent.mkdir(parents=True, exist_ok=True)
    for args in (
        ("init", "--quiet", "--bare", str(partial)),
        ("-C", str(partial), "fetch", "--quiet", "--no-tags", url, f"refs/tags/{tag}:refs/tags/{tag}"),
        # Nextflow can't clone a repository whose HEAD has no commit.
        ("-C", str(partial), "update-ref", "HEAD", f"refs/tags/{tag}^{{commit}}"),
    ):
        result = _git(*args, lock_fd=lock_fd)
        if result.returncode:
            return " ".join(result.stderr.split())[:300] or f"git exited {result.returncode}"
    partial.rename(repo)
    return None


def prepare(root: Path, repository_url: str, tag: str) -> PipelineCopy:
    """Make sure there is a copy of *tag* under *root*, contacting *repository_url* only if there isn't.

    Raises MirrorError when it can't; the caller must then not submit.
    """
    match = _URL.fullmatch(repository_url)
    parts = [p for p in match["path"].split("/") if p] if match else []
    if not parts or any(p.startswith(".") for p in parts):
        raise MirrorError(f"pipeline_mirror needs an https repository URL, not {repository_url!r}")
    name = parts[-1].removesuffix(".git") + ".git"
    home = root.joinpath(*parts[:-1], name)
    # The tag becomes a path; this also rejects `..`, globs and revision syntax.
    if _git("check-ref-format", f"refs/tags/{tag}").returncode:
        raise MirrorError(f"{tag!r} is not a tag name; pipeline_mirror launches only tags")
    repo = home / tag / name  # Nextflow names the project after the last part

    try:
        commit = _tag_commit(repo, tag)
        if commit is None:
            complaint = None
            with _locked(home.with_name(name + ".lock")) as lock_fd:
                commit = _tag_commit(repo, tag)  # another process may have fetched it meanwhile
                if commit is None:
                    complaint = _fetch(repo, repository_url, tag, lock_fd)
                    commit = _tag_commit(repo, tag)
            if commit is None:
                if complaint and "couldn't find remote ref" not in complaint.lower():
                    raise MirrorError(f"could not fetch {tag} from {repository_url}: {complaint}")
                raise MirrorError(f"{tag} is not a tag of {repository_url}; pipeline_mirror launches only tags")
    except OSError as e:
        raise MirrorError(f"pipeline copy {repo}: {e}") from e
    return PipelineCopy(repo, commit)


class Backoff:
    """After a failure, how long the daemon should claim nothing, and why."""

    def __init__(self) -> None:
        self._reason: str | None = None
        self._until = 0.0
        self._failures = 0

    def failed(self, reason: str) -> None:
        delay = min(BACKOFF_FIRST_SECONDS * 2**self._failures, BACKOFF_MAX_SECONDS)
        self._failures += 1
        self._until = time.monotonic() + delay
        self._reason = f"{reason} (next try {delay // 60} min after the failure)"

    def succeeded(self) -> None:
        self._failures = 0
        self._reason = None

    def reason(self) -> str | None:
        return self._reason if time.monotonic() < self._until else None

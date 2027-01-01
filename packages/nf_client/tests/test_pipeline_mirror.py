"""Launching from the cluster's pipeline copy (#565). Real git, no network."""
from __future__ import annotations

import fcntl
import os
import shutil
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
import typer
from pydantic import ValidationError
from typer.testing import CliRunner

from nf_client import cli, pipeline_mirror
from nf_client.config import ClientConfig
from nf_client.models import DispatchBatchResponse
from nf_client.pipeline_mirror import MirrorError, prepare
from nf_client.submission import (
    SCHEDULER_SUBMITTERS,
    build_submission_context,
    render_submission_script,
    submit_to_scheduler,
)

TEMPLATE = Path(__file__).resolve().parents[3] / "templates" / "submit_slurm.sh.j2"


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", *args],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


def commit(repo: Path, text: str) -> str:
    (repo / "main.nf").write_text(text)
    git(repo, "add", ".")
    git(repo, "commit", "-qm", text)
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def upstream(tmp_path):
    """Stands in for GitHub; `url` is what a registration would hold."""
    repo = tmp_path / "upstream" / "pipe"
    repo.mkdir(parents=True)
    git(repo, "init", "-q", "-b", "main")
    commit(repo, "one")
    git(repo, "tag", "1.0")
    return repo


def url(repo: Path) -> str:
    return f"file://{repo}"


def test_a_tag_already_in_the_copy_needs_no_upstream(tmp_path, upstream):
    one = git(upstream, "rev-parse", "1.0")
    first = prepare(tmp_path / "m", url(upstream), "1.0")
    assert first.commit == one and first.url == f"file:{first.path}"
    assert git(first.path, "rev-parse", "--is-bare-repository") == "true"
    upstream.rename(tmp_path / "gone")
    assert prepare(tmp_path / "m", url(upstream), "1.0") == first
    with pytest.raises(MirrorError, match="could not fetch 2.0"):
        prepare(tmp_path / "m", url(upstream), "2.0")


def test_new_tag_is_fetched_and_annotated_tags_give_the_commit(tmp_path, upstream):
    prepare(tmp_path / "m", url(upstream), "1.0")
    two = commit(upstream, "two")
    git(upstream, "tag", "-a", "2.0", "-m", "two")
    assert prepare(tmp_path / "m", url(upstream), "2.0").commit == two != git(upstream, "rev-parse", "2.0")


def test_a_moved_tag_keeps_its_commit_and_does_not_block_new_ones(tmp_path, upstream):
    one = prepare(tmp_path / "m", url(upstream), "1.0").commit
    two = commit(upstream, "two")
    git(upstream, "tag", "-f", "1.0")
    git(upstream, "tag", "2.0")
    assert prepare(tmp_path / "m", url(upstream), "2.0").commit == two
    assert prepare(tmp_path / "m", url(upstream), "1.0").commit == one


def test_a_copy_holds_only_its_own_tag(tmp_path, upstream):
    """Nextflow may record any of a commit's tags, so the copy must not offer another one."""
    git(upstream, "tag", "0-alias")
    git(upstream, "tag", "-a", "0-annotated", "-m", "x")
    path = prepare(tmp_path / "m", url(upstream), "1.0").path
    assert git(path, "tag") == "1.0"
    assert git(prepare(tmp_path / "m", url(upstream), "0-alias").path, "tag") == "0-alias"
    assert git(path, "tag") == "1.0"


def test_pinned_nextflow_records_the_registered_tag(tmp_path, upstream):
    """With real 25.10.8: the label is the tag asked for, whenever another tag was added.

    A direct launch agrees only while the commit has one tag, hence the one-tag rule in
    docs/hpc-deployment.md.
    """
    env = {**os.environ, "NXF_VER": "25.10.8", "NXF_ASSETS": str(tmp_path / "assets"), "NXF_ANSI_LOG": "false"}

    def nextflow(*args: str) -> str:
        return subprocess.run(["nextflow", *args], env=env, cwd=tmp_path, capture_output=True, text=True).stdout

    if shutil.which("nextflow") is None or "25.10.8" not in nextflow("-v"):
        pytest.skip("needs Nextflow 25.10.8")
    head = commit(upstream, 'println "GOT ${workflow.revision} ${workflow.commitId}"')
    git(upstream, "tag", "v1")

    def launch(source: str) -> str:
        nextflow("pull", source, "-revision", "v1")
        out = nextflow("run", source, "-revision", "v1")
        shutil.rmtree(tmp_path / "assets")
        return next(line for line in out.splitlines() if line.startswith("GOT"))

    direct = f"file:{upstream}"
    before = prepare(tmp_path / "before", url(upstream), "v1")
    assert launch(direct) == launch(before.url) == f"GOT v1 {head}"
    git(upstream, "tag", "a1")  # Nextflow prefers this one when it sees both
    after = prepare(tmp_path / "after", url(upstream), "v1")
    assert launch(before.url) == launch(after.url) == f"GOT v1 {head}"
    assert launch(direct) == f"GOT a1 {head}"


def test_only_tags_launch(tmp_path, upstream):
    sha = git(upstream, "rev-parse", "HEAD")
    commit(upstream, "two")
    for revision in ("main", sha, "nope"):
        with pytest.raises(MirrorError, match="is not a tag"):
            prepare(tmp_path / "m", url(upstream), revision)
    for revision in ("1.*", "1.0~0", "../1.0", "/1.0", ""):
        with pytest.raises(MirrorError, match="is not a tag name"):
            prepare(tmp_path / "m", url(upstream), revision)


@pytest.mark.parametrize("bad", ["/local/main.nf", "o/r", "https://user:tok@github.com/o/r", "https://x/../../r", "https://"])
def test_unusable_repository_urls_are_refused(tmp_path, bad):
    with pytest.raises(MirrorError, match="https repository URL"):
        prepare(tmp_path / "m", bad, "1.0")


def test_an_interrupted_clone_is_never_used(tmp_path, upstream):
    path = prepare(tmp_path / "m", url(upstream), "1.0").path
    path.rename(path.with_name(path.name + ".partial"))
    (path.with_name(path.name + ".partial") / "HEAD").unlink()
    assert prepare(tmp_path / "m", url(upstream), "1.0").path == path


def test_simultaneous_first_uses_clone_once(tmp_path, upstream, monkeypatch):
    clones = []
    real = pipeline_mirror._fetch
    monkeypatch.setattr(pipeline_mirror, "_fetch", lambda *a: clones.append(1) or real(*a))
    monkeypatch.setattr(pipeline_mirror.time, "sleep", lambda s: os.sched_yield())
    with ThreadPoolExecutor(4) as pool:
        copies = set(pool.map(lambda _: prepare(tmp_path / "m", url(upstream), "1.0"), range(4)))
    assert len(copies) == len(clones) == 1


def test_a_held_or_unsupported_lock_is_an_error(tmp_path, upstream, monkeypatch):
    copy = prepare(tmp_path / "m", url(upstream), "1.0")
    monkeypatch.setattr(pipeline_mirror, "LOCK_TIMEOUT_SECONDS", 0)
    with copy.path.parents[1].with_name(copy.path.name + ".lock").open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        with pytest.raises(MirrorError, match="another process holds"):
            prepare(tmp_path / "m", url(upstream), "2.0")
        assert prepare(tmp_path / "m", url(upstream), "1.0") == copy  # needs no fetch, so no lock

    def unsupported(*args):
        raise OSError(38, "Function not implemented")

    monkeypatch.setattr(pipeline_mirror.fcntl, "flock", unsupported)
    with pytest.raises(MirrorError, match="Function not implemented"):
        prepare(tmp_path / "m", url(upstream), "2.0")


def test_config_is_off_by_default_and_needs_the_shared_slurm_template():
    def submission(**kw):
        return ClientConfig.model_validate({"server_url": "u", "submission": kw}).submission

    assert submission().pipeline_mirror is None
    ok = {"mode": "slurm", "template_path": "/x/submit_slurm.sh.j2", "pipeline_mirror": "/p/pipelines"}
    assert submission(**ok).pipeline_mirror == Path("/p/pipelines")
    for change in ({"mode": "pbs"}, {"template_path": "/x/own.sh.j2"}, {"template_path": None}, {"pipeline_mirror": "rel"}):
        with pytest.raises(ValidationError, match="pipeline_mirror"):
            submission(**{**ok, **change})


# ── the job script ──────────────────────────────────────────────────────────


def _batch(revision: str = "1.0", repository_url: str = "https://github.com/o/r") -> DispatchBatchResponse:
    return DispatchBatchResponse.model_validate({
        "run_name": "r1", "workflow_id": "wf", "workflow_version": "1", "workflow_pk": 1,
        "repository_url": repository_url, "revision": revision, "jobs": [{"sample_id": "s1"}],
    })


def _render(log_dir: Path, pipeline=None, template: Path = TEMPLATE) -> str:
    cfg = ClientConfig.model_validate({
        "server_url": "http://x/api", "weblog_url": "w",
        "submission": {"mode": "slurm", "defaults": {
            "mem": "1G", "cpus": 1, "time": "1:00:00", "partition": "p", "log_dir": str(log_dir)}},
    })
    return render_submission_script(template, build_submission_context(_batch(), cfg, ["s1"], pipeline))


def test_without_the_setting_the_job_still_clones_from_github():
    script = _render(Path("/l"))
    assert "  nextflow run https://github.com/o/r \\\n" in script
    assert "for v in GITHUB_TOKEN;" in script
    assert "nextflow -log" not in script and "PIPELINE_" not in script


# `nextflow pull` as 25.10.8 does it: a clone in $NXF_ASSETS/local/<name>, detached at the tag.
FAKE_NEXTFLOW = """#!/bin/bash
echo "$@" >> "$CALLS"
if [ "$3" = pull ]; then
  [ -z "$PULL_FAILS" ] || { echo "no such repository"; exit 1; }
  git clone -q "${4#file:}" "$NXF_ASSETS/local/pipe" && git -C "$NXF_ASSETS/local/pipe" checkout -q --detach "$6"
fi
"""


def _run_job(tmp_path: Path, pipeline, template: Path = TEMPLATE, **env: str):
    dirs = {d: tmp_path / d for d in ("home", "scratch", "logs", "bin")}
    for d in dirs.values():
        d.mkdir()
    (dirs["home"] / ".nf_tel.env").write_text(
        f"export NF_TEL_SCRATCH={dirs['scratch']} NF_TEL_LOGS={dirs['logs']} NF_TEL_STORE={tmp_path}/store "
        f"NF_TEL_SIF_CACHE={tmp_path}/sif NF_TEL_NXF_HOME={tmp_path}/nxf NF_TEL_MODULES=\n")
    for name, body in (("nextflow", FAKE_NEXTFLOW),
                       ("nf-client", '#!/bin/bash\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n')):
        (dirs["bin"] / name).write_text(body)
        (dirs["bin"] / name).chmod(0o755)
    calls = tmp_path / "calls"
    calls.touch()
    # No GITHUB_TOKEN anywhere: a launch from the copy doesn't need one.
    result = subprocess.run(
        ["bash"], input=_render(dirs["logs"], pipeline, template), text=True, capture_output=True, cwd=tmp_path,
        env={"HOME": str(dirs["home"]), "PATH": f"{dirs['bin']}:/usr/bin:/bin", "SLURM_JOB_ID": "42", "CALLS": str(calls), **env},
    )
    return result.returncode, result.stdout + result.stderr, calls.read_text().splitlines()


def test_job_clones_from_the_copy_checks_the_commit_and_launches_by_tag(tmp_path, upstream):
    copy = prepare(tmp_path / "m m", url(upstream), "1.0")
    rc, out, calls = _run_job(tmp_path, copy)
    assert rc == 0, out
    assert calls[0] == f"-log pipeline-pull.log pull file:{copy.path} -revision 1.0"
    assert calls[1].startswith(f"run file:{copy.path} -name r1 -revision 1.0 ")


def test_job_does_not_launch_at_another_commit(tmp_path, upstream):
    copy = prepare(tmp_path / "m", url(upstream), "1.0")
    rc, out, calls = _run_job(tmp_path, pipeline_mirror.PipelineCopy(copy.path, "f" * 40))
    assert rc == 2 and len(calls) == 1
    assert f"is at {copy.commit}, expected {'f' * 40}; not starting" in out


def test_job_reports_a_failed_clone(tmp_path, upstream):
    copy = prepare(tmp_path / "m", url(upstream), "1.0")
    rc, out, calls = _run_job(tmp_path, copy, PULL_FAILS="1")
    assert rc == 2 and len(calls) == 1
    assert "no such repository" in out and "1.0 could not be cloned from" in out


def test_a_template_without_the_commit_check_is_never_submitted(tmp_path, upstream, monkeypatch):
    """The shared template from before #565 has the same filename and renders without complaint."""
    old = tmp_path / "submit_slurm.sh.j2"
    old.write_text("export GITHUB_TOKEN\nnextflow run {{ workflow_repository }} -revision {{ workflow_revision }}\n")
    # Today's template with the check replaced by a line that only prints the commit.
    copy = prepare(tmp_path / "m", url(upstream), "1.0")
    printing = tmp_path / "printing" / "submit_slurm.sh.j2"
    printing.parent.mkdir()
    block = "{{ pipeline_checkout | default('') }}"
    assert TEMPLATE.read_text().count(block) == 1
    printing.write_text(TEMPLATE.read_text().replace(block, f"echo expected {copy.commit}"))
    submitted = []
    monkeypatch.setitem(SCHEDULER_SUBMITTERS, "slurm", lambda script, cfg: submitted.append(script) or "1")

    def submit(template: Path, pipeline) -> str:
        cfg = ClientConfig.model_validate({"server_url": "u", "submission": {
            "mode": "slurm", "template_path": str(template), "pipeline_mirror": str(tmp_path / "m"),
            "defaults": {"mem": "1G", "cpus": 1, "time": "1:00:00", "partition": "p", "log_dir": "/l"}}})
        return submit_to_scheduler("slurm", _batch(), cfg, ["s1"], pipeline)

    for template in (old, printing):
        with pytest.raises(MirrorError, match="does not check the pipeline commit"):
            submit(template, copy)
    assert not submitted
    assert submit(TEMPLATE, copy) == "1"
    assert submit(old, None) == "1"  # launching from GitHub needs no check


@pytest.mark.parametrize("around", ["echo {commit}", "if false; then\n{block}\nfi", "cat <<'X'\n{block}\nX"])
def test_a_job_that_skips_the_check_has_no_pipeline_to_launch(tmp_path, upstream, around):
    copy = prepare(tmp_path / "m", url(upstream), "1.0")
    template = tmp_path / "submit_slurm.sh.j2"
    block = "{{ pipeline_checkout | default('') }}"
    template.write_text(TEMPLATE.read_text().replace(block, around.format(block=block, commit=copy.commit)))
    rc, out, calls = _run_job(tmp_path, copy, template)
    assert rc != 0 and not calls
    assert "PIPELINE_COPY: was not checked" in out


# ── the daemon ──────────────────────────────────────────────────────────────


def test_daemon_reports_a_failed_fetch_backs_off_and_recovers(monkeypatch, tmp_path, upstream):
    """2.0 can't be had, so nothing is submitted or claimed until the back-off ends; then it can."""
    clock = {"now": 0.0}
    log: list[object] = []

    class Client:
        def __init__(self, cfg):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            pass

        async def post_heartbeat(self, payload):
            if payload["blocked_reason"] and log[-1] != payload["blocked_reason"]:
                log.append(payload["blocked_reason"])

        async def fetch_next_batch(self, limit):
            log.append(("claim", clock["now"]))
            if len([x for x in log if x[0] == "claim"]) == 3:
                git(upstream, "tag", "2.0")
            return _batch("2.0", url(upstream))

    real_sleep = cli.time.sleep

    def sleep(seconds):
        if seconds < 1:  # subprocess waiting for git, not the daemon
            real_sleep(seconds)
        elif threading.current_thread() is threading.main_thread():  # not a thread left by another test
            clock["now"] += seconds

    def submit(mode, batch, cfg, sample_ids, pipeline):
        log.append(("submit", pipeline.commit))
        raise typer.Exit(0)

    monkeypatch.setattr(cli, "JobClient", Client)
    monkeypatch.setattr(cli, "submit_to_scheduler", submit)
    # Replace the modules' `time`, not time.sleep itself: subprocess polls git with time.sleep,
    # so a slow git would advance the clock.
    fake_time = SimpleNamespace(sleep=sleep, monotonic=lambda: clock["now"])
    monkeypatch.setattr(cli, "time", fake_time)
    monkeypatch.setattr(pipeline_mirror, "time", fake_time)
    monkeypatch.setattr(cli.signal, "signal", lambda *a: None)
    # A mirror launch must not depend on GitHub's verdict on the token.
    monkeypatch.setattr(cli.CredentialCheck, "_github", lambda self, token: pytest.fail("asked GitHub"))
    config = tmp_path / "client.yaml"
    config.write_text("server_url: http://x\ncontinuous: true\nsubmission: {mode: slurm, "
                      f"template_path: /x/submit_slurm.sh.j2, pipeline_mirror: {tmp_path}/m}}\n")

    result = CliRunner().invoke(cli.app, ["daemon", "--config", str(config), "--poll-interval", "60"])

    assert result.exit_code == 0, result.output
    claims = [x[1] for x in log if x[0] == "claim"]
    assert claims == [0, 300, 900]  # 5 min, then 10
    reasons = [x for x in log if isinstance(x, str)]
    assert len(reasons) == 2 and all("2.0 is not a tag" in r for r in reasons)
    assert log[-1] == ("submit", git(upstream, "rev-parse", "2.0"))

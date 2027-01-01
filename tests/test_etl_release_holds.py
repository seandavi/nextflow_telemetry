"""Registrations with wrong results (specs.RELEASE_HOLDS, #547) can't be released;
a deliverable of one is built, with a warning."""
from __future__ import annotations

import subprocess

import httpx
import pytest

# Each test imports the package itself: the database fixtures drop it from sys.modules, and a patch
# on a module imported up here would then miss the copy that cli imports.
HELD = [("cmgd_humann4a1", "2.3.0"), ("cmgd_humann4a2", "2.4.2")]


def test_holds_are_the_humann4_registrations_and_each_has_caveats():
    from nextflow_telemetry.etl import specs

    assert set(specs.RELEASE_HOLDS) == set(HELD)
    for key in HELD:
        text = " ".join(specs.CAVEATS[key])
        assert "Wrong reactions and pathways" in text and "Paired-end samples" in text
        assert ("baqlava_vgb" in text) == (key[0] == "cmgd_humann4a2")  # a1 has no BAQLaVa


@pytest.mark.parametrize("key", HELD)
@pytest.mark.parametrize("command", ["publish", "bucketed"])
@pytest.mark.parametrize("args", [[], ["--sync"], ["--sync", "--dry-run"]])
def test_held_registration_is_not_built_or_synced(tmp_path, monkeypatch, key, command, args):
    import cdsci.lake

    from nextflow_telemetry.etl import bucketed, cli, publish, v2

    def no(*a, **k):
        raise AssertionError("a held registration must be refused first")
    for obj, name in ((cdsci.lake, "lake_connect"), (v2, "registrations"), (subprocess, "run"),
                      (publish, "publish"), (publish, "sync"),
                      (bucketed, "release"), (bucketed, "sync_commands")):
        monkeypatch.setattr(obj, name, no)
    with pytest.raises(SystemExit, match="on hold.*nextflow_telemetry#547"):
        cli.main([command, "--registration", "/".join(key), "--out", str(tmp_path), *args])
    assert not list(tmp_path.iterdir())


def test_bucketed_sync_still_runs_for_other_registrations(tmp_path, monkeypatch, capsys):
    from nextflow_telemetry.etl import bucketed, cli

    monkeypatch.setattr(bucketed, "sync_commands", lambda *a: [["rclone", "copy"]])
    cli.main(["bucketed", "--registration", "cmgd_mpa4.2/2.3.0", "--sync", "--dry-run",
              "--out", str(tmp_path)])
    assert capsys.readouterr().out == "rclone copy\n"


@pytest.mark.parametrize(("key", "warns"), [*((k, True) for k in HELD),
                                            (("cmgd_mpa4.2", "2.3.0"), False)])
def test_deliver_warns_but_builds(tmp_path, monkeypatch, capsys, key, warns):
    from nextflow_telemetry.etl import cli, deliver, v2

    monkeypatch.setattr(httpx, "Client", lambda **k: httpx.MockTransport(lambda r: None))
    monkeypatch.setattr(v2, "registrations", lambda c: [v2.Registration(1, *key, {})])
    monkeypatch.setattr(v2, "jobs", lambda c, reg: [])
    built = []
    monkeypatch.setattr(deliver, "build", lambda *a, **k: built.append(a) or tmp_path)
    cli.main(["deliver", "--registration", "/".join(key), "--collection", "C", "--name", "n",
              "--no-olm", "--out", str(tmp_path)])
    err = capsys.readouterr().err
    assert built and ("nextflow_telemetry#547" in err) == warns

"""scripts/v2_smoke.py: the Nextflow smoke tests can't reach production (#586). No network, no subprocess."""
from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

import httpx
import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent


def _load(name: str, path: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # @dataclass and pydantic look their module up
    spec.loader.exec_module(module)
    return module


mod = _load("v2_smoke", "scripts/v2_smoke.py")
nf_client_config = _load("nf_client_config", "packages/nf_client/src/nf_client/config.py")

LOCAL = "http://127.0.0.1:8787"
STAGING_HOST = "nf-telemetry-staging.seandavi.workers.dev"
PRODUCTION = ["https://nf-telemetry.seandavi.workers.dev", "https://nf-telemetry.cancerdatasci.org"]
COMMANDS = [["seed"], ["run", "test", "SRR1"], ["e2e"], ["reset"]]


class NoCredentials(dict):
    """An environment that fails the test when the operator token is looked up."""

    def _check(self, key):
        assert key != "NF_OPERATOR_TOKEN", "credential read before the target was checked"

    def get(self, key, default=None):
        self._check(key)
        return super().get(key, default)

    def __getitem__(self, key):
        self._check(key)
        return super().__getitem__(key)

    def items(self):
        raise AssertionError("environment copied before the target was checked")


@pytest.fixture
def effects(monkeypatch, tmp_path):
    """Record every subprocess and request instead of making it."""
    calls: list = []

    def run(cmd, **kwargs):
        config = yaml.safe_load(Path(cmd[cmd.index("--config") + 1]).read_text())
        calls.append((cmd[cmd.index("--config") - 1], config, kwargs["env"], cmd))

    def request(method):
        def send(url, **kwargs):
            calls.append((method, url, kwargs))
            body = {"job_status_counts": {"completed": 1, "failed": 0}}
            return httpx.Response(200, json=body, request=httpx.Request(method, url))
        return send

    monkeypatch.setattr(mod.subprocess, "run", run)
    monkeypatch.setattr(mod.httpx, "get", request("GET"))
    monkeypatch.setattr(mod.httpx, "post", request("POST"))
    monkeypatch.setattr(mod.tempfile, "mkdtemp", lambda **_: str(tmp_path))
    return calls


@pytest.mark.parametrize("command", COMMANDS, ids=lambda c: c[0])
@pytest.mark.parametrize("url", [
    *PRODUCTION,
    "https://NF-Telemetry.seandavi.workers.dev./",
    "https://127.0.0.1:8787@nf-telemetry.cancerdatasci.org",
    "http://10.0.0.5:8787",
    f"https://{STAGING_HOST}",
    "127.0.0.1:8787",
    "http://127.0.0.1:8787/api",
    "http://127.0.0.1:${SMOKE_PORT}",
    "https://${SMOKE_HOST}",
    "http://127.0.0.1:port",
    "http://127.0.0.1:99999",
    "http://127.0.0.1:",
    "http://[::1",
    "",
])
def test_refuses_before_any_side_effect(effects, capsys, command, url):
    assert mod.main(["--url", url, *command], NoCredentials()) == 2
    assert effects == []
    assert "error: " in capsys.readouterr().err


@pytest.mark.parametrize("command", COMMANDS, ids=lambda c: c[0])
@pytest.mark.parametrize("url", PRODUCTION)
def test_disposable_host_cannot_name_production(effects, capsys, command, url):
    env = NoCredentials(V2_DISPOSABLE_HOST=url.removeprefix("https://"))
    assert mod.main(["--url", url, *command], env) == 2
    assert effects == []
    assert "production host" in capsys.readouterr().err


def test_placeholder_host_cannot_be_opted_in(effects):
    env = NoCredentials(V2_DISPOSABLE_HOST="${smoke_host}")
    assert mod.main(["--url", "https://${smoke_host}", "seed"], env) == 2
    assert effects == []


@pytest.mark.parametrize("url", [LOCAL, "http://[::1]:8787", "http://127.0.0.1:${SMOKE_PORT}"])
def test_nf_client_loads_the_checked_target(effects, monkeypatch, url):
    """Whatever passes the check is still the target after nf-client expands its YAML."""
    monkeypatch.setenv("SMOKE_PORT", "1234@example.invalid")
    monkeypatch.setenv("NF_OPERATOR_TOKEN", "contract-token")
    loaded = []

    def run(cmd, **_):
        loaded.append(nf_client_config.ClientConfig.from_yaml(cmd[cmd.index("--config") + 1]))

    monkeypatch.setattr(mod.subprocess, "run", run)
    code = mod.main(["--url", url, "seed"], {})
    for config in loaded:
        for effective in (config.server_url, config.event_url, config.weblog_url):
            assert httpx.URL(effective).host in ("127.0.0.1", "::1")
            assert httpx.URL(effective).port == 8787
    assert (code, len(loaded)) == ((2, 0) if "$" in url else (0, 3))


def test_disposable_staging_can_be_seeded_but_not_reset(effects):
    env = {"V2_DISPOSABLE_HOST": STAGING_HOST, "NF_OPERATOR_TOKEN": "staging-token"}
    assert mod.main(["--url", f"https://{STAGING_HOST}", "reset"], env) == 2
    assert effects == []
    assert mod.main(["--url", f"https://{STAGING_HOST}", "seed"], env) == 0
    assert [c[0] for c in effects] == ["register-workflow", "add-samples", "add-cmd"]
    for _, config, child_env, _ in effects:
        assert config["server_url"] == f"https://{STAGING_HOST}/api"
        assert child_env["NF_OPERATOR_TOKEN"] == "staging-token"
        assert "staging-token" not in str(config)


def test_disposable_host_needs_a_token(effects):
    assert mod.main(["--url", f"https://{STAGING_HOST}", "seed"], {"V2_DISPOSABLE_HOST": STAGING_HOST}) == 2
    assert effects == []


@pytest.mark.parametrize("url", [LOCAL, "http://localhost:8000/", "http://[::1]:8787"])
def test_local_run_uses_one_target_throughout(effects, url):
    env = {"NF_OPERATOR_TOKEN": "production-token", "NF_TELEMETRY_URL": f"{PRODUCTION[0]}/api"}
    assert mod.main(["--url", url, "run", "test,fail-mark", "SRR1"], env) == 0
    base = url.rstrip("/")
    *clients, read = effects
    assert [c[0] for c in clients] == ["register-workflow", "add-samples", "daemon"]
    for _, config, child_env, _ in clients:
        assert config["server_url"] == config["event_url"] == f"{base}/api"
        assert config["weblog_url"] == f"{base}/telemetry"
        assert child_env["NF_OPERATOR_TOKEN"] == "contract-token"
        assert "NF_TELEMETRY_URL" not in child_env
    assert clients[-1][1]["profile"] == "test,fail-mark"
    assert read[:2] == ("GET", f"{base}/api/cohorts/v2test/summary")


@pytest.mark.parametrize("command", ["register-workflow", "add-samples", "daemon"])
@pytest.mark.parametrize("key", ["server_url", "event_url", "weblog_url"])
@pytest.mark.parametrize("other", [f"{PRODUCTION[0]}/api", "http://127.0.0.1:9999/api", None])
def test_refuses_a_client_config_for_another_target(effects, command, key, other):
    smoke = mod.Smoke(mod.resolve_target(LOCAL, {}), {})
    path = smoke.write_config("test")
    path.write_text(yaml.safe_dump(yaml.safe_load(path.read_text()) | {key: other}))
    with pytest.raises(mod.Refused, match=key):
        smoke.nf_client(path, command)
    assert effects == []


def test_recipes_default_to_loopback_and_only_call_the_guarded_script():
    justfile = (ROOT / "justfile").read_text()
    assert re.search(r'^v2_url := "http://127\.0\.0\.1:8787"$', justfile, re.M)
    assert re.search(r'^v2_smoke := ".*scripts/v2_smoke\.py --url " \+ quote\(v2_url\)$', justfile, re.M)
    for recipe in ("v2-reset", "v2-seed", "v2-run profile srr", "v2-e2e"):
        # No dependencies after the colon, and one line of body.
        body = re.search(rf"^{recipe}:\n((?:\t.*\n)+)", justfile, re.M)
        assert body, recipe
        assert re.fullmatch(r"\t\{\{v2_smoke\}\} [^\n;&|$`]*\n", body[1]), recipe
    # The migration export has its own setting: v2_url is used by the smoke script alone.
    assert justfile.count("{{v2_url}}") == 0

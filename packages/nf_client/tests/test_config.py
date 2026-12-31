import pytest

from nf_client.config import ClientConfig


def test_from_yaml_expands_braced_env_vars_and_keeps_bare_shell_vars(tmp_path, monkeypatch):
    monkeypatch.setenv("NF_TEL_ACCOUNT", "cis240955")
    monkeypatch.setenv("NF_TEL_REPO", "/p/repo")
    path = tmp_path / "c.yaml"
    path.write_text(
        "server_url: https://x/api\n"
        "submission:\n"
        "  mode: slurm\n"
        "  template_path: ${NF_TEL_REPO}/templates/submit_slurm.sh.j2\n"
        "  defaults:\n"
        "    account: ${NF_TEL_ACCOUNT}\n"
        "    client_env_setup: export PATH=$HOME/.local/bin:$PATH\n"
    )
    cfg = ClientConfig.from_yaml(path)
    assert str(cfg.submission.template_path) == "/p/repo/templates/submit_slurm.sh.j2"
    assert cfg.submission.defaults["account"] == "cis240955"
    assert cfg.submission.defaults["client_env_setup"] == "export PATH=$HOME/.local/bin:$PATH"


def test_from_yaml_unset_env_var_names_the_key(tmp_path, monkeypatch):
    monkeypatch.delenv("NF_TEL_ACCOUNT", raising=False)
    path = tmp_path / "c.yaml"
    path.write_text("server_url: https://x/api\nsubmission:\n  defaults:\n    account: ${NF_TEL_ACCOUNT}\n")
    with pytest.raises(ValueError, match=r"submission\.defaults\.account.*NF_TEL_ACCOUNT"):
        ClientConfig.from_yaml(path)


def test_sanitized_config_yaml_drops_token_and_defaults():
    cfg = ClientConfig(
        server_url="https://x/api",
        token="s3cret",
        submission={"mode": "slurm", "defaults": {"google_credentials": "/home/me/key.json"}},
    )
    out = cfg.sanitized_config_yaml()
    assert "s3cret" not in out
    assert "key.json" not in out
    assert "server_url" in out


def test_dispatch_workflow_id_accepts_a_comma_separated_string():
    from nf_client.config import DispatchConfig

    assert DispatchConfig(workflow_id="cmgd_humann3.9, cmgd_mpa4.2").workflow_id == ["cmgd_humann3.9", "cmgd_mpa4.2"]


def test_deployed_cluster_configs_load_and_gate_dispatch(monkeypatch):
    """The tracked config/client-*.yaml files the daemons read (#269): Alpine and
    Anvil claim humann4a2 and mpa4.2 (#307/#308); so does Bridges-2 since 2026-10-30."""
    from pathlib import Path

    for var in ("NF_OPERATOR_TOKEN", "NF_TEL_ACCOUNT", "NF_TEL_LOGS", "NF_TEL_REPO"):
        monkeypatch.setenv(var, "x")
    root = Path(__file__).resolve().parents[3] / "config"
    cfgs = {c: ClientConfig.from_yaml(root / f"client-{c}.yaml") for c in ("alpine", "anvil", "bridges2", "fasrc")}
    assert {c: cfg.cluster for c, cfg in cfgs.items()} == {c: c for c in cfgs}  # stored on runs (#559)
    # cmgd_asp2 only on Alpine: its costs are for one machine (lwaldron/humann-accel#39)
    assert cfgs["alpine"].dispatch.workflow_id == ["cmgd_humann4a2", "cmgd_mpa4.2", "cmgd_asp2", "cmgd_test"]
    assert cfgs["alpine"].submission.defaults["task_qos"] == "cpu-normal"  # tasks need a qos <= 24 h
    assert cfgs["anvil"].dispatch.workflow_id == ["cmgd_humann4a2", "cmgd_mpa4.2"]
    assert cfgs["bridges2"].dispatch.workflow_id == ["cmgd_humann4a2", "cmgd_mpa4.2"]
    assert cfgs["bridges2"].submission.max_concurrent_runs == 6
    assert cfgs["fasrc"].dispatch.workflow_id == ["cmgd_mpa4.2"]  # HUMAnN databases aren't staged there
    assert cfgs["fasrc"].submission.defaults["partition"] == "huttenhower"
    assert cfgs["fasrc"].submission.defaults["task_partition"] == "hsph,shared"


def test_event_url_defaults_to_empty():
    assert ClientConfig(server_url="https://x/api").event_url == ""
    assert ClientConfig(server_url="https://x/api", event_url="https://e/api").event_url == "https://e/api"

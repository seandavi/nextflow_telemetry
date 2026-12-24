"""A signalled daemon reports "stopped" and exits promptly (#209)."""
from __future__ import annotations

import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _Handler)
        self.beats: list[dict] = []
        self.polled = threading.Event()
        self.release = threading.Event()
        self.hang_fetch = self.hang_stop = False


class _Handler(BaseHTTPRequestHandler):
    server: _Server

    def _body(self) -> dict:
        return json.loads(self.rfile.read(int(self.headers["Content-Length"])))

    def _reply(self) -> None:
        self.send_response(204)
        self.end_headers()

    def do_PUT(self) -> None:
        beat = self._body()
        self.server.beats.append(beat)
        if beat["status"] == "stopped" and self.server.hang_stop:
            self.server.release.wait(30)
        self._reply()

    def do_POST(self) -> None:
        self._body()
        self.server.polled.set()
        if self.server.hang_fetch:
            self.server.release.wait(30)
        self._reply()

    def log_message(self, *args: object) -> None:
        pass


@pytest.fixture
def server():
    srv = _Server()
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.release.set()
    srv.shutdown()
    srv.server_close()


@pytest.fixture
def cmd(server, tmp_path) -> list[str]:
    url = f"http://127.0.0.1:{server.server_port}"
    config = tmp_path / "client.yaml"
    config.write_text(
        f"server_url: {url}\nweblog_url: {url}/telemetry\ncontinuous: true\n"
        "dispatch: {batch_size: 1, workflow_id: wf}\nsubmission: {mode: local}\n"
    )
    return [sys.executable, "-c", "from nf_client.cli import app; app()",
            "daemon", "--config", str(config), "--poll-interval", "60"]


def _stop(cmd: list[str], server: _Server, signum: int) -> tuple[int, float]:
    proc = subprocess.Popen(cmd)
    try:
        assert server.polled.wait(30)
        time.sleep(0.3)  # reach the poll sleep, unless the fetch hangs
        start = time.monotonic()
        proc.send_signal(signum)
        return proc.wait(timeout=20), time.monotonic() - start
    finally:
        proc.kill()
        proc.wait()


@pytest.mark.parametrize("hang_fetch", [False, True], ids=["sleeping", "mid-request"])
@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGHUP])
def test_signal_sends_one_stopped_heartbeat(cmd, server, signum, hang_fetch):
    server.hang_fetch = hang_fetch
    rc, _ = _stop(cmd, server, signum)
    assert rc == -signum
    assert [b["status"] for b in server.beats] == ["idle", "stopped"]
    assert server.beats[1]["agent_id"] == server.beats[0]["agent_id"]


def test_unresponsive_server_does_not_delay_exit(cmd, server):
    server.hang_stop = True
    _, seconds = _stop(cmd, server, signal.SIGTERM)
    assert server.beats[-1]["status"] == "stopped"
    assert seconds < 4.5  # 3 s limit; the heartbeat's own timeout is 5 s


def test_nohup_daemon_survives_hangup(cmd, server):
    proc = subprocess.Popen(["nohup", *cmd], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert server.polled.wait(30)
        proc.send_signal(signal.SIGHUP)
        with pytest.raises(subprocess.TimeoutExpired):
            proc.wait(timeout=1)
        assert [b["status"] for b in server.beats] == ["idle"]
    finally:
        proc.kill()
        proc.wait()


@pytest.mark.skipif(shutil.which("tmux") is None, reason="needs tmux")
def test_tmux_kill_session_sends_stopped(cmd, server, tmp_path):
    """The path scripts/deploy_clients.sh takes, with output to a file as in nf_tel_daemon.sh."""
    script = tmp_path / "daemon.sh"
    script.write_text(f"#!/bin/bash\nexec {shlex.join(cmd)} >> {shlex.quote(str(tmp_path / 'daemon.log'))} 2>&1\n")
    script.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if k != "TMUX"}
    tmux = ["tmux", "-S", str(tmp_path / "tmux.sock"), "-f", "/dev/null"]  # never the user's server
    subprocess.run([*tmux, "new-session", "-d", "-s", "nf", str(script)], check=True, env=env)
    try:
        assert server.polled.wait(30)
        time.sleep(0.3)
        subprocess.run([*tmux, "kill-session", "-t", "nf"], check=True, env=env)
        deadline = time.monotonic() + 10
        while len(server.beats) < 2 and time.monotonic() < deadline:
            time.sleep(0.05)
        assert [b["status"] for b in server.beats] == ["idle", "stopped"]
    finally:
        subprocess.run([*tmux, "kill-server"], env=env, stderr=subprocess.DEVNULL)

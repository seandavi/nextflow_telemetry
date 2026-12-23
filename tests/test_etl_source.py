"""source.py: an absent object must not look like a failed read (#327). Exit codes
are classified against a stubbed rclone, and against the real one (when installed)
talking to a local stand-in for S3."""
from __future__ import annotations

import http.server
import shutil
import subprocess
import threading

import pytest

from nextflow_telemetry.etl import source


@pytest.mark.parametrize("code, stdout, expected", [
    (0, b"data", b"data"),
    (0, b"", None),  # a missing object on a bucket remote
    (3, b"", None),  # directory not found
    (4, b"", None),  # file not found
])
def test_fetch_absent_is_none(monkeypatch, code, stdout, expected):
    monkeypatch.setattr(source.subprocess, "run",
                        lambda cmd, **kw: subprocess.CompletedProcess(cmd, code, stdout, b""))
    assert source.fetch("r2:b/p", "x") == expected
    if expected is None:
        assert source.locate("w", "v", "k") is None
        with pytest.raises(source.MissingOutput, match="r2:b/p/x: missing or empty"):
            source.require("r2:b/p", "x")


def test_failed_read_raises(monkeypatch):
    """Even with partial output, and for the MARK_COMPLETE check too."""
    monkeypatch.setattr(source.subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(
        cmd, 1, b"partial", b"Failed to cat: 403 Forbidden"))
    with pytest.raises(source.StorageError, match="exit 1: Failed to cat: 403 Forbidden") as e:
        source.fetch("r2:b/p", "x")
    assert not isinstance(e.value, source.MissingOutput)
    with pytest.raises(source.StorageError, match="403 Forbidden"):
        source.locate("cmgd_nextflow", "2.2.1", "k")  # and no fall through to the legacy base


@pytest.fixture()
def s3(monkeypatch, tmp_path):
    """An rclone ``teststore:`` remote whose server has one object, ``bucket/p/x``;
    set ``state["status"]`` to make every request fail."""
    state = {"status": 200}

    class Handler(http.server.BaseHTTPRequestHandler):
        def _reply(self, status, body=b""):
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Last-Modified", "Wed, 07 Oct 2026 00:00:00 GMT")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if state["status"] != 200:
                self._reply(state["status"])
            elif path == "/bucket/p/x":
                self._reply(200, b"data")
            elif path == "/bucket":  # rclone lists the parent of an object it found
                found = "prefix=p%2F&" in f"{query}&"
                self._reply(200, b"<ListBucketResult><Name>bucket</Name><IsTruncated>false"
                                 b"</IsTruncated>" + found * (
                                     b"<Contents><Key>p/x</Key><Size>4</Size><LastModified>"
                                     b"2026-10-07T00:00:00.000Z</LastModified></Contents>")
                                 + b"</ListBucketResult>")
            else:
                self._reply(404)

        do_HEAD = do_GET

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for k, v in {"TYPE": "s3", "PROVIDER": "Other", "ACCESS_KEY_ID": "a", "SECRET_ACCESS_KEY": "b",
                 "ENDPOINT": f"http://127.0.0.1:{server.server_port}"}.items():
        monkeypatch.setenv(f"RCLONE_CONFIG_TESTSTORE_{k}", v)
    monkeypatch.setenv("RCLONE_CONFIG", str(tmp_path / "empty.conf"))
    monkeypatch.setenv("RCLONE_LOW_LEVEL_RETRIES", "1")
    yield state
    server.shutdown()
    server.server_close()


@pytest.mark.skipif(shutil.which("rclone") is None, reason="rclone not installed")
def test_real_rclone_against_s3(s3, monkeypatch):
    assert source.fetch("teststore:bucket/p", "x") == b"data"
    assert source.fetch("teststore:bucket/p", "absent") is None
    assert source._exists("teststore:bucket/p/x") and not source._exists("teststore:bucket/p/absent")
    for status in (403, 500):
        s3["status"] = status
        with pytest.raises(source.StorageError, match=str(status)):
            source.fetch("teststore:bucket/p", "x")
        with pytest.raises(source.StorageError, match=str(status)):
            source._exists("teststore:bucket/p/x")
    monkeypatch.setenv("RCLONE_CONFIG_TESTSTORE_ENDPOINT", "http://127.0.0.1:1")  # refused
    with pytest.raises(source.StorageError):
        source.fetch("teststore:bucket/p", "x")

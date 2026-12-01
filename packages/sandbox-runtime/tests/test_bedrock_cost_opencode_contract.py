"""Opt-in comparison: OPENCODE_TEST_BINARY=/path/to/opencode pytest ... -v.

Runs the pinned real OpenCode against a loopback Bedrock ConverseStream fixture
with its bundled catalog, which does not list the models in
BEDROCK_MODELS_MISSING_FROM_CATALOG. OpenCode must price their steps from the
`cost` the sandbox runtime declares in the provider config.
"""

import json
import os
import socket
import struct
import subprocess
import threading
import time
import urllib.request
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from sandbox_runtime.model_prices import ModelPrice, TokenBuckets
from sandbox_runtime.opencode_server import BEDROCK_MODELS_MISSING_FROM_CATALOG
from tests.opencode_version import OPENCODE_VERSION

BINARY = os.environ.get("OPENCODE_TEST_BINARY")
pytestmark = pytest.mark.skipif(not BINARY, reason="set OPENCODE_TEST_BINARY for wire tests")
MODEL = "global.amazon.ergo-1.0"
# Bedrock reports uncached input separately from cache reads and writes.
USAGE = {"input": 12_000, "cache_read": 30_000, "cache_write": 4_000, "output": 900}


def event_stream_message(event_type, payload):
    """One AWS event stream frame, as ConverseStream sends it."""
    headers = b"".join(
        bytes([len(name)])
        + name.encode()
        + b"\x07"
        + struct.pack(">H", len(value))
        + value.encode()
        for name, value in (
            (":event-type", event_type),
            (":content-type", "application/json"),
            (":message-type", "event"),
        )
    )
    body = json.dumps(payload).encode()
    prelude = struct.pack(">II", 16 + len(headers) + len(body), len(headers))
    message = prelude + struct.pack(">I", zlib.crc32(prelude)) + headers + body
    return message + struct.pack(">I", zlib.crc32(message))


def converse_stream(usage):
    events = [
        ("messageStart", {"role": "assistant"}),
        ("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "OK"}}),
        ("contentBlockStop", {"contentBlockIndex": 0}),
        ("messageStop", {"stopReason": "end_turn"}),
        (
            "metadata",
            {
                "usage": {
                    "inputTokens": usage["input"],
                    "outputTokens": usage["output"],
                    "totalTokens": sum(usage.values()),
                    "cacheReadInputTokens": usage["cache_read"],
                    "cacheWriteInputTokens": usage["cache_write"],
                },
                "metrics": {"latencyMs": 1},
            },
        ),
    ]
    return b"".join(event_stream_message(name, payload) for name, payload in events)


@pytest.fixture
def opencode(tmp_path):
    pending = [USAGE]

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            # Title generation and other side requests are not priced here.
            priced = f"/model/{MODEL}/" in self.path and pending
            usage = pending.pop(0) if priced else dict.fromkeys(USAGE, 0)
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.amazon.eventstream")
            self.end_headers()
            self.wfile.write(converse_stream(usage))

    mock = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=mock.serve_forever, daemon=True)
    thread.start()
    config = {
        "provider": {
            "amazon-bedrock": {
                "options": {
                    "region": "eu-west-1",
                    "endpoint": f"http://127.0.0.1:{mock.server_port}",
                },
                "models": BEDROCK_MODELS_MISSING_FROM_CATALOG,
            }
        },
        "small_model": f"amazon-bedrock/{MODEL}",
    }
    env = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
    env.update(
        {
            "XDG_CONFIG_HOME": str(tmp_path / "config"),
            "XDG_DATA_HOME": str(tmp_path / "data"),
            "XDG_CACHE_HOME": str(tmp_path / "cache"),
            "XDG_STATE_HOME": str(tmp_path / "state"),
            "OPENCODE_CONFIG_DIR": str(tmp_path / "config/opencode"),
            # No cached catalog and no fetch: OpenCode uses its bundled snapshot.
            "OPENCODE_DISABLE_MODELS_FETCH": "1",
            "OPENCODE_CONFIG_CONTENT": json.dumps(config),
            "AWS_BEARER_TOKEN_BEDROCK": "test-only",
        }
    )
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    process = subprocess.Popen(
        [BINARY, "serve", "--hostname", "127.0.0.1", "--port", str(port)],
        cwd=tmp_path,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    def call(path, body=None, timeout_seconds=60):
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            return json.load(response)

    try:
        deadline = time.monotonic() + 30
        while True:
            try:
                call("/global/health", timeout_seconds=1)
                break
            except OSError:
                if process.poll() is not None or time.monotonic() >= deadline:
                    pytest.fail("isolated OpenCode server did not become healthy")
                time.sleep(0.1)
        yield call
    finally:
        process.terminate()
        process.wait(timeout=10)
        mock.shutdown()
        mock.server_close()
        thread.join(timeout=5)


def test_bedrock_model_missing_from_catalog_is_priced_from_config_cost(opencode):
    assert subprocess.check_output([BINARY, "--version"], text=True).strip() == OPENCODE_VERSION
    session = opencode("/session", {"title": "Bedrock pricing contract"})["id"]
    result = opencode(
        f"/session/{session}/message",
        {
            "model": {"providerID": "amazon-bedrock", "modelID": MODEL},
            "parts": [{"type": "text", "text": "Reply OK"}],
        },
    )
    assert not result["info"].get("error"), result["info"]["error"]
    steps = [
        part
        for message in opencode(f"/session/{session}/message")
        for part in message.get("parts", [])
        if part.get("type") == "step-finish"
    ]
    assert len(steps) == 1
    tokens = steps[0]["tokens"]
    buckets = TokenBuckets(
        input=tokens["input"],
        output=tokens["output"],
        reasoning=tokens["reasoning"],
        cache_read=tokens["cache"]["read"],
        cache_write=tokens["cache"]["write"],
    )
    assert buckets == TokenBuckets(
        input=USAGE["input"],
        output=USAGE["output"],
        reasoning=0,
        cache_read=USAGE["cache_read"],
        cache_write=USAGE["cache_write"],
    )
    price = ModelPrice.parse(BEDROCK_MODELS_MISSING_FROM_CATALOG[MODEL]["cost"])
    expected = float(price.cost(buckets, sum(USAGE.values()) - USAGE["output"]))
    # 12k * $1 + 30k * $0.03 + 4k * $1.25 + 900 * $3, per million tokens.
    assert expected == pytest.approx(0.0206)
    assert steps[0]["cost"] == pytest.approx(expected)

#!/usr/bin/env python3
"""Offline self-test for the local Laya HTTP service (stdlib only, no model required).

Uses an in-process stub backend ONLY to exercise the HTTP/contract/error mapping paths.
Production inference is never fabricated here: the real server defaults to
``LAYA_BACKEND=unavailable`` and only ``LAYA_BACKEND=laya`` imports the pinned package.

Run:
  python3 deploy/laya/selftest.py
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Mapping

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app  # noqa: E402
from backend import BackendError, GpuOomError, UnavailableBackend  # noqa: E402


class StubBackend:
    """Test double; never used by the real service entry point."""

    name = "stub"

    def __init__(self) -> None:
        self.mode = "normal"
        self.delay = 0.0

    @property
    def model_loaded(self) -> bool:
        return True

    def checkpoint(self) -> dict[str, Any]:
        return {"modelId": "convaiinnovations/laya", "revision": "a" * 40, "packageVersion": "1.2.3"}

    def health(self) -> dict[str, Any]:
        return {"backend": self.name, "device": "cpu", "gpuOomFallback": False}

    def infer(self, request: Mapping[str, Any]) -> dict[str, Any]:
        if self.delay:
            time.sleep(self.delay)
        if self.mode == "gpu_oom":
            raise GpuOomError("CUDA out of memory (simulated)")
        if self.mode == "abstain":
            return {"selectedDecision": None, "probabilities": None, "abstained": True, "abstentionReason": "low signal"}
        if self.mode == "invalid":
            # Valid label, but missing required predictionSet for prebus_event_screening.
            return {"selectedDecision": "screen_pass", "probabilities": {"screen_pass": 0.9, "defer": 0.1}, "predictionSet": None}
        name = request["schemaName"]
        if name == "prebus_event_screening":
            return {
                "selectedDecision": "screen_pass",
                "probabilities": {"screen_pass": 0.94, "defer": 0.06},
                "predictionSet": ["screen_pass"],
            }
        if name == "task_urgency":
            return {"selectedDecision": 3, "probabilities": {"0": 0.05, "1": 0.05, "2": 0.1, "3": 0.6, "4": 0.2}, "predictionSet": [3]}
        return {"selectedDecision": "coding", "probabilities": {"coding": 0.91, "reasoning": 0.09}, "predictionSet": ["coding"]}

    def close(self) -> None:
        return None


def _request(base: str, method: str, path: str, body: Any = None, raw: bytes | None = None) -> tuple[int, dict[str, Any]]:
    data = raw if raw is not None else (json.dumps(body).encode("utf-8") if body is not None else None)
    req = urllib.request.Request(
        base + path,
        data=data,
        method=method,
        headers={"content-type": "application/json", "x-laya-trace-id": "selftest-trace"},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


def _decide_body(schema: str, text: str = "Fix the login bug", **extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "requestId": "req-1",
        "taskId": "task-1",
        "schemaName": schema,
        "schemaVersion": "1.0.0",
        "text": text,
        "traceId": "selftest-trace",
    }
    body.update(extra)
    return body


def main() -> int:
    # 1. Config validation and the default unavailable backend.
    for bad in (
        {"LAYA_BACKEND": "laya"},
        {"LAYA_BACKEND": "laya", "LAYA_MODEL_REVISION": "main", "LAYA_PACKAGE_VERSION": "1.2.3"},
        {"LAYA_BACKEND": "laya", "LAYA_MODEL_REVISION": "a" * 40},
        {"LAYA_BACKEND": "bogus"},
        {"LAYA_BACKEND": "unavailable", "LAYA_REQUEST_TIMEOUT_SECONDS": "0"},
    ):
        try:
            app.load_config(bad)
            raise AssertionError(f"expected ConfigError for {bad!r}")
        except app.ConfigError:
            pass

    # 2. Stub-backed server: success, legacy, abstention, GPU OOM, timeout, invalid output.
    stub = StubBackend()
    stub_env = {"LAYA_BACKEND": "unavailable", "LAYA_QUIET": "1", "LAYA_REQUEST_TIMEOUT_SECONDS": "0.1"}
    server = app.create_server("127.0.0.1", 0, env=stub_env, backend=stub)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        status, health = _request(base, "GET", "/health")
        assert status == 200 and health["modelLoaded"] is True and health["status"] == "ok", health

        status, task = _request(base, "POST", "/decide", _decide_body("task_classification"))
        assert status == 200, (status, task)
        assert task["selectedDecision"] == "coding" and task["validationStatus"] == "valid", task
        assert task["authoritative"] is False and task["authorized"] is False, task
        assert task["requestId"] == "req-1" and task["traceId"] == "selftest-trace", task
        assert task["checkpoint"]["revision"] == "a" * 40, task
        assert task["predictionSet"] == ["coding"] and task["probabilities"]["coding"] == 0.91, task

        status, urgency = _request(base, "POST", "/decide", _decide_body("task_urgency", "Production is down"))
        assert status == 200 and urgency["selectedDecision"] == 3 and urgency["predictionSet"] == [3], urgency

        status, prebus = _request(base, "POST", "/decide", _decide_body("prebus_event_screening", "event text"))
        assert status == 200 and prebus["selectedDecision"] == "screen_pass", prebus
        assert prebus["predictionSet"] == ["screen_pass"], prebus

        # Versioned request to /classify returns the versioned contract shape.
        status, prebus2 = _request(base, "POST", "/classify", _decide_body("prebus_event_screening", "event text"))
        assert status == 200 and prebus2["schemaName"] == "prebus_event_screening" and "selectedDecision" in prebus2, prebus2

        # Legacy request to /classify returns the legacy pre-bus shape.
        legacy_body = {
            "aggregateType": "task",
            "aggregateId": "T-1",
            "eventType": "task.x",
            "correlationId": "c1",
            "text": "payload text",
            "payload": {},
        }
        status, legacy = _request(base, "POST", "/classify", legacy_body)
        assert status == 200 and legacy["allowed"] is True, legacy
        assert legacy["intent"] == "laya_screened" and legacy["entities"] == ["screen_pass"], legacy
        assert legacy["confidence"] == 0.94 and legacy["traceId"] == "selftest-trace", legacy

        stub.mode = "abstain"
        status, abstained = _request(base, "POST", "/decide", _decide_body("task_classification"))
        assert status == 200, abstained
        assert abstained["validationStatus"] == "abstained" and abstained["selectedDecision"] is None, abstained
        assert abstained["abstention"]["abstained"] is True and abstained["abstention"]["reason"] == "low signal", abstained

        stub.mode = "gpu_oom"
        status, oom = _request(base, "POST", "/decide", _decide_body("task_classification"))
        assert status == 503 and oom["error"]["code"] == "gpu_oom", (status, oom)

        stub.mode = "invalid"
        status, invalid = _request(base, "POST", "/decide", _decide_body("prebus_event_screening", "event text"))
        assert status == 502 and invalid["error"]["code"] == "invalid_output", (status, invalid)

        stub.mode = "normal"
        stub.delay = 0.35
        status, timed_out = _request(base, "POST", "/decide", _decide_body("task_classification"))
        assert status == 504 and timed_out["error"]["code"] == "timeout", (status, timed_out)
        stub.delay = 0.0

        # Request validation failures (400s).
        status, body = _request(base, "POST", "/decide", raw=b"{not json")
        assert status == 400 and body["error"]["code"] == "malformed_request", (status, body)
        status, body = _request(base, "POST", "/decide", _decide_body("unknown_schema"))
        assert status == 400 and body["error"]["code"] == "invalid_schema", (status, body)
        status, body = _request(base, "POST", "/decide", _decide_body("task_classification", schemaVersion="2.0.0"))
        assert status == 400 and body["error"]["code"] == "invalid_schema", (status, body)
        status, body = _request(base, "POST", "/decide", _decide_body("task_classification", text="  "))
        assert status == 400 and body["error"]["code"] == "unsupported_input", (status, body)
        status, body = _request(base, "POST", "/decide", {"schemaName": "task_classification"})
        assert status == 400 and body["error"]["code"] == "malformed_request", (status, body)

        # 3. Unavailable backend returns 503 model_not_loaded for both endpoints.
        unavailable = app.create_server(
            "127.0.0.1", 0, env={"LAYA_BACKEND": "unavailable", "LAYA_QUIET": "1"}, backend=UnavailableBackend()
        )
        uport = unavailable.server_address[1]
        uthread = threading.Thread(target=unavailable.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        uthread.start()
        try:
            ubase = f"http://127.0.0.1:{uport}"
            status, health = _request(ubase, "GET", "/health")
            assert status == 200 and health["modelLoaded"] is False and health["status"] == "model_not_loaded", health
            status, error = _request(ubase, "POST", "/decide", _decide_body("task_classification"))
            assert status == 503 and error["error"]["code"] == "model_not_loaded", (status, error)
            status, error = _request(ubase, "POST", "/classify", legacy_body)
            assert status == 503 and error["error"]["code"] == "model_not_loaded", (status, error)
        finally:
            unavailable.shutdown()
            uthread.join(3)
            unavailable.server_close()
            unavailable.state.close()
    finally:
        server.shutdown()
        thread.join(3)
        server.server_close()
        server.state.close()

    # 4. Signature check for signal handler installation (graceful shutdown path).
    assert callable(app.install_signal_handlers)
    assert BackendError("x", "y").http_status == 500
    print("laya selftest ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

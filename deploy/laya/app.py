#!/usr/bin/env python3
"""Local Laya decision HTTP service (stdlib only; Python 3.10+).

Endpoints:
  GET  /health   -> service, backend and pinned checkpoint status
  POST /decide   -> versioned decision contract (advisory response only)
  POST /classify -> accepts either the versioned request or the legacy pre-bus shape

Run:
  LAYA_BACKEND=unavailable python3 deploy/laya/app.py

The default ``unavailable`` backend answers every decision with HTTP 503
``model_not_loaded``. Real inference is only served by ``LAYA_BACKEND=laya`` with a
pinned package version and model revision; no inference output is ever fabricated.
"""
from __future__ import annotations

import json
import os
import signal
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Mapping

# Allow both `python deploy/laya/app.py` and package-style imports in tests.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from backend import (  # noqa: E402
    BackendError,
    ConfigError,
    LayaBackend,
    ModelNotLoadedError,
    create_backend,
    load_config,
    LayaConfig,
)
from contracts import (  # noqa: E402
    SCHEMA_VERSION,
    ContractError,
    build_decision_response,
    build_legacy_classify_response,
    validate_request,
)

MAX_BODY_BYTES = 1024 * 1024
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8090


class ServiceState:
    def __init__(self, config: LayaConfig, backend: LayaBackend, max_workers: int = 1) -> None:
        self.config = config
        self.backend = backend
        self.started_at = time.monotonic()
        self._executor = ThreadPoolExecutor(max_workers=max(1, max_workers), thread_name_prefix="laya-infer")

    def _infer(self, request: Mapping[str, Any]) -> tuple[dict[str, Any] | None, float]:
        if not self.backend.model_loaded:
            raise ModelNotLoadedError()
        started = time.perf_counter()
        future = self._executor.submit(self.backend.infer, request)
        try:
            inference = future.result(timeout=self.config.request_timeout_seconds)
        except FuturesTimeoutError as exc:
            future.cancel()
            raise ContractError(
                "timeout",
                f"Laya inference exceeded {self.config.request_timeout_seconds} seconds",
                504,
            ) from exc
        duration_ms = (time.perf_counter() - started) * 1000.0
        return inference, duration_ms

    def decide(self, body: Any, trace_header: str | None = None) -> dict[str, Any]:
        request = validate_request(body)
        if not request.get("traceId") and trace_header and trace_header.strip():
            request["traceId"] = trace_header.strip()[:200]
        inference, duration_ms = self._infer(request)
        return build_decision_response(request, inference or {}, self.backend.checkpoint(), duration_ms)

    def classify(self, body: Any, trace_header: str | None = None) -> dict[str, Any]:
        if not isinstance(body, dict):
            raise ContractError("malformed_request", "Request body must be a JSON object")
        if "schemaName" in body or "schemaVersion" in body:
            return self.decide(body, trace_header)
        return self._classify_legacy(body, trace_header)

    def _classify_legacy(self, body: Mapping[str, Any], trace_header: str | None) -> dict[str, Any]:
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            payload = body.get("payload")
            try:
                text = json.dumps(payload if payload is not None else body, ensure_ascii=False)
            except (TypeError, ValueError):
                text = str(body.get("eventType") or "{}")
        request = {
            "requestId": f"legacy-{uuid.uuid4().hex}",
            "taskId": str(body.get("aggregateId") or "legacy-event")[:200],
            "schemaName": "prebus_event_screening",
            "schemaVersion": SCHEMA_VERSION,
            "text": text,
            "payload": {"legacy": {k: v for k, v in body.items() if k != "text"}},
        }
        if isinstance(body.get("correlationId"), str) and body["correlationId"].strip():
            request["correlationId"] = body["correlationId"].strip()[:200]
        if trace_header and trace_header.strip():
            request["traceId"] = trace_header.strip()[:200]
        normalized = validate_request(request)
        inference, duration_ms = self._infer(normalized)
        response = build_decision_response(normalized, inference or {}, self.backend.checkpoint(), duration_ms)
        return build_legacy_classify_response(response)

    def health(self) -> dict[str, Any]:
        backend_health = self.backend.health()
        loaded = bool(self.backend.model_loaded)
        return {
            "status": "ok" if loaded else "model_not_loaded",
            "service": "laya",
            "contractVersion": SCHEMA_VERSION,
            "uptimeMs": int((time.monotonic() - self.started_at) * 1000),
            **backend_health,
            "modelLoaded": loaded,
        }

    def close(self) -> None:
        try:
            self._executor.shutdown(wait=False, cancel_futures=True)
        finally:
            self.backend.close()


class LayaHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    state: ServiceState


def _quiet_logs() -> bool:
    return (os.environ.get("LAYA_QUIET") or "").strip() == "1"


class LayaRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 15
    server_version = "SentinelLaya/1.0"
    server: LayaHTTPServer

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        if not _quiet_logs():
            sys.stderr.write(f"[laya] {self.address_string()} {fmt % args}\n")

    def _send_json(self, status: int, payload: Mapping[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_error(self, status: int, code: str, message: str) -> None:
        self._send_json(status, {"error": {"code": code, "message": message}})

    def _read_json_body(self) -> Any:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ContractError("malformed_request", "Content-Length header is required", 411)
        try:
            length = int(raw_length)
        except ValueError as exc:
            raise ContractError("malformed_request", "Invalid Content-Length header") from exc
        if length < 0:
            raise ContractError("malformed_request", "Invalid Content-Length header")
        if length > MAX_BODY_BYTES:
            raise ContractError("malformed_request", f"Request body exceeds {MAX_BODY_BYTES} bytes", 413)
        raw = self.rfile.read(length) if length else b""
        try:
            return json.loads(raw.decode("utf-8") if raw else "null")
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ContractError("malformed_request", f"Request body is not valid JSON: {exc}") from exc

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._send_json(200, self.server.state.health())
            return
        self._send_error(404, "not_found", f"Unknown GET path '{path}'")

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path not in ("/decide", "/classify"):
            self._send_error(404, "not_found", f"Unknown POST path '{path}'")
            return
        try:
            body = self._read_json_body()
            trace_header = self.headers.get("x-laya-trace-id")
            if path == "/decide":
                payload = self.server.state.decide(body, trace_header)
            else:
                payload = self.server.state.classify(body, trace_header)
            self._send_json(200, payload)
        except ContractError as exc:
            self._send_error(exc.http_status, exc.code, exc.message)
        except BackendError as exc:
            self._send_error(exc.http_status, exc.code, exc.message)
        except Exception as exc:  # pragma: no cover - defensive boundary
            self.log_message("unhandled error: %s: %s", type(exc).__name__, exc)
            self._send_error(500, "service_unavailable", "Internal Laya service error")


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    env: Mapping[str, str] | None = None,
    backend: LayaBackend | None = None,
    max_workers: int | None = None,
) -> LayaHTTPServer:
    """Builds a configured server. Raises ConfigError when pinned config is invalid."""
    config = load_config(env)
    resolved_backend = backend if backend is not None else create_backend(config, env)
    workers = max_workers
    if workers is None:
        try:
            workers = int((env or os.environ).get("LAYA_MAX_WORKERS") or "1")
        except ValueError:
            workers = 1
    server = LayaHTTPServer((host, port), LayaRequestHandler)
    server.state = ServiceState(config, resolved_backend, max_workers=workers)
    return server


def install_signal_handlers(server: LayaHTTPServer) -> threading.Event:
    """Graceful SIGTERM/SIGINT shutdown: stops accepting requests and closes resources."""
    stopping = threading.Event()

    def _handle(signum: int, _frame: Any) -> None:
        if stopping.is_set():
            return
        stopping.set()
        sys.stderr.write(f"[laya] received signal {signum}; shutting down gracefully\n")
        threading.Thread(target=server.shutdown, name="laya-shutdown", daemon=True).start()

    signal.signal(signal.SIGTERM, _handle)
    signal.signal(signal.SIGINT, _handle)
    return stopping


def main() -> int:
    host = (os.environ.get("LAYA_HOST") or DEFAULT_HOST).strip() or DEFAULT_HOST
    try:
        port = int((os.environ.get("LAYA_PORT") or str(DEFAULT_PORT)).strip())
    except ValueError:
        sys.stderr.write("[laya] LAYA_PORT must be an integer\n")
        return 2
    try:
        server = create_server(host, port)
    except ConfigError as exc:
        sys.stderr.write(f"[laya] configuration error: {exc}\n")
        return 2
    except OSError as exc:
        sys.stderr.write(f"[laya] failed to bind {host}:{port}: {exc}\n")
        return 1

    install_signal_handlers(server)
    health = server.state.health()
    sys.stderr.write(
        f"[laya] listening on http://{host}:{port} backend={health.get('backend')} modelLoaded={health.get('modelLoaded')}\n"
    )
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        server.state.close()
        sys.stderr.write("[laya] stopped\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

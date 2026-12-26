# Local Laya Decision Service (Wave 4, Phase 2)

A small, loopback-oriented HTTP service (Python 3.10+, standard library only) that exposes
versioned, **advisory-only** Laya decisions to Sentinel. A model answer is never an
authorization: every response carries `authoritative: false` and `authorized: false`.

The service never fabricates inference. Its default backend, `LAYA_BACKEND=unavailable`,
answers every decision with `503 model_not_loaded`.

## Files

| File | Purpose |
| --- | --- |
| `app.py` | HTTP server: `GET /health`, `POST /decide`, `POST /classify`; SIGTERM/SIGINT graceful shutdown; request timeout enforcement. |
| `contracts.py` | Schema registry (v1.0.0), request validation, response construction and validation. Mirrors `src/core/laya/decision_contract.ts`. |
| `backend.py` | Backend abstraction: `unavailable` (default, safe) and `laya` (pinned package import + real inference only, CPU fallback after GPU OOM). |
| `selftest.py` | Offline self-test with an in-process stub backend (test-only) exercising success, legacy, abstention, GPU OOM, timeout, invalid-output and 503 paths. Run `python3 deploy/laya/selftest.py`. |
| `requirements.txt` | Exact pins for the reference real-backend runtime. |
| `setup_laya.sh` | Creates `deploy/laya/.venv`, installs exact pins + pinned Laya package (`--no-deps` + `pip check`), writes `.env.laya`. |
| `laya.service` | Optional minimal systemd unit (run as unprivileged user, environment from `/etc/sentinel/laya.env`). |

## Endpoints

### `GET /health`

```json
{
  "status": "model_not_loaded",
  "service": "laya",
  "contractVersion": "1.0.0",
  "uptimeMs": 12,
  "backend": "unavailable",
  "modelLoaded": false,
  "device": null,
  "reason": "LAYA_BACKEND=unavailable (no model loaded)",
  "gpuOomFallback": false
}
```

With `LAYA_BACKEND=laya` it also reports `modelId`, `modelRevision`, `packageVersion`, and
`device` (`cuda` or `cpu`). `gpuOomFallback: true` means a CUDA OOM triggered the one-time
CPU reload/retry path.

### `POST /decide`

Request (versioned contract; unknown fields are tolerated but required fields are enforced):

```json
{
  "requestId": "req-1",
  "taskId": "task-1",
  "schemaName": "task_classification",
  "schemaVersion": "1.0.0",
  "text": "Fix the login bug",
  "traceId": "optional-trace-id",
  "correlationId": "optional",
  "payload": {},
  "context": {}
}
```

Registered schemas (`schemaVersion` must be `1.0.0`):

- `task_classification` — `reasoning`, `coding`, `research`, `monitoring`, `maintenance`, `communication`, `background processing`, `human review`
- `task_urgency` — `0` (No urgency) .. `4` (Critical)
- `execution_complexity` — `simple`, `moderate`, `complex`, `unknown`
- `routing_recommendation` — `deterministic handler`, `Laya-assisted workflow`, `Gemma`, `Qwen`, `multi-agent workflow`, `human review`
- `escalation_requirement` — `proceed to policy validation`, `request more information`, `escalate to a reasoning model`, `request human review`
- `prebus_event_screening` — `screen_pass`, `defer` (used by the pre-bus filter; requires `probabilities` and a non-empty `predictionSet`)

Response (HTTP 200):

```json
{
  "requestId": "req-1",
  "taskId": "task-1",
  "schemaName": "task_classification",
  "schemaVersion": "1.0.0",
  "selectedDecision": "coding",
  "probabilities": { "coding": 0.91, "reasoning": 0.09 },
  "abstention": { "abstained": false },
  "predictionSet": ["coding"],
  "checkpoint": { "modelId": "convaiinnovations/laya", "revision": "<pinned sha>", "packageVersion": "1.2.3" },
  "inferenceDurationMs": 18.4,
  "timestamp": "2026-01-01T00:00:00.000Z",
  "validationStatus": "valid",
  "authoritative": false,
  "authorized": false
}
```

Error shape (always structured):

```json
{ "error": { "code": "model_not_loaded", "message": "Laya model is not loaded ..." } }
```

| Situation | HTTP | `error.code` |
| --- | --- | --- |
| Backend unavailable / model not loaded | 503 | `model_not_loaded` |
| Unknown schema or wrong `schemaVersion` | 400 | `invalid_schema` |
| Missing/invalid request fields or body | 400 | `malformed_request` |
| Empty or oversized `text` | 400 | `unsupported_input` |
| Invalid backend output (missing required distribution/prediction set, bad label) | 502 | `invalid_output` (or `unknown_category` for unknown labels) |
| Inference exceeded `LAYA_REQUEST_TIMEOUT_SECONDS` (default 10s) | 504 | `timeout` |
| GPU OOM with failed CPU fallback | 503 | `gpu_oom` |

### `POST /classify` (legacy pre-bus compatibility)

- A body containing `schemaName` is handled exactly like `/decide` and returns the versioned contract response.
  This is what the upgraded Sentinel pre-bus Laya filter sends.
- A legacy body (`aggregateType`, `aggregateId`, `eventType`, `correlationId`, `untrusted`, `payload`, `text`)
  is screened through the `prebus_event_screening` schema and mapped to the legacy shape:
  `{ "allowed": boolean, "intent": string, "entities": string[], "confidence"?: number, "reason"?: string, "traceId"?: string }`.
  With `LAYA_BACKEND=unavailable` it returns `503 model_not_loaded`, so Sentinel fails closed.

## Backend contract (`LAYA_BACKEND=laya`)

Startup fails fast (exit code 2, no silent fallback to fake output) unless:

- `LAYA_BACKEND=laya` (default is `unavailable`),
- `LAYA_MODEL_ID` (defaults to `convaiinnovations/laya` when entirely unset; if present it must be non-empty),
- `LAYA_MODEL_REVISION` is a concrete pinned commit SHA (7-64 hex characters; `main`/tags/placeholders rejected),
- `LAYA_PACKAGE_VERSION` is a concrete version and the installed `LAYA_PACKAGE_NAME` (default `convaiinnovations-laya`) dist metadata matches it exactly,
- the module `LAYA_PY_MODULE` (default `laya`) imports and exposes `load_pinned_model(model_id, revision=..., device=...)` returning a model with `predict(text, *, schema, allowed_values, payload, context)`.

`predict` returns a mapping with `selectedDecision` and optionally `probabilities`, `predictionSet`,
`abstained`, `abstentionReason`, `ambiguous`, `ambiguityReason` — or one of the schema's allowed decision values.
If the pinned package exposes a different API, point `LAYA_PY_MODULE` at a thin wrapper module around the
pinned package that implements this contract. The service has no fallback that invents outputs.

GPU OOM handling: on a CUDA OOM during inference the service clears the CUDA cache (when `torch` is importable),
reloads the pinned model on CPU, retries the same request once, and records `gpuOomFallback: true`. If the CPU
retry also fails, it returns the structured `gpu_oom` error. Set `LAYA_DEVICE=cpu` to avoid GPU use entirely.

Environment summary: `LAYA_BACKEND` (`unavailable|laya`), `LAYA_HOST` (default `127.0.0.1`),
`LAYA_PORT` (default `8090`), `LAYA_MODEL_ID`, `LAYA_MODEL_REVISION`, `LAYA_PACKAGE_VERSION`,
`LAYA_PACKAGE_NAME`, `LAYA_PY_MODULE`, `LAYA_DEVICE` (`auto|cpu|cuda`), `LAYA_REQUEST_TIMEOUT_SECONDS` (default 10),
`LAYA_MAX_WORKERS` (default 1), `LAYA_QUIET=1` (suppress request logs).

## L4 commands and acceptance checks

### L4-A — Unavailable backend smoke (no pip installs needed; Python 3.10+)

```bash
cd Sentinel
python3 -m py_compile deploy/laya/*.py
LAYA_BACKEND=unavailable LAYA_PORT=8090 python3 deploy/laya/app.py &
PID=$!
sleep 0.5
curl -s http://127.0.0.1:8090/health
curl -s -i -X POST http://127.0.0.1:8090/decide \
  -H 'content-type: application/json' \
  -d '{"requestId":"req-1","taskId":"task-1","schemaName":"task_classification","schemaVersion":"1.0.0","text":"Fix the login bug"}'
curl -s -i -X POST http://127.0.0.1:8090/decide \
  -H 'content-type: application/json' -d '{invalid json'
curl -s -i -X POST http://127.0.0.1:8090/decide \
  -H 'content-type: application/json' \
  -d '{"requestId":"req-2","taskId":"task-1","schemaName":"not_a_schema","schemaVersion":"1.0.0","text":"x"}'
kill -TERM $PID
wait $PID; echo "exit=$?"
```

Acceptance:

- `py_compile` exits 0.
- `/health` is HTTP 200 with `"backend":"unavailable"` and `"modelLoaded":false`.
- `/decide` returns HTTP 503 with `{"error":{"code":"model_not_loaded",...}}`.
- Invalid JSON returns HTTP 400 with `error.code == "malformed_request"`.
- Unknown schema returns HTTP 400 with `error.code == "invalid_schema"`.
- `kill -TERM` stops the process gracefully (exit status 0, `[laya] stopped` logged) within a few seconds.
- With `curl` against a versioned prebus request on `/classify`, the service returns the same versioned contract shape.

### L4-B — Pinned real backend (requires network/GPU host + concrete pins)

```bash
cd Sentinel
export LAYA_MODEL_ID=convaiinnovations/laya
export LAYA_MODEL_REVISION=<40-char-pinned-commit-sha>
export LAYA_PACKAGE_VERSION=<pinned-laya-package-version>
bash deploy/laya/setup_laya.sh
set -a; source deploy/laya/.env.laya; set +a
deploy/laya/.venv/bin/python deploy/laya/app.py &
PID=$!
sleep 2
curl -s http://127.0.0.1:8090/health
curl -s -X POST http://127.0.0.1:8090/decide \
  -H 'content-type: application/json' \
  -d '{"requestId":"req-1","taskId":"task-1","schemaName":"task_classification","schemaVersion":"1.0.0","text":"Fix the login bug"}'
kill -TERM $PID; wait $PID
```

Acceptance:

- `setup_laya.sh` fails immediately if `LAYA_MODEL_REVISION` or `LAYA_PACKAGE_VERSION` is unset or not pinned.
- `python -m pip check` passes; `importlib.metadata.version(LAYA_PACKAGE_NAME) == LAYA_PACKAGE_VERSION`.
- `/health` shows `modelLoaded: true`, `backend: "laya"`, and the exact pinned `modelRevision`.
- `/decide` returns HTTP 200 with `checkpoint.revision == LAYA_MODEL_REVISION`, `authoritative: false`, `authorized: false`, and a valid `validationStatus`.
- Unsetting a pin and restarting exits with code 2 and a `[laya] configuration error:` message (no silent default/upgrade).
- A simulated CUDA OOM results in either a successful response with `/health` showing `gpuOomFallback: true` or HTTP 503 `{"error":{"code":"gpu_oom",...}}`.

### L4-C — Sentinel wiring

```bash
# Versioned decision adapter (off by default; loopback endpoint only unless allowRemote is set)
export PIPELINE_LAYA_DECIDE_ENABLED=1
export PIPELINE_LAYA_DECIDE_URL=http://127.0.0.1:8090/decide

# Shadow mode (never changes production decisions; requires >= 1,000 shadow decisions before CI may pass)
export PIPELINE_LAYA_SHADOW=1
pnpm tsx scripts/laya_shadow_eval.ts --ci

# Baseline report from existing telemetry (writes .pipeline/laya/baseline.{json,md})
pnpm tsx scripts/laya_baseline.ts
```

Acceptance: shadow eval reads `test/fixtures/laya_shadow_eval.jsonl`, reports learned metrics, and with the
tiny fixture explicitly reports `insufficientSamplesForCi: true` (exit code 2 under `--ci`) instead of claiming a
pass. Agreement with the existing mechanism is **not** proof of correctness.

## Honest limitations

- `LAYA_MODEL_REVISION` in examples is a placeholder; no real commit SHA or package version is invented here.
- The `laya` backend targets the documented adapter surface (`load_pinned_model` / `predict`). The pinned package
  may need a thin wrapper module (`LAYA_PY_MODULE`) and compatible exact runtime pins in `requirements.txt`.
- The reference pins in `requirements.txt` are a sensible starting point for Python 3.10+; if the pinned Laya
  release requires different exact versions, adjust the pins deliberately (never use floating ranges).
- Legacy `/classify` confidence is forwarded only when the backend supplies probabilities; missing confidence is
  not invented, and Sentinel's pre-bus filter treats versioned contract responses without confidence as fail-closed.
- The service has no authentication layer and binds to `127.0.0.1` by default; do not expose it publicly.

"""Versioned Laya decision contracts for the local Python service.

Mirrors ``src/core/laya/decision_contract.ts`` (schema version 1.0.0). Responses are
always ``authoritative: false`` and ``authorized: false``: a model answer is advisory
and is never an authorization to act.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Mapping

SCHEMA_VERSION = "1.0.0"
MAX_TEXT_CHARS = 16_000

SCHEMAS: dict[str, dict[str, Any]] = {
    "task_classification": {
        "values": [
            "reasoning",
            "coding",
            "research",
            "monitoring",
            "maintenance",
            "communication",
            "background processing",
            "human review",
        ],
        "requiredPredictionSet": False,
        "requiresDistribution": False,
    },
    "task_urgency": {
        "values": [0, 1, 2, 3, 4],
        "requiredPredictionSet": False,
        "requiresDistribution": False,
    },
    "execution_complexity": {
        "values": ["simple", "moderate", "complex", "unknown"],
        "requiredPredictionSet": False,
        "requiresDistribution": False,
    },
    "routing_recommendation": {
        "values": [
            "deterministic handler",
            "Laya-assisted workflow",
            "Gemma",
            "Qwen",
            "multi-agent workflow",
            "human review",
        ],
        "requiredPredictionSet": False,
        "requiresDistribution": False,
    },
    "escalation_requirement": {
        "values": [
            "proceed to policy validation",
            "request more information",
            "escalate to a reasoning model",
            "request human review",
        ],
        "requiredPredictionSet": False,
        "requiresDistribution": False,
    },
    "prebus_event_screening": {
        "values": ["screen_pass", "defer"],
        "requiredPredictionSet": True,
        "requiresDistribution": True,
    },
}


class ContractError(Exception):
    """Structured service error with an HTTP status and adapter-compatible code."""

    def __init__(self, code: str, message: str, http_status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _allowed_values(name: str) -> list[Any]:
    return SCHEMAS[name]["values"]


def normalize_decision_value(name: str, value: Any) -> Any:
    """Validates a decision value against the schema and coerces numeric strings for urgency."""
    allowed = _allowed_values(name)
    if any(isinstance(v, int) for v in allowed) and isinstance(value, str):
        try:
            candidate = int(value.strip())
        except ValueError:
            candidate = value
        if candidate in allowed and not isinstance(candidate, bool):
            return candidate
    if isinstance(value, bool):
        raise ContractError("unknown_category", f"Unknown decision value {value!r} for {name}")
    if value not in allowed:
        raise ContractError("unknown_category", f"Unknown decision value {value!r} for {name}")
    return value


def validate_request(raw: Any) -> dict[str, Any]:
    """Validates a versioned decision request. Raises ContractError (HTTP 400)."""
    if not isinstance(raw, dict):
        raise ContractError("malformed_request", "Request body must be a JSON object")
    for field in ("requestId", "taskId", "schemaName", "schemaVersion"):
        value = raw.get(field)
        if not isinstance(value, str) or not value.strip():
            raise ContractError("malformed_request", f"Field '{field}' must be a non-empty string")
        if len(value) > 200:
            raise ContractError("malformed_request", f"Field '{field}' exceeds 200 characters")
    text = raw.get("text")
    if not isinstance(text, str):
        raise ContractError("malformed_request", "Field 'text' must be a string")
    text = text.strip()
    if not text:
        raise ContractError("unsupported_input", "Field 'text' is empty")
    if len(text) > MAX_TEXT_CHARS:
        raise ContractError("unsupported_input", f"Field 'text' exceeds {MAX_TEXT_CHARS} characters")

    schema_name = raw["schemaName"]
    if schema_name not in SCHEMAS:
        raise ContractError("invalid_schema", f"Unknown decision schema '{schema_name}'")
    if raw["schemaVersion"] != SCHEMA_VERSION:
        raise ContractError(
            "invalid_schema",
            f"Unsupported schema version '{raw['schemaVersion']}' for {schema_name} (expected {SCHEMA_VERSION})",
        )
    normalized = dict(raw)
    normalized["text"] = text
    optional_strings = ("traceId", "correlationId", "timestamp")
    for field in optional_strings:
        value = normalized.get(field)
        if value is not None and (not isinstance(value, str) or len(value) > 200):
            raise ContractError("malformed_request", f"Field '{field}' must be a string of at most 200 characters")
    for field in ("payload", "context"):
        value = normalized.get(field)
        if value is not None and not isinstance(value, dict):
            raise ContractError("malformed_request", f"Field '{field}' must be a JSON object when present")
    return normalized


def _validate_probabilities(name: str, probabilities: Any, selected: Any) -> dict[str, float] | None:
    if probabilities is None:
        if SCHEMAS[name]["requiresDistribution"] and selected is not None:
            raise ContractError("invalid_output", f"{name} requires a probability distribution", 502)
        return None
    if not isinstance(probabilities, dict):
        raise ContractError("invalid_output", "probabilities must be an object or null", 502)
    allowed_keys = {str(value) for value in _allowed_values(name)}
    cleaned: dict[str, float] = {}
    for key, value in probabilities.items():
        if not isinstance(key, str) or key not in allowed_keys:
            raise ContractError("unknown_category", f"Unknown probability label {key!r} for {name}", 502)
        if not _is_number(value) or float(value) < 0.0 or float(value) > 1.0:
            raise ContractError("invalid_output", f"Probability for {key!r} must be in [0, 1]", 502)
        cleaned[key] = float(value)
    if selected is not None and str(selected) not in cleaned:
        raise ContractError("invalid_output", "Probability distribution does not include the selected decision", 502)
    return cleaned


def _validate_prediction_set(name: str, prediction_set: Any, selected: Any) -> list[Any] | None:
    if prediction_set is None:
        if SCHEMAS[name]["requiredPredictionSet"]:
            raise ContractError("invalid_output", f"{name} requires a non-empty predictionSet", 502)
        return None
    if not isinstance(prediction_set, list):
        raise ContractError("invalid_output", "predictionSet must be an array or null", 502)
    if len(prediction_set) == 0:
        if SCHEMAS[name]["requiredPredictionSet"]:
            raise ContractError("invalid_output", f"{name} requires a non-empty predictionSet", 502)
        return []
    normalized = [normalize_decision_value(name, value) for value in prediction_set]
    if selected is not None and selected not in normalized:
        raise ContractError("invalid_output", "predictionSet does not contain the selected decision", 502)
    return normalized


def build_decision_response(
    request: Mapping[str, Any],
    inference: Mapping[str, Any],
    checkpoint: Mapping[str, Any],
    inference_duration_ms: float,
) -> dict[str, Any]:
    """Builds and validates a versioned contract response from backend inference output."""
    name = request["schemaName"]
    if name not in SCHEMAS:
        raise ContractError("invalid_schema", f"Unknown decision schema '{name}'")

    abstained = bool(inference.get("abstained", False))
    ambiguous = bool(inference.get("ambiguous", False))
    raw_selected = inference.get("selectedDecision")
    if abstained:
        selected: Any = None
    elif raw_selected is None:
        raise ContractError("invalid_output", "Backend returned no selected decision without abstaining", 502)
    else:
        selected = normalize_decision_value(name, raw_selected)

    probabilities = _validate_probabilities(name, inference.get("probabilities"), selected)
    prediction_set = _validate_prediction_set(name, inference.get("predictionSet"), selected)
    if abstained:
        status = "abstained"
    elif ambiguous or (prediction_set is not None and len(prediction_set) > 1):
        status = "ambiguous"
    else:
        status = "valid"

    abstention_reason = inference.get("abstentionReason")
    ambiguity_reason = inference.get("ambiguityReason")
    response: dict[str, Any] = {
        "requestId": request["requestId"],
        "taskId": request["taskId"],
        "schemaName": name,
        "schemaVersion": SCHEMA_VERSION,
        "selectedDecision": selected,
        "probabilities": probabilities,
        "abstention": {
            "abstained": abstained,
            **({"reason": str(abstention_reason)[:500]} if abstention_reason else {}),
        },
        "predictionSet": prediction_set,
        "checkpoint": {
            "modelId": str(checkpoint.get("modelId", "unloaded")),
            "revision": str(checkpoint.get("revision", "unloaded")),
            **({"packageVersion": str(checkpoint["packageVersion"])} if checkpoint.get("packageVersion") else {}),
        },
        "inferenceDurationMs": max(0.0, round(float(inference_duration_ms), 2)),
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "validationStatus": status,
        "authoritative": False,
        "authorized": False,
    }
    if ambiguous or ambiguity_reason:
        response["ambiguity"] = {
            "ambiguous": ambiguous,
            **({"reason": str(ambiguity_reason)[:500]} if ambiguity_reason else {}),
        }
    if request.get("traceId"):
        response["traceId"] = request["traceId"]
    return response


def build_legacy_classify_response(response: Mapping[str, Any]) -> dict[str, Any]:
    """Maps a versioned prebus screening response to the legacy `/classify` shape."""
    allowed = response.get("selectedDecision") == "screen_pass" and response.get("validationStatus") == "valid"
    probabilities = response.get("probabilities") or {}
    confidence = probabilities.get("screen_pass") if isinstance(probabilities, dict) else None
    result: dict[str, Any] = {
        "allowed": allowed,
        "intent": "laya_screened" if allowed else "laya_deferred",
        "entities": [str(value) for value in (response.get("predictionSet") or [])],
    }
    if isinstance(confidence, (int, float)):
        result["confidence"] = float(confidence)
    if not allowed:
        reason = None
        abstention = response.get("abstention") or {}
        if isinstance(abstention, dict):
            reason = abstention.get("reason")
        result["reason"] = str(reason or response.get("validationStatus") or "deferred by Laya screening")
    if response.get("traceId"):
        result["traceId"] = response["traceId"]
    return result

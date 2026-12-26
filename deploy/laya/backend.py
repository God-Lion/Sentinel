"""Backend abstraction for the local Laya service.

Only two backends exist, and neither fabricates inference:

* ``unavailable`` (default): reports ``model_not_loaded`` (HTTP 503) for every decision.
* ``laya``: imports the pinned package declared by ``LAYA_PACKAGE_NAME`` /
  ``LAYA_PACKAGE_VERSION``, verifies the installed version, and loads the model at the
  exact ``LAYA_MODEL_REVISION``. If anything required is missing or the pinned package
  does not expose the documented loader/adapter API, startup fails fast.
"""
from __future__ import annotations

import importlib
import importlib.metadata as importlib_metadata
import os
import re
import time
from dataclasses import dataclass
from typing import Any, Mapping, Protocol

DEFAULT_MODEL_ID = "convaiinnovations/laya"
DEFAULT_PY_MODULE = "laya"
DEFAULT_PACKAGE_NAME = "convaiinnovations-laya"
PINNED_REVISION_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")


class ConfigError(RuntimeError):
    """Raised at startup when required pins/configuration are missing or invalid."""


class BackendError(Exception):
    """Structured backend error returned to callers as JSON."""

    def __init__(self, code: str, message: str, http_status: int = 500) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status


class ModelNotLoadedError(BackendError):
    def __init__(self, message: str = "Laya model is not loaded") -> None:
        super().__init__("model_not_loaded", message, 503)


class GpuOomError(BackendError):
    def __init__(self, message: str) -> None:
        super().__init__("gpu_oom", message, 503)


@dataclass(frozen=True)
class LayaConfig:
    backend: str
    model_id: str
    model_revision: str
    package_version: str
    python_module: str
    package_name: str
    device: str
    request_timeout_seconds: float


def _require_pin(env: Mapping[str, str], name: str) -> str:
    value = (env.get(name) or "").strip()
    if not value or value.startswith("<") or value.endswith(">"):
        raise ConfigError(
            f"{name} must be set to a concrete pinned value when LAYA_BACKEND=laya (fail fast; no silent upgrades)"
        )
    return value


def load_config(env: Mapping[str, str] | None = None) -> LayaConfig:
    """Reads and validates environment configuration. Fails fast on invalid values."""
    source = os.environ if env is None else env
    backend = (source.get("LAYA_BACKEND") or "unavailable").strip().lower()
    if backend not in ("unavailable", "laya"):
        raise ConfigError("LAYA_BACKEND must be 'unavailable' or 'laya'")

    timeout_raw = (source.get("LAYA_REQUEST_TIMEOUT_SECONDS") or "10").strip()
    try:
        timeout = float(timeout_raw)
    except ValueError as exc:
        raise ConfigError("LAYA_REQUEST_TIMEOUT_SECONDS must be a positive number") from exc
    if not (0.1 <= timeout <= 600.0):
        raise ConfigError("LAYA_REQUEST_TIMEOUT_SECONDS must be between 0.1 and 600 seconds")

    python_module = (source.get("LAYA_PY_MODULE") or DEFAULT_PY_MODULE).strip()
    package_name = (source.get("LAYA_PACKAGE_NAME") or DEFAULT_PACKAGE_NAME).strip()
    device = (source.get("LAYA_DEVICE") or "auto").strip().lower()
    if device not in ("auto", "cpu", "cuda"):
        raise ConfigError("LAYA_DEVICE must be 'auto', 'cpu' or 'cuda'")
    if not python_module or not package_name:
        raise ConfigError("LAYA_PY_MODULE and LAYA_PACKAGE_NAME must be non-empty when set")

    if backend == "unavailable":
        return LayaConfig(
            backend=backend,
            model_id=(source.get("LAYA_MODEL_ID") or "").strip(),
            model_revision=(source.get("LAYA_MODEL_REVISION") or "").strip(),
            package_version=(source.get("LAYA_PACKAGE_VERSION") or "").strip(),
            python_module=python_module,
            package_name=package_name,
            device=device,
            request_timeout_seconds=timeout,
        )

    model_id = _require_pin(source, "LAYA_MODEL_ID") if "LAYA_MODEL_ID" in source else DEFAULT_MODEL_ID
    model_revision = _require_pin(source, "LAYA_MODEL_REVISION")
    package_version = _require_pin(source, "LAYA_PACKAGE_VERSION")
    if not PINNED_REVISION_RE.fullmatch(model_revision):
        raise ConfigError(
            "LAYA_MODEL_REVISION must be a pinned commit SHA (7-64 hex characters), not a moving ref such as 'main'"
        )
    if not model_id:
        raise ConfigError("LAYA_MODEL_ID must be non-empty")
    return LayaConfig(
        backend=backend,
        model_id=model_id,
        model_revision=model_revision,
        package_version=package_version,
        python_module=python_module,
        package_name=package_name,
        device=device,
        request_timeout_seconds=timeout,
    )


class LayaBackend(Protocol):
    name: str

    @property
    def model_loaded(self) -> bool: ...

    def checkpoint(self) -> dict[str, Any]: ...

    def health(self) -> dict[str, Any]: ...

    def infer(self, request: Mapping[str, Any]) -> dict[str, Any]: ...

    def close(self) -> None: ...


class UnavailableBackend:
    """Default backend: no model is loaded and every decision fails closed with 503."""

    name = "unavailable"

    def __init__(self, reason: str = "LAYA_BACKEND=unavailable (no model loaded)") -> None:
        self._reason = reason

    @property
    def model_loaded(self) -> bool:
        return False

    def checkpoint(self) -> dict[str, Any]:
        return {"modelId": "unloaded", "revision": "unloaded"}

    def health(self) -> dict[str, Any]:
        return {
            "backend": self.name,
            "modelLoaded": False,
            "device": None,
            "reason": self._reason,
            "gpuOomFallback": False,
        }

    def infer(self, request: Mapping[str, Any]) -> dict[str, Any]:
        raise ModelNotLoadedError(
            "Laya model is not loaded (backend=unavailable). Configure a pinned LAYA_BACKEND=laya deployment."
        )

    def close(self) -> None:
        return None


def _is_gpu_oom(exc: BaseException) -> bool:
    name = type(exc).__name__.lower()
    text = f"{name}: {exc}".lower()
    return "outofmemory" in name or "out of memory" in text or "cuda error: out of memory" in text


def _normalize_inference(raw: Any) -> dict[str, Any]:
    """Accepts either a decision mapping or a bare label; never invents probabilities."""
    if isinstance(raw, Mapping):
        result: dict[str, Any] = {
            "selectedDecision": raw.get("selectedDecision"),
            "probabilities": raw.get("probabilities"),
            "predictionSet": raw.get("predictionSet"),
            "abstained": bool(raw.get("abstained", raw.get("abstention") is True)),
            "ambiguous": bool(raw.get("ambiguous", False)),
        }
        for key in ("abstentionReason", "ambiguityReason"):
            if raw.get(key):
                result[key] = str(raw[key])
        return result
    if isinstance(raw, (str, int)) and not isinstance(raw, bool):
        return {
            "selectedDecision": raw,
            "probabilities": None,
            "predictionSet": None,
            "abstained": False,
            "ambiguous": False,
        }
    raise BackendError("invalid_output", "Backend returned an unsupported inference output type", 502)


class LayaPackageBackend:
    """Loads the pinned Laya package/model and runs real inference only.

    Expected adapter surface (documented in README.md):

    * module ``LAYA_PY_MODULE`` (default ``laya``) exposes
      ``load_pinned_model(model_id, revision=..., device=...)``
    * the returned model exposes ``predict(text, *, schema, allowed_values, payload, context)``
      returning a mapping with ``selectedDecision`` (and optionally ``probabilities``,
      ``predictionSet``, ``abstained``, ``abstentionReason``, ``ambiguous``, ``ambiguityReason``),
      or one of the schema's allowed decision values directly.

    If the installed package exposes a different API, point ``LAYA_PY_MODULE`` at a thin
    wrapper module implementing this contract around the pinned package. The service
    refuses to start rather than fabricating inference.
    """

    name = "laya"

    def __init__(self, config: LayaConfig) -> None:
        self.config = config
        self._model: Any = None
        self._device = ""
        self._gpu_oom_fallback = False
        self._load_error: str | None = None
        self._load()

    def _load(self) -> None:
        cfg = self.config
        try:
            installed = importlib_metadata.version(cfg.package_name)
        except importlib_metadata.PackageNotFoundError as exc:
            raise ConfigError(
                f"Pinned package '{cfg.package_name}' is not installed (LAYA_PACKAGE_VERSION={cfg.package_version})"
            ) from exc
        if installed != cfg.package_version:
            raise ConfigError(
                f"Installed {cfg.package_name}=={installed} does not match pinned LAYA_PACKAGE_VERSION={cfg.package_version} "
                "(no silent upgrades)"
            )
        try:
            module = importlib.import_module(cfg.python_module)
        except ImportError as exc:
            raise ConfigError(f"Could not import Laya module '{cfg.python_module}': {exc}") from exc
        loader = getattr(module, "load_pinned_model", None)
        if not callable(loader):
            raise ConfigError(
                f"Laya module '{cfg.python_module}' does not expose load_pinned_model(model_id, revision=..., device=...); "
                "refusing to fabricate inference. See deploy/laya/README.md for the adapter contract."
            )
        self._loader = loader
        self._device = self._resolve_device()
        try:
            self._model = self._invoke_loader(self._device)
        except Exception as exc:  # fail fast at startup with a clear message
            raise ConfigError(f"Failed to load Laya model {cfg.model_id}@{cfg.model_revision}: {exc}") from exc
        predict = getattr(self._model, "predict", None)
        if not callable(predict):
            raise ConfigError("Loaded Laya model does not expose predict(...); refusing to fabricate inference")

    def _resolve_device(self) -> str:
        requested = self.config.device
        if requested in ("cpu", "cuda"):
            return requested
        try:
            torch = importlib.import_module("torch")
            return "cuda" if bool(torch.cuda.is_available()) else "cpu"
        except Exception:
            return "cpu"

    def _invoke_loader(self, device: str) -> Any:
        return self._loader(self.config.model_id, revision=self.config.model_revision, device=device)

    @property
    def model_loaded(self) -> bool:
        return self._model is not None

    def checkpoint(self) -> dict[str, Any]:
        return {
            "modelId": self.config.model_id,
            "revision": self.config.model_revision,
            "packageVersion": self.config.package_version,
        }

    def health(self) -> dict[str, Any]:
        return {
            "backend": self.name,
            "modelLoaded": self.model_loaded,
            "device": self._device or None,
            "gpuOomFallback": self._gpu_oom_fallback,
            "packageName": self.config.package_name,
            "packageVersion": self.config.package_version,
            "modelId": self.config.model_id,
            "modelRevision": self.config.model_revision,
            **({"lastError": self._load_error} if self._load_error else {}),
        }

    def infer(self, request: Mapping[str, Any]) -> dict[str, Any]:
        if self._model is None:
            raise ModelNotLoadedError()
        try:
            raw = self._predict(request)
        except Exception as exc:
            if not _is_gpu_oom(exc):
                raise BackendError("invalid_output", f"Laya inference failed: {type(exc).__name__}: {exc}", 502) from exc
            raw = self._recover_from_gpu_oom(request, exc)
        return _normalize_inference(raw)

    def _predict(self, request: Mapping[str, Any]) -> Any:
        schema = str(request.get("schemaName", ""))
        allowed_values: list[Any] = []
        try:
            try:
                from .contracts import SCHEMAS  # type: ignore
            except ImportError:
                from contracts import SCHEMAS  # type: ignore

            allowed_values = list(SCHEMAS.get(schema, {}).get("values", []))
        except Exception:
            allowed_values = []
        return self._model.predict(
            request.get("text", ""),
            schema=schema,
            allowed_values=allowed_values,
            payload=request.get("payload"),
            context=request.get("context"),
        )

    def _recover_from_gpu_oom(self, request: Mapping[str, Any], first_error: BaseException) -> Any:
        """One CPU fallback attempt after GPU OOM; otherwise raise a structured gpu_oom error."""
        if self._device != "cuda":
            self._load_error = f"GPU OOM on non-CUDA device: {first_error}"
            raise GpuOomError(f"Laya ran out of memory: {first_error}")
        self._load_error = f"CUDA OOM, attempting CPU fallback: {first_error}"
        try:
            try:
                torch = importlib.import_module("torch")
                if hasattr(torch, "cuda") and hasattr(torch.cuda, "empty_cache"):
                    torch.cuda.empty_cache()
            except Exception:
                pass
            self._model = None
            self._device = "cpu"
            self._model = self._invoke_loader("cpu")
            self._gpu_oom_fallback = True
            raw = self._predict(request)
            self._load_error = None
            return raw
        except Exception as fallback_exc:
            self._load_error = f"CPU fallback failed after GPU OOM: {fallback_exc}"
            raise GpuOomError(
                f"Laya GPU OOM and CPU fallback failed: {type(fallback_exc).__name__}: {fallback_exc}"
            ) from fallback_exc

    def close(self) -> None:
        model = self._model
        self._model = None
        if model is not None and hasattr(model, "close"):
            try:
                model.close()
            except Exception:
                pass


def create_backend(config: LayaConfig | None = None, env: Mapping[str, str] | None = None) -> LayaBackend:
    """Creates the configured backend. ``unavailable`` is the safe default."""
    resolved = config or load_config(env)
    if resolved.backend == "unavailable":
        return UnavailableBackend()
    return LayaPackageBackend(resolved)

"""Hold immutable route contexts for the lifetime of a request.
在每次请求期间保留同一个只读路线版本。
"""

from __future__ import annotations

import json
import os
import threading
import time
from contextlib import nullcontext
from pathlib import Path
from typing import Any, Mapping

from routing.graph import RouteGraph
from scripts.snapshot_reader import active_artifact_path_from_manifest, load_active_artifact_manifest

try:  # pragma: no cover - exercised on Linux/WSL
    import fcntl  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - native Windows
    fcntl = None  # type: ignore[assignment]

try:
    import msvcrt
except ImportError:
    msvcrt = None

try:  # pragma: no cover - defensive: never break the import of this module
    from routing import contract as _contract  # type: ignore[import-not-found]
except Exception:  # pragma: no cover
    _contract = None


__all__ = [
    "VersionConflict",
    "RuntimeActivationError",
    "LockUnavailableError",
    "RuntimeContext",
    "RuntimeManager",
    "RUNTIME_STATE_SCHEMA",
    "DEFAULT_ACTIVE_POINTER_RELPATH",
    "ActivationBarrier",
    "DEFAULT_ACTIVATION_LOCK_RELPATH",
]


#: ``GET /api/runtime/state`` envelope schema (《契约》§5).
RUNTIME_STATE_SCHEMA = "runtime-state@1"

# Maintenance and readers resolve the same pointer under the data root.
# 维护程序和读取程序共同使用数据根目录内的同一指针。
DEFAULT_ACTIVE_POINTER_RELPATH = os.path.join(
    ".local-work", "artifact-snapshots", "active.json")

DATA_MAINTENANCE_SUBDIR = os.path.join(".local-work", "data-maintenance")

DEFAULT_ACTIVATION_LOCK_RELPATH = os.path.join(
    DATA_MAINTENANCE_SUBDIR, "activation.lock")
DEFAULT_RETENTION_SECONDS = 300.0

#: Version-triple attribute names, in the order the context resolves them.
_SNAPSHOT_KEYS = ("snapshot_id", "snapshotId")
_RULES_KEYS = ("rules_version", "rulesVersion")
_SEQUENCE_KEYS = ("activation_sequence", "activationSequence")

class _Missing:
    __slots__ = ()


_MISSING = _Missing()


# ==========================================================================
# Errors
# ==========================================================================

def _contract_code(name: str, fallback: str) -> str:
    """A ``routing.contract`` error code by name, with a literal fallback."""
    return getattr(_contract, name, fallback)


class VersionConflict(Exception):
    """A request's expected version triple does not match the live context.

    ``status_code == 409`` and ``error_code == "version_conflict"``, so
    ``server.py`` can serialise it exactly like a contract error envelope.

    This deliberately does **not** inherit ``routing.contract.RouteRequestError``:
    ``routing.contract`` is imported *by* ``routing.service``, and sharing a base
    class across the two domains would create an import cycle (《契约 2 号》§1).
    The attribute surface mirrors that error class instead.
    """

    status_code = 409
    error_code = _contract_code("ERROR_VERSION_CONFLICT", "version_conflict")

    def __init__(
        self,
        field: str | None = None,
        message: str = "",
        *,
        snapshot_id: Any = None,
        rules_version: Any = None,
        activation_sequence: Any = None,
        expected: Any = None,
        actual: Any = None,
    ):
        self.snapshot_id = snapshot_id
        self.rules_version = rules_version
        self.activation_sequence = activation_sequence
        self.field = field
        self.expected = expected
        self.actual = actual
        self.message = str(message or "")
        super().__init__(self.message)

    @property
    def statusCode(self) -> int:  # noqa: N802 - mirrors the JSON envelope
        return self.status_code

    @property
    def errorCode(self) -> str:  # noqa: N802 - mirrors the JSON envelope
        return self.error_code

    def to_envelope(self) -> dict[str, Any]:
        return {
            "statusCode": self.status_code,
            "errorCode": self.error_code,
            "field": self.field,
            "message": self.message,
        }

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return f"VersionConflict(field={self.field!r}, message={self.message!r})"


class RuntimeActivationError(Exception):
    """Activation could not be completed; the active version is unchanged.

    ``stage`` names the coordination step that refused, so an operator can tell
    "the baseline moved" (``recheck``) from "the disk did not accept the write"
    (``persist-*``) from "the sequence was rolled back" (``sequence``).
    """

    status_code = 409
    error_code = _contract_code("ERROR_STATE_CONFLICT", "state_conflict")

    def __init__(self, message: str, *, stage: str = "unknown",
                 field: str | None = None,
                 expected_active: Any = None, actual_active: Any = None):
        self.stage = stage
        self.field = field
        self.expected_active = expected_active
        self.actual_active = actual_active
        self.message = str(message)
        super().__init__(self.message)

    def to_envelope(self) -> dict[str, Any]:
        return {
            "statusCode": self.status_code,
            "errorCode": self.error_code,
            "field": self.field,
            "stage": self.stage,
            "message": self.message,
        }

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return (f"{type(self).__name__}(stage={self.stage!r}, "
                f"message={self.message!r})")


class LockUnavailableError(RuntimeActivationError):
    """KI-5: ``fcntl`` is missing, so *no* write path may proceed.

    Running the activation steps unlocked would let a second process interleave
    with the pointer replacement and hand out a torn version, so the only
    correct behaviour is to refuse loudly.
    """

    status_code = 503
    error_code = "lock_unavailable"

    def __init__(self, message: str, *, stage: str = "lock"):
        super().__init__(message, stage=stage)


def _utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _first(source: Any, *names: str, default: Any = None) -> Any:
    """First present, non-``None`` attribute (or mapping key) among ``names``.

    Mirrors ``routing.service._pick`` so the context may be a plain object, a
    mapping-shaped stub or the T-series ``Scenario`` data bag.
    """
    if source is None:
        return default
    for name in names:
        if isinstance(source, Mapping):
            try:
                if name in source and source[name] is not None:
                    return source[name]
            except Exception:  # pragma: no cover - defensive
                continue
            continue
        value = getattr(source, name, None)
        if value is not None:
            return value
    return default


def _note(target: Any, name: str, value: Any) -> None:
    """Best-effort attribute write on a possibly foreign context object."""
    try:
        setattr(target, name, value)
    except Exception:  # pragma: no cover - frozen/foreign context
        pass


def _match(expected: Any, actual: Any) -> bool:
    """Tolerant scalar equality (``1`` and ``"1"`` are the same sequence)."""
    if isinstance(expected, bool) or isinstance(actual, bool):
        return expected is actual
    if expected == actual:
        return True
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
        return float(expected) == float(actual)
    if isinstance(expected, str) and isinstance(actual, (int, float)):
        try:
            return float(expected) == float(actual)
        except (TypeError, ValueError):
            return False
    if isinstance(actual, str) and isinstance(expected, (int, float)):
        try:
            return float(actual) == float(expected)
        except (TypeError, ValueError):
            return False
    return False


def _triple_matches(expected: tuple[Any, Any, Any],
                    actual: tuple[Any, Any, Any]) -> bool:
    return all(_match(left, right) for left, right in zip(expected, actual))

def _json_safe(value: Any) -> Any:
    """Best-effort JSON projection for diagnostics and receipts (no raise)."""
    if isinstance(value, Mapping):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return repr(value)


class RuntimeContext:
    """A pinned view of one running version (《契约 2 号》§5).

    **Plain class, on purpose.**  The T-series harness builds it with the frozen
    keyword surface and then ``setattr(ctx, "graph", <RouteGraph>)``, so:

    * no ``@dataclass`` (no ``__dataclass_fields__``) and no ``__slots__``;
    * ``graph`` is an ordinary writable attribute;
    * construction accepts every documented keyword and silently absorbs the
      rest through ``**kwargs`` - construction must never raise ``TypeError``
      for an unknown keyword, because the harness reads ``TypeError`` as "this
      keyword shape is unsupported" and would skip the whole suite;
    * construction performs **no** type validation: ``graph`` is routinely a
      test fixture (``Scenario``) rather than a ``RouteGraph``.

    Frozen keyword surface: ``graph``, ``snapshot_id``, ``rules_version``,
    ``activation_sequence``, ``scenario``, ``acquisition_relations``,
    ``conditions``.  Optional writable configuration: ``travel_rule_id`` (and
    its alias ``fast_travel_rule_id``), ``forbidden_source_ids``,
    ``forbidden_target_ids``, ``definitions``, ``config``, ``read_model_path``,
    ``display_manifest``.

    Scalars that were not supplied stay ``None`` when the workflow asks for them
    (``scenario``) and ``[]`` when the workflow treats them as collections
    (``acquisition_relations``, ``forbidden_*``, ``conditions``) - never a
    shared mutable class default.
    """

    def __init__(
        self,
        graph: Any = None,
        snapshot_id: Any = None,
        rules_version: Any = None,
        activation_sequence: Any = None,
        scenario: Any = None,
        acquisition_relations: Any = None,
        conditions: Any = None,
        definitions: Any = None,
        config: Any = None,
        read_model_path: Any = None,
        display_manifest: Any = None,
        travel_rule_id: Any = None,
        fast_travel_rule_id: Any = None,
        forbidden_source_ids: Any = None,
        forbidden_target_ids: Any = None,
        activation_lock_path: Any = None,
        **kwargs: Any,
    ):
        self.graph = graph
        self.snapshot_id = snapshot_id
        self.rules_version = rules_version
        self.activation_sequence = activation_sequence
        self.scenario = scenario
        self.acquisition_relations = (
            list(acquisition_relations) if acquisition_relations is not None else [])
        if isinstance(conditions, Mapping):
            self.conditions = dict(conditions)
        elif conditions is None:
            self.conditions = []
        else:
            self.conditions = list(conditions)
        self.definitions = definitions if definitions is not None else self.conditions
        self.config = config
        self.read_model_path = read_model_path
        self.display_manifest = display_manifest
        self.travel_rule_id = (
            travel_rule_id if travel_rule_id is not None else fast_travel_rule_id)
        self.forbidden_source_ids = (
            list(forbidden_source_ids) if forbidden_source_ids is not None else [])
        self.forbidden_target_ids = (
            list(forbidden_target_ids) if forbidden_target_ids is not None else [])

        # Manager bookkeeping.  Underscored so it can never collide with a
        # workflow attribute, and assigned unconditionally so the manager's
        # private reads never depend on a default.
        self._runtime_root = None
        self._activation_lock_path = activation_lock_path
        self._active_pointer_path = None
        self._context_revision = None
        self._revoked = False
        self._prepared_only = False
        self._reference_count = 0
        self._holding_requests = 0
        self._activated_at = None
        self._released_at = None
        self._batch_id = None

        # Anything else on the frozen surface is absorbed silently: the harness
        # must be able to pass keywords this revision does not know yet.
        for key, value in kwargs.items():
            _note(self, key, value)

    # -- aliases the workflow reads under both spellings -------------------
    @property
    def fast_travel_rule_id(self) -> Any:
        """Alias of :attr:`travel_rule_id`; both spellings share one value."""
        return self.travel_rule_id

    @fast_travel_rule_id.setter
    def fast_travel_rule_id(self, value: Any) -> None:
        self.travel_rule_id = value

    # -- acquisition relations channel -------------------------------------
    # ``routing.service`` reads ``context.acquisition_relations`` first and then
    # ``context.scenario["acquisitionRelations"]``.  The T-series ``Scenario``
    # supports item access, but a *plain* scenario data bag does not, so the
    # context forwards the key itself as well: the relations stay reachable
    # whichever channel the service tries first (T10).
    @property
    def acquisitionRelations(self) -> Any:  # noqa: N802 - fixture key spelling
        value = _first(self.scenario, "acquisitionRelations", "acquisition_relations")
        if value is None:
            value = self.acquisition_relations
        return value

    @acquisitionRelations.setter
    def acquisitionRelations(self, value: Any) -> None:  # noqa: N802
        self.acquisition_relations = value if value is not None else []

    @property
    def acquisition_relations_list(self) -> list[Any]:
        """Relations as a list, whichever channel carried them."""
        value = self.acquisitionRelations
        if value is None:
            return []
        if isinstance(value, Mapping):
            return list(value.values())
        if isinstance(value, (list, tuple)):
            return list(value)
        return []

    def acquisition_relations_or_empty(self) -> list[Any]:
        return self.acquisition_relations_list

    # -- version triple ----------------------------------------------------
    def version_triple(self) -> dict[str, Any]:
        return {
            "snapshotId": self.snapshot_id,
            "rulesVersion": self.rules_version,
            "activationSequence": self.activation_sequence,
        }

    def matches(self, expected_snapshot_id: Any, expected_rules_version: Any,
                expected_activation_sequence: Any) -> bool:
        return _triple_matches(
            (expected_snapshot_id, expected_rules_version,
             expected_activation_sequence),
            (self.snapshot_id, self.rules_version, self.activation_sequence))

    # -- mapping-style access ---------------------------------------------
    # ``routing.service`` also probes ``context.get(...)`` for graph / scenario
    # / relations, so supporting it keeps one contract for object-shaped and
    # mapping-shaped contexts alike.
    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def __contains__(self, key: object) -> bool:
        return hasattr(self, key)

    def summary(self) -> dict[str, Any]:
        return {
            "snapshotId": self.snapshot_id,
            "rulesVersion": self.rules_version,
            "activationSequence": self.activation_sequence,
            "readModelPath": self.read_model_path,
            "referenceCount": self._reference_count,
            "revoked": self._revoked,
        }

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return (f"RuntimeContext(snapshot_id={self.snapshot_id!r}, "
                f"rules_version={self.rules_version!r}, "
                f"activation_sequence={self.activation_sequence!r}, "
                f"graph={type(self.graph).__name__})")


class _ContextView:
    """Read-only alias view over a *foreign* context object.

    ``routing.service`` resolves some fields through alias names
    (``snapshotId``, ``acquisitionRelations``, ``mapDisplay``).  Rather than
    duplicating state on a context this module does not own, the view resolves
    *through* the wrapped object and then through its scenario, and forwards
    attribute writes so the manager's own bookkeeping still lands.
    """

    __slots__ = ("_local",)

    def __init__(self, local: Any):
        object.__setattr__(self, "_local", local)

    @property
    def local(self) -> Any:
        return object.__getattribute__(self, "_local")

    def __getattr__(self, name: str) -> Any:
        local = object.__getattribute__(self, "_local")
        value = getattr(local, name, _MISSING)
        if value is not _MISSING:
            return value
        scenario = getattr(local, "scenario", None)
        if isinstance(scenario, Mapping):
            if name in scenario:
                return scenario[name]
        elif scenario is not None:
            value = getattr(scenario, name, _MISSING)
            if value is not _MISSING:
                return value
        raise AttributeError(name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name == "_local":  # pragma: no cover - construction only
            object.__setattr__(self, name, value)
            return
        local = object.__getattribute__(self, "_local")
        try:
            setattr(local, name, value)
        except Exception:  # pragma: no cover - frozen foreign context
            pass

    def __getitem__(self, key: str) -> Any:
        value = getattr(self, key, _MISSING)
        if value is _MISSING:
            raise KeyError(key)
        return value

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def __contains__(self, key: object) -> bool:
        return hasattr(self, key)

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return f"_ContextView({object.__getattribute__(self, '_local')!r})"


def _coerce_context(value: Any) -> Any:
    """Return the context as-is, tagging it for this manager.

    Our own :class:`RuntimeContext` (and any context object that already
    behaves like it) is returned unchanged - the harness asserts on the object
    it built.  Foreign objects get an alias view so the legacy spellings the
    service resolves still work.
    """
    if value is None:
        return None
    if isinstance(value, (RuntimeContext, _ContextView)):
        return value
    if isinstance(value, Mapping):
        return value
    if all(hasattr(value, name) for name in ("snapshot_id", "graph")):
        return value
    return _ContextView(value)


# ==========================================================================
# Durable filesystem primitives
# ==========================================================================
def _read_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def _require_lock_capability(action: str) -> None:
    if fcntl is None and msvcrt is None:
        raise LockUnavailableError(
            "refusing to write without the activation lock (KI-5): this "
            "interpreter has no importable 'fcntl' or 'msvcrt', so "
            f"{action} cannot be serialised against other activators.  Run the "
            "activation path on a host with lock support; "
            "running unlocked is never acceptable.")


class ActivationBarrier:
    """``fcntl.flock`` or ``msvcrt.locking`` advisory lock on ``<root>/.local-work/.../activation.lock``.

    ``flock`` is per open-file-description and is not re-entrant across two
    descriptors, so nesting inside one manager is handled by a depth counter
    instead of opening the file twice (a second ``open`` in the same process
    would deadlock against the first ``LOCK_EX``).
    """

    def __init__(self, path: str, *, timeout: float | None = 30.0):
        self.path = path
        self.timeout = timeout
        self._handle = None
        self._depth = 0
        self._owner = None
        # Serialize threads sharing a file lock, including nested calls by the owner.
        # 同进程的线程也要排队，只有持锁线程可以重入。
        self._thread_lock = threading.RLock()

    @property
    def held(self) -> bool:
        return self._depth > 0

    def __enter__(self) -> "ActivationBarrier":
        self._thread_lock.acquire()
        try:
            owner = threading.get_ident()
            if self._depth > 0:
                if self._owner != owner:
                    raise RuntimeError("activation lock ownership invariant failed")
                self._depth += 1
                return self
            _require_lock_capability(
                f"taking the activation lock {self.path!r}")
            # Only the maintenance transaction may create the barrier.
            # 只有维护事务可以创建锁文件。
            handle = open(self.path, "rb")
            try:
                self._acquire_flock(handle)
            except Exception:
                handle.close()
                raise
            self._handle = handle
            self._depth = 1
            self._owner = owner
            return self
        except BaseException:
            self._thread_lock.release()
            raise

    def _acquire_flock(self, handle: Any) -> None:
        if fcntl is not None:
            if self.timeout is None:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
                return
            deadline = time.monotonic() + self.timeout
            while True:
                try:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return
                except OSError as exc:
                    if time.monotonic() >= deadline:
                        raise RuntimeActivationError(
                            f"activation lock {self.path!r} is held by another "
                            f"activator (waited {self.timeout}s): {exc}",
                            stage="lock") from exc
                    time.sleep(0.02)
        elif msvcrt is not None:
            handle.seek(0)
            if self.timeout is None:
                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
                return
            deadline = time.monotonic() + self.timeout
            while True:
                try:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    return
                except OSError as exc:
                    if time.monotonic() >= deadline:
                        raise RuntimeActivationError(
                            f"activation lock {self.path!r} is held by another "
                            f"activator (waited {self.timeout}s): {exc}",
                            stage="lock") from exc
                    time.sleep(0.02)

    def __exit__(self, exc_type, exc, tb) -> bool:
        try:
            if self._owner != threading.get_ident() or self._depth <= 0:
                raise RuntimeError("activation lock exited by a non-owner")
            self._depth -= 1
            if self._depth > 0:
                return False
            self._owner = None
            handle = self._handle
            self._handle = None
            if handle is not None:
                try:
                    if fcntl is not None:
                        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                    elif msvcrt is not None:
                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                except OSError:  # pragma: no cover - defensive
                    pass
                finally:
                    handle.close()
        finally:
            self._thread_lock.release()
        return False


class RuntimeManager:
    """Admit readers only while the durable pointer matches the loaded context.
    只有磁盘指针和内存版本一致时才接收新请求。
    """

    def __init__(self, *, root: Any = None, config: Any = None,
                 context: Any = None):
        self._root = os.path.abspath(os.fspath(root)) if root is not None else None
        self._config, self._config_path = self._load_config(config)
        self._lock = threading.RLock()

        self._context = _coerce_context(context) if context is not None else None
        self._revision = 0
        if self._context is not None:
            _note(self._context, "_runtime_root", self._root)
            _note(self._context, "_context_revision", self._revision)

        self._refcounts: dict[int, int] = {}
        self._retired: list[tuple[Any, float]] = []
        self._preparing: dict[str, Any] = {}
        self._last_activation: dict[str, Any] | None = None
        loader = self._config_get("contextLoader", "context_loader")
        self._context_loader = loader if callable(loader) else None

        self._activation_lock = ActivationBarrier(
            self.path_for(DEFAULT_ACTIVATION_LOCK_RELPATH),
            timeout=self._config_get(
                "lockTimeoutSeconds", "activation.lockTimeoutSeconds",
                default=30.0))
        self._require_active_pointer_match = root is not None and context is None
        self._active_pointer_error: str | None = None

    @staticmethod
    def _load_config(config: Any) -> tuple[Any, str | None]:
        """Normalise ``config``; a path-like argument is read as a JSON file."""
        if config is None:
            return {}, None
        if isinstance(config, (str, os.PathLike)):
            path = os.fspath(config)
            return _read_json(path), path
        return config, None

    def _config_get(self, *names: str, default: Any = None) -> Any:
        """Nested config lookup: ``"a.b"`` walks ``config["a"]["b"]``."""
        for name in names:
            cursor: Any = self._config
            for part in name.split("."):
                cursor = _first(cursor, part)
                if cursor is None:
                    break
            if cursor is not None:
                return cursor
        return default

    # -- paths -----------------------------------------------------------
    @property
    def root(self) -> str | None:
        return self._root

    def path_for(self, relative: str) -> str:
        """Absolute path of a root-relative path (root defaults to cwd)."""
        base = self._root if self._root is not None else os.getcwd()
        return os.path.abspath(os.path.join(base, relative))

    @property
    def config(self) -> Any:
        return self._config

    @property
    def activation_lock_path(self) -> str:
        return self._activation_lock.path

    def require_active_pointer_match(self, enabled: bool = True) -> None:
        """Require served contexts to match the durable pointer on every new read.

        The HTTP service enables this at startup. Synthetic managers used by
        focused tests can retain their in-memory-only behavior.
        """
        with self._lock:
            self._require_active_pointer_match = bool(enabled)
            if not self._require_active_pointer_match:
                self._active_pointer_error = None

    def _request_activation_guard(self):
        if self._require_active_pointer_match and os.path.isfile(self.activation_lock_path):
            return self._activation_lock
        return nullcontext()

    def _check_active_pointer_match_locked(self) -> str | None:
        """Fail closed if a service context and its durable version diverge."""
        if not self._require_active_pointer_match:
            return None
        context = self._context
        try:
            pointer = self._read_active_pointer()
        except Exception as exc:
            error = f"cannot verify active pointer: {type(exc).__name__}: {exc}"
            pointer = None
        else:
            error = None
        if error is None:
            if context is None:
                if pointer is not None:
                    error = "active pointer exists but no runtime context is loaded"
            elif not isinstance(pointer, Mapping):
                error = "active pointer is missing or invalid while a runtime context is loaded"
            else:
                for field, keys in (("snapshotId", _SNAPSHOT_KEYS),
                                    ("rulesVersion", _RULES_KEYS),
                                    ("activationSequence", _SEQUENCE_KEYS)):
                    actual = _first(context, *keys)
                    persisted = _first(pointer, *keys)
                    if not _match(actual, persisted):
                        error = (f"active pointer {field}={persisted!r} does not "
                                 f"match runtime context {actual!r}")
                        break
        self._active_pointer_error = error
        if error and context is not None:
            _note(context, "_revoked", True)
        return error

    @property
    def active_pointer_path(self) -> str:
        return self.path_for(DEFAULT_ACTIVE_POINTER_RELPATH)

    @property
    def retention_seconds(self) -> float:
        value = self._config_get("retentionSeconds", "activation.retentionSeconds",
                                 default=DEFAULT_RETENTION_SECONDS)
        try:
            return max(0.0, float(value))
        except (TypeError, ValueError):
            return DEFAULT_RETENTION_SECONDS

    # ------------------------------------------------------------------
    # Request holding
    # ------------------------------------------------------------------
    def current(self) -> Any:
        """The context a *new* request must be pinned to (``None`` if none)."""
        with self._request_activation_guard():
            with self._lock:
                self._recycle_locked()
                self._check_active_pointer_match_locked()
                if self._context is None:
                    return None
                if getattr(self._context, "_revoked", False):
                    return None
                return self._context

    def acquire(self, expected_snapshot_id: Any = None,
                expected_rules_version: Any = None,
                expected_activation_sequence: Any = None) -> Any:
        """Pin the caller to the active context, or refuse with 409.

        Any one of the three components mismatching is a ``VersionConflict``:
        the triple exists precisely so that "same data, new rules" and "same
        data re-activated" stay distinguishable (《开发文档》7.4).
        """
        with self._request_activation_guard():
            with self._lock:
                self._recycle_locked()
                self._check_active_pointer_match_locked()
                context = self._context
                expected = (expected_snapshot_id, expected_rules_version,
                            expected_activation_sequence)
                if context is None:
                    raise VersionConflict(
                        "activationSequence",
                        "no active runtime version is loaded; the request cannot be "
                        "pinned to any version",
                        expected=expected, actual=None)
                if getattr(context, "_revoked", False):
                    raise VersionConflict(
                        "snapshotId",
                        "the active runtime version has been revoked; new plan "
                        "requests must stop until a replacement is activated",
                        snapshot_id=_first(context, *_SNAPSHOT_KEYS),
                        rules_version=_first(context, *_RULES_KEYS),
                        activation_sequence=_first(context, *_SEQUENCE_KEYS),
                        expected=expected,
                        actual=(_first(context, *_SNAPSHOT_KEYS),
                                _first(context, *_RULES_KEYS),
                                _first(context, *_SEQUENCE_KEYS)))

                actual_snapshot = _first(context, *_SNAPSHOT_KEYS)
                actual_rules = _first(context, *_RULES_KEYS)
                actual_sequence = _first(context, *_SEQUENCE_KEYS)

                checks = (
                    ("snapshotId", expected_snapshot_id, actual_snapshot),
                    ("rulesVersion", expected_rules_version, actual_rules),
                    ("activationSequence", expected_activation_sequence,
                     actual_sequence),
                )
                for field, want, have in checks:
                    if not _match(want, have):
                        raise VersionConflict(
                            field,
                            f"expected {field}={want!r} but the active runtime "
                            f"version provides {have!r}",
                            snapshot_id=actual_snapshot, rules_version=actual_rules,
                            activation_sequence=actual_sequence,
                            expected=want, actual=have)

                key = id(context)
                self._refcounts[key] = self._refcounts.get(key, 0) + 1
                count = self._refcounts[key]
                _note(context, "_holding_requests", count)
                _note(context, "_reference_count", count)
                return context

    def release(self, context: Any) -> None:
        """Drop one hold on ``context``; recycle only once nobody holds it.

        Recycling is *logical*: the manager forgets its last strong reference to
        the retired version after the retention window.  It never deletes files
        and never touches another instance's service or artifacts
        (《契约 2 号》§5, 《开发文档》4.2).
        """
        if context is None:
            return
        with self._lock:
            key = id(context)
            count = self._refcounts.get(key, 0)
            if count <= 1:
                self._refcounts.pop(key, None)
            else:
                self._refcounts[key] = count - 1
            remaining = self._refcounts.get(key, 0)
            _note(context, "_holding_requests", remaining)
            _note(context, "_reference_count", remaining)
            if remaining == 0:
                _note(context, "_released_at", _now())
            self._recycle_locked()

    def reference_count(self, context: Any = None) -> int:
        """Holds on ``context`` (defaults to the active context)."""
        with self._lock:
            target = self._context if context is None else context
            if target is None:
                return 0
            return self._refcounts.get(id(target), 0)

    @property
    def refcounts(self) -> dict[int, int]:
        with self._lock:
            return dict(self._refcounts)

    @property
    def retired(self) -> list[Any]:
        with self._lock:
            return [context for context, _ in self._retired]

    def _recycle_locked(self) -> None:
        """Forget retired contexts whose retention window has passed."""
        if not self._retired:
            return
        cutoff = _now() - self.retention_seconds
        self._retired = [
            (context, retired_at) for context, retired_at in self._retired
            if self._refcounts.get(id(context), 0) > 0 or retired_at > cutoff
        ]


    @staticmethod
    def _build_graph(payload):
        return RouteGraph.from_mapping(payload) if isinstance(payload, Mapping) else payload

    def _read_active_pointer(self):
        return load_active_artifact_manifest(Path(self.root))

    def prepare_activation_record(self, pointer_payload, receipt):
        """Preload only resources named in the candidate.
        预读候选清单明确列出的资源。
        """
        pointer = dict(pointer_payload)
        if not pointer.get("snapshotId") or not pointer.get("rulesVersion"):
            raise RuntimeActivationError("Incomplete version identity", stage="prepare")
        if self._context_loader is not None:
            data = self._context_loader(pointer, self)
        else:
            graph = active_artifact_path_from_manifest(Path(self.root), pointer, "data/v1/graph-v1.json")
            data = {"graph": _read_json(graph)}
        if not isinstance(data, Mapping) or data.get("graph") is None:
            raise RuntimeActivationError("Missing prepared graph", stage="prepare", field="graph")
        for key in ("snapshotId", "rulesVersion"):
            if data.get(key, pointer[key]) != pointer[key]:
                raise RuntimeActivationError("Wrong version in route data", stage="prepare", field=key)
        for key in ("acquisitionContextIdentity", "mapAnchorContextIdentity", "routeDisplayIdentity"):
            if data.get(key) and data[key].get("matchesActiveVersion") is False:
                raise RuntimeActivationError("Input does not match the candidate", stage="prepare", field=key)
        scenario = data.get("scenario") or data["graph"]
        context = RuntimeContext(
            graph=self._build_graph(data["graph"]),
            snapshot_id=pointer["snapshotId"],
            rules_version=pointer["rulesVersion"],
            activation_sequence=pointer.get("activationSequence"),
            scenario=scenario,
            acquisition_relations=data.get("acquisitionRelations"),
            conditions=_first(scenario, "conditions"),
            definitions=data.get("definitions"),
            config=self._config,
            read_model_path=data.get("readModelPath"),
            display_manifest=data.get("displayManifest"),
            travel_rule_id=data.get("travelRuleId"),
            forbidden_source_ids=data.get("forbiddenSourceIds"),
            forbidden_target_ids=data.get("forbiddenTargetIds"),
            graphVersionIdentity=data.get("graphVersionIdentity"),
            acquisitionContextIdentity=data.get("acquisitionContextIdentity"),
            mapAnchors=data.get("mapAnchors"),
            mapAnchorContextIdentity=data.get("mapAnchorContextIdentity"),
            routeDisplayRoads=data.get("routeDisplayRoads"),
            routeDisplayIdentity=data.get("routeDisplayIdentity"),
            candidateDigest=pointer.get("candidateDigest"),
        )
        return {"context": context}

    def load_active(self):
        """Cold start never interprets a journal or repairs a pointer.
        冷启动只读取已启用版本，日志核对和修复统一由维护命令完成。
        """
        with self._request_activation_guard():
            pointer = self._read_active_pointer()
            if not pointer:
                self.fail_closed_activation()
                return {"status": "uninitialized", "ready": False}
            prepared = self.prepare_activation_record(pointer, {})
            self.apply_activation_record(pointer, prepared)
            return {"status": "confirmed", "ready": True, **self._context.version_triple()}

    def apply_activation_record(self, record, prepared):
        # A prepared context belongs to exactly one immutable candidate.
        # 每个预读上下文只对应一个确定的候选版本。
        pointer = self._read_active_pointer()
        context = prepared["context"]
        sequence = record.get("activationSequence")
        if type(sequence) is not int or sequence < 1 or not pointer:
            raise RuntimeActivationError("Missing active version", stage="memory-swap")
        fields = ("snapshotId", "rulesVersion", "candidateDigest", "activationSequence")
        if any(pointer.get(key) != record.get(key) for key in fields) or (
            pointer["snapshotId"], pointer["rulesVersion"], pointer.get("candidateDigest")
        ) != (context.snapshot_id, context.rules_version, context.candidateDigest):
            raise RuntimeActivationError("Candidate no longer active", stage="memory-swap")
        with self._lock:
            current = self._context
            if current is not None and not current._revoked and current.matches(
                context.snapshot_id, context.rules_version, sequence
            ):
                return {"idempotent": True, **current.version_triple()}
            self._swap_active(context, record, sequence)
            self._active_pointer_error = None
            self._last_activation = {"idempotent": False, **context.version_triple()}
            return dict(self._last_activation)

    def fail_closed_activation(self) -> None:
        """Stop new plans after a failed swap. 切换失败时暂停接收新请求。"""
        with self._lock:
            if self._context is not None:
                _note(self._context, "_revoked", True)

    def _swap_active(self, context: Any, receipt: dict[str, Any],
                     sequence: int) -> None:
        """Swap only after the new pointer is readable. 确认新指针可读后再切换内存引用。"""
        with self._lock:
            previous = self._context
            self._revision += 1
            if context is not None:
                if _first(context, *_SEQUENCE_KEYS) != sequence:
                    _note(context, "activation_sequence", sequence)
                _note(context, "_runtime_root", self._root)
                _note(context, "_activation_lock_path", self._activation_lock.path)
                _note(context, "_active_pointer_path", self.active_pointer_path)
                _note(context, "_context_revision", self._revision)
                _note(context, "_revoked", False)
                _note(context, "_prepared_only", False)
                _note(context, "_reference_count", 0)
                _note(context, "_holding_requests", 0)
                _note(context, "_activated_at", _now())
                _note(context, "_batch_id", receipt.get("batchId"))
            self._context = context
            if previous is not None and previous is not context:
                self._retired.append((previous, _now()))

    def state(self) -> dict[str, Any]:
        """``runtime-state@1`` envelope for the status endpoint.

        ``ready`` means "a **complete** prepared version is active" (development
        document §7.4).  A version whose run-version triple is incomplete is not
        complete: a client could not pin a request to it, because
        `expectedSnapshotId` / `expectedRulesVersion` / `expectedActivationSequence`
        must each be non-empty and the sequence must be >= 1.  Reporting
        ``ready: true`` for such a version would advertise a service that rejects
        every plan request -- so readiness requires the whole triple, and the gap
        is reported in ``incomplete`` instead of being hidden behind a green flag.
        """
        with self._request_activation_guard():
            with self._lock:
                self._recycle_locked()
                self._check_active_pointer_match_locked()
                context = self._context
                revoked = bool(context is not None
                               and getattr(context, "_revoked", False))
                snapshot_id = _first(context, *_SNAPSHOT_KEYS) if context else None
                rules_version = _first(context, *_RULES_KEYS) if context else None
                sequence = (_first(context, *_SEQUENCE_KEYS)
                            if context else None)
                # 0 is not a valid activation sequence, so it counts as missing.
                if isinstance(sequence, int) and sequence <= 0:
                    sequence = None
                incomplete: list[str] = []
                if context is not None:
                    if not snapshot_id:
                        incomplete.append("snapshotId")
                    if not rules_version:
                        incomplete.append("rulesVersion")
                    if sequence is None:
                        incomplete.append("activationSequence")
                state = {
                    "schema": RUNTIME_STATE_SCHEMA,
                    "snapshotId": snapshot_id,
                    "activationSequence": sequence,
                    "rulesVersion": rules_version,
                    "ready": context is not None and not revoked and not incomplete,
                    # Named explicitly so an operator sees WHY a loaded version is not
                    # being served, rather than a bare `ready: false`.
                    "incomplete": incomplete,
                    "capabilities": self.capabilities(),
                    "preparing": dict(self._preparing),
                    "revoked": revoked,
                    "holdingRequests": (self._refcounts.get(id(context), 0)
                                        if context is not None else 0),
                    "inMemoryRevision": self._revision,
                    "readModelPath": (_first(context, "read_model_path", "readModelPath")
                                      if context else None),
                }
                if self._require_active_pointer_match:
                    state["activePointerConsistent"] = self._active_pointer_error is None
                    if self._active_pointer_error:
                        state["activePointerError"] = self._active_pointer_error
                return state

    def capabilities(self) -> dict[str, Any]:
        return {
            "activationLock": fcntl is not None or msvcrt is not None,
            "writesAllowed": False,
            "requestReferenceCounting": True,
            "readOnlyActivation": True,
        }

    def register_preparing(self, batch_id: str, stage: str = "preparing",
                           detail: Any = None) -> None:
        """Publish a not-yet-active batch in ``state()["preparing"]``."""
        with self._lock:
            self._preparing[str(batch_id)] = {
                "stage": stage,
                "detail": _json_safe(detail),
                "since": _utc_now(),
            }

    def clear_preparing(self, batch_id: str | None = None) -> None:
        with self._lock:
            if batch_id is None:
                self._preparing.clear()
            else:
                self._preparing.pop(str(batch_id), None)

    def revoke(self, reason: str = "") -> dict[str, Any]:
        """Stop *new* requests for the running version (紧急撤销).

        Requests already holding the context keep it and finish against the
        original version; only new acquisitions are refused (《开发文档》4.2).
        """
        with self._lock:
            context = self._context
            if context is not None:
                _note(context, "_revoked", True)
            return {
                "revoked": context is not None,
                "snapshotId": _first(context, *_SNAPSHOT_KEYS) if context else None,
                "reason": reason,
                "revokedAt": _utc_now(),
            }

    def last_activation(self) -> dict[str, Any] | None:
        return dict(self._last_activation) if self._last_activation else None

    def close(self) -> None:
        """Drop the in-memory active reference (shutdown / tests)."""
        with self._lock:
            self._context = None
            self._refcounts.clear()

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return (f"RuntimeManager(root={self._root!r}, "
                f"context={self._context!r})")


def _now() -> float:
    return time.time()

"""Authenticated loopback control channel for a running routing runtime.

This module deliberately exposes no HTTP write route.  The maintenance CLI is
the only durable activator; this private channel lets it preload and swap the
service's in-memory context while the CLI owns the shared activation lock.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Address
from pathlib import Path
import secrets
import tempfile
import threading
import time
from multiprocessing.connection import Client, Listener
from typing import Any, Mapping


CONTROL_SCHEMA = "runtime-control-endpoint@1"
CONTROL_MAX_PREPARED = 4
CONTROL_PREPARED_TTL_SECONDS = 900
# Windows may take over two seconds to refuse an unused loopback port.
# Windows 上空闲的回环端口可能需要两秒以上才返回拒绝连接。
SERVICE_PROBE_TIMEOUT_SECONDS = 5.0 if os.name == "nt" else 2.0


class RuntimeControlError(RuntimeError):
    """The running service is present but cannot be controlled safely."""


def runtime_root_id(root: Any) -> str:
    """Stable, non-reversible identity for the data root on this host."""
    resolved = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(root))))
    return hashlib.sha256(os.fsencode(resolved)).hexdigest()


def _user_scope() -> str:
    uid = getattr(os, "getuid", None)
    identity = f"uid:{uid()}" if callable(uid) else (
        "user:" + os.environ.get("USERNAME", "unknown-user").casefold())
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:16]


def _control_directory() -> Path:
    path = Path(tempfile.gettempdir()) / f"er-runtime-control-{_user_scope()}"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != "nt":
        os.chmod(path, 0o700)
    return path


def _endpoint_path(root: Any) -> Path:
    return _control_directory() / f"{runtime_root_id(root)}.json"


def _write_private_json(path: Path, payload: Mapping[str, Any]) -> None:
    temporary = path.with_name(path.name + ".tmp-" + secrets.token_hex(6))
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    descriptor = os.open(temporary, flags, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(dict(payload), stream, ensure_ascii=False, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        if os.name != "nt":
            os.chmod(temporary, 0o600)
        os.replace(temporary, path)
        if os.name != "nt" and hasattr(os, "O_DIRECTORY"):
            directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
    except BaseException:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise


class _RootControlLock:
    """Keep only one control listener published for a data root."""

    def __init__(self, root: Any):
        self.path = _control_directory() / f"{runtime_root_id(root)}.lock"
        self.handle = None

    def acquire(self) -> None:
        self.handle = open(self.path, "a+b")
        self.handle.seek(0, os.SEEK_END)
        if self.handle.tell() == 0:
            self.handle.write(b"\0")
            self.handle.flush()
        self.handle.seek(0)
        if os.name == "nt":
            import msvcrt
            try:
                msvcrt.locking(self.handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                self.handle.close()
                self.handle = None
                raise RuntimeControlError(
                    "another routing service already owns this data root") from exc
        else:
            import fcntl
            try:
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                self.handle.close()
                self.handle = None
                raise RuntimeControlError(
                    "another routing service already owns this data root") from exc

    def release(self) -> None:
        if self.handle is None:
            return
        try:
            self.handle.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self.handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
        finally:
            self.handle.close()
            self.handle = None


class LocalRuntimeControlServer:
    """Authenticated loopback RPC server owned by one ``server.py`` process."""

    def __init__(self, manager: Any, root: Any):
        self.manager = manager
        self.root = os.path.realpath(os.path.abspath(os.fspath(root)))
        self.root_id = runtime_root_id(self.root)
        self.endpoint_path = _endpoint_path(self.root)
        self.auth_key = secrets.token_bytes(32)
        self._root_lock = _RootControlLock(self.root)
        self._prepared: dict[str, tuple[float, dict[str, Any]]] = {}
        self._prepared_lock = threading.RLock()
        self._stop = threading.Event()
        self._listener = None
        self._thread = None

    def start(self) -> "LocalRuntimeControlServer":
        self._root_lock.acquire()
        try:
            self._listener = Listener(
                address=("127.0.0.1", 0), family="AF_INET", authkey=self.auth_key)
            address = self._listener.address
            if (not isinstance(address, tuple) or len(address) != 2
                    or address[0] not in {"127.0.0.1", "localhost"}):
                raise RuntimeControlError("control listener did not bind to loopback")
            _write_private_json(self.endpoint_path, {
                "schema": CONTROL_SCHEMA,
                "runtimeRootId": self.root_id,
                "host": "127.0.0.1",
                "port": int(address[1]),
                "authKey": base64.urlsafe_b64encode(self.auth_key).decode("ascii"),
                "pid": os.getpid(),
                "startedAt": time.time(),
            })
            self._thread = threading.Thread(
                target=self._serve, name="routing-runtime-control", daemon=True)
            self._thread.start()
            return self
        except BaseException:
            self.close()
            raise

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                connection = self._listener.accept()
            except (OSError, EOFError):
                if self._stop.is_set():
                    return
                time.sleep(0.02)
                continue
            threading.Thread(
                target=self._handle, args=(connection,),
                name="routing-runtime-control-request", daemon=True).start()

    def _handle(self, connection: Any) -> None:
        try:
            request = connection.recv()
            if not isinstance(request, Mapping):
                raise RuntimeControlError("control request must be an object")
            result = self._dispatch(request)
            connection.send({"ok": True, "result": result})
        except Exception as exc:  # contained to this authenticated local request
            try:
                connection.send({"ok": False,
                                 "error": f"{type(exc).__name__}: {exc}"})
            except Exception:
                pass
        finally:
            try:
                connection.close()
            except Exception:
                pass

    def _prune_prepared_locked(self) -> None:
        cutoff = time.monotonic() - CONTROL_PREPARED_TTL_SECONDS
        self._prepared = {
            handle: entry for handle, entry in self._prepared.items()
            if entry[0] >= cutoff
        }

    def _dispatch(self, request: Mapping[str, Any]) -> dict[str, Any]:
        operation = request.get("operation")
        if operation == "ping":
            state_fn = getattr(self.manager, "state", None)
            state = state_fn() if callable(state_fn) else {}
            activation_lock_path = getattr(self.manager, "activation_lock_path", None)
            try:
                activation_lock_relative_path = (
                    os.path.relpath(os.fspath(activation_lock_path), self.root)
                    .replace("\\", "/") if activation_lock_path is not None else None)
            except (OSError, TypeError, ValueError):
                activation_lock_relative_path = None
            return {
                "runtimeRootId": self.root_id,
                "snapshotId": state.get("snapshotId") if isinstance(state, Mapping) else None,
                "rulesVersion": state.get("rulesVersion") if isinstance(state, Mapping) else None,
                "activationSequence": (state.get("activationSequence")
                                       if isinstance(state, Mapping) else None),
                "activationLockRelativePath": activation_lock_relative_path,
            }
        if operation == "prepare":
            pointer = request.get("pointerPayload")
            receipt = request.get("receipt")
            if not isinstance(pointer, Mapping) or not isinstance(receipt, Mapping):
                raise RuntimeControlError("prepare requires pointerPayload and receipt")
            prepare = getattr(self.manager, "prepare_activation_record", None)
            if not callable(prepare):
                raise RuntimeControlError("runtime manager has no activation preflight")
            prepared = prepare(pointer, receipt)
            if not isinstance(prepared, Mapping) or prepared.get("context") is None:
                raise RuntimeControlError("runtime preflight produced no context")
            handle = secrets.token_urlsafe(24)
            with self._prepared_lock:
                self._prune_prepared_locked()
                if len(self._prepared) >= CONTROL_MAX_PREPARED:
                    raise RuntimeControlError("too many unconsumed prepared contexts")
                self._prepared[handle] = (time.monotonic(), dict(prepared))
            context = prepared["context"]
            return {
                "handle": handle,
                "snapshotId": getattr(context, "snapshot_id", None),
                "rulesVersion": getattr(context, "rules_version", None),
            }
        if operation == "apply":
            handle = request.get("handle")
            record = request.get("record")
            if not isinstance(handle, str) or not isinstance(record, Mapping):
                raise RuntimeControlError("apply requires a prepared handle and record")
            with self._prepared_lock:
                self._prune_prepared_locked()
                prepared_entry = self._prepared.get(handle)
            if prepared_entry is None:
                raise RuntimeControlError("prepared runtime handle is missing or expired")
            apply = getattr(self.manager, "apply_activation_record", None)
            if not callable(apply):
                raise RuntimeControlError("runtime manager has no activation swap")
            result = apply(record, prepared_entry[1])
            with self._prepared_lock:
                self._prepared.pop(handle, None)
            return dict(result) if isinstance(result, Mapping) else {"applied": True}
        if operation == "discard":
            handle = request.get("handle")
            if isinstance(handle, str):
                with self._prepared_lock:
                    self._prepared.pop(handle, None)
            return {"discarded": True}
        if operation == "fail-closed":
            fail_closed = getattr(self.manager, "fail_closed_activation", None)
            if not callable(fail_closed):
                raise RuntimeControlError("runtime manager has no fail-closed operation")
            fail_closed()
            return {"revoked": True}
        raise RuntimeControlError(f"unsupported control operation: {operation!r}")

    def close(self) -> None:
        self._stop.set()
        listener = self._listener
        self._listener = None
        if listener is not None:
            try:
                listener.close()
            except OSError:
                pass
        if self._thread is not None and self._thread is not threading.current_thread():
            self._thread.join(timeout=1.0)
        self._thread = None
        try:
            payload = json.loads(self.endpoint_path.read_text(encoding="utf-8"))
            own_key = base64.urlsafe_b64encode(self.auth_key).decode("ascii")
            if payload.get("runtimeRootId") == self.root_id \
                    and payload.get("authKey") == own_key:
                self.endpoint_path.unlink(missing_ok=True)
        except (OSError, ValueError, AttributeError):
            pass
        self._root_lock.release()


_SERVERS_LOCK = threading.RLock()
_SERVERS: dict[str, LocalRuntimeControlServer] = {}


def start_local_runtime_control(manager: Any, root: Any) -> LocalRuntimeControlServer:
    root_id = runtime_root_id(root)
    with _SERVERS_LOCK:
        current = _SERVERS.get(root_id)
        if current is not None:
            if current.manager is not manager:
                raise RuntimeControlError("a different runtime manager already owns this root")
            return current
        server = LocalRuntimeControlServer(manager, root).start()
        _SERVERS[root_id] = server
        return server


def stop_local_runtime_control(root: Any) -> None:
    root_id = runtime_root_id(root)
    with _SERVERS_LOCK:
        server = _SERVERS.pop(root_id, None)
    if server is not None:
        server.close()


def local_runtime_control_ready(root: Any) -> bool:
    with _SERVERS_LOCK:
        server = _SERVERS.get(runtime_root_id(root))
        return server is not None and not server._stop.is_set()


class RuntimeManagerClient:
    """Proxy exposing the activator's narrow runtime-manager callback surface."""

    def __init__(self, endpoint: Mapping[str, Any]):
        if endpoint.get("schema") != CONTROL_SCHEMA:
            raise RuntimeControlError("local runtime control descriptor has an unknown schema")
        self.root_id = endpoint.get("runtimeRootId")
        self.address = (str(endpoint.get("host")), int(endpoint.get("port")))
        try:
            self.auth_key = base64.urlsafe_b64decode(str(endpoint["authKey"]).encode("ascii"))
        except (KeyError, ValueError) as exc:
            raise RuntimeControlError("local runtime control descriptor has no valid key") from exc
        if len(self.auth_key) < 32:
            raise RuntimeControlError("local runtime control key is too short")

    def _request(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        try:
            connection = Client(self.address, family="AF_INET", authkey=self.auth_key)
            try:
                connection.send(dict(payload))
                response = connection.recv()
            finally:
                connection.close()
        except (OSError, EOFError, ValueError) as exc:
            raise RuntimeControlError(
                f"local runtime control request failed: {type(exc).__name__}: {exc}") from exc
        if not isinstance(response, Mapping) or response.get("ok") is not True:
            detail = response.get("error") if isinstance(response, Mapping) else None
            raise RuntimeControlError(str(detail or "invalid runtime control response"))
        result = response.get("result")
        if not isinstance(result, Mapping):
            raise RuntimeControlError("runtime control response has no result object")
        return dict(result)

    def ping(self) -> dict[str, Any]:
        response = self._request({"operation": "ping"})
        if response.get("runtimeRootId") != self.root_id:
            raise RuntimeControlError("runtime control answered for a different data root")
        return response

    def prepare_activation_record(self, pointer_payload: Mapping[str, Any],
                                  receipt: Mapping[str, Any]) -> dict[str, Any]:
        return self._request({"operation": "prepare",
                              "pointerPayload": dict(pointer_payload),
                              "receipt": dict(receipt)})

    def apply_activation_record(self, record: Mapping[str, Any],
                                prepared: Mapping[str, Any]) -> dict[str, Any]:
        handle = prepared.get("handle")
        if not isinstance(handle, str):
            raise RuntimeControlError("prepared runtime response has no handle")
        return self._request({"operation": "apply", "handle": handle,
                              "record": dict(record)})

    def discard_activation_record(self, prepared: Mapping[str, Any]) -> None:
        handle = prepared.get("handle")
        if isinstance(handle, str):
            self._request({"operation": "discard", "handle": handle})

    def fail_closed_activation(self) -> None:
        self._request({"operation": "fail-closed"})


def _service_probe(host: str, port: int) -> dict[str, Any] | None:
    # A control probe must never cross a proxy or follow a redirect.
    # 维护探测只访问指定的本机端口，不经过代理，也不跟随重定向。
    try:
        address = IPv4Address("127.0.0.1" if host == "localhost" else host)
    except ValueError as exc:
        raise RuntimeControlError("maintenance control probe must use loopback") from exc
    if not address.is_loopback:
        raise RuntimeControlError("maintenance control probe must use loopback")
    connection = HTTPConnection(str(address), port, timeout=SERVICE_PROBE_TIMEOUT_SECONDS)
    try:
        try:
            connection.connect()
        except ConnectionRefusedError:
            return None
        connection.request("GET", "/api/runtime/state", headers={"Accept": "application/json"})
        with connection.getresponse() as response:
            if response.status != 200:
                raise RuntimeControlError(f"runtime state probe returned HTTP {response.status}")
            raw = response.read(1024 * 1024 + 1)
    except (HTTPException, OSError) as exc:
        raise RuntimeControlError(
            f"cannot determine whether the configured service is running: {exc}") from exc
    finally:
        connection.close()
    if len(raw) > 1024 * 1024:
        raise RuntimeControlError("runtime state response exceeds 1 MiB")
    try:
        state = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeControlError("runtime state response is not valid JSON") from exc
    if not isinstance(state, dict):
        raise RuntimeControlError("runtime state response must be an object")
    return state


def client_for_running_service(root: Any, config: Any) -> RuntimeManagerClient | None:
    """Return a verified live-service proxy, or ``None`` only on refusal.

    Any responding, timing-out, misidentified, or partially upgraded service is
    an error.  It must never silently fall back to offline pointer activation.
    """
    if not isinstance(config, Mapping):
        raise RuntimeControlError("maintenance config must be a mapping")
    host = str(config.get("listenHost", ""))
    try:
        port = int(config.get("listenPort"))
    except (TypeError, ValueError) as exc:
        raise RuntimeControlError("maintenance config has no explicit listenPort") from exc
    if port < 1 or port > 65535:
        raise RuntimeControlError("maintenance listenPort is outside the valid range")
    state = _service_probe(host, port)
    if state is None:
        return None
    expected_root_id = runtime_root_id(root)
    if state.get("runtimeRootId") != expected_root_id:
        raise RuntimeControlError(
            "a service is listening but its data-root identity does not match this CLI root")
    capabilities = state.get("capabilities")
    if not isinstance(capabilities, Mapping) \
            or capabilities.get("localMaintenanceControl") is not True:
        raise RuntimeControlError(
            "the matching service is running without its protected local control channel")
    endpoint_path = _endpoint_path(root)
    try:
        if os.name != "nt" and endpoint_path.stat().st_mode & 0o077:
            raise RuntimeControlError("runtime control descriptor permissions are not private")
        endpoint = json.loads(endpoint_path.read_text(encoding="utf-8"))
    except RuntimeControlError:
        raise
    except (OSError, ValueError) as exc:
        raise RuntimeControlError(
            "the service advertises control, but its private descriptor is unreadable") from exc
    if endpoint.get("runtimeRootId") != expected_root_id:
        raise RuntimeControlError("runtime control descriptor belongs to another data root")
    client = RuntimeManagerClient(endpoint)
    status = client.ping()
    if status.get("activationLockRelativePath") != \
            ".local-work/data-maintenance/activation.lock":
        raise RuntimeControlError(
            "the service and maintenance command do not share the same activation lock")
    return client

"""Read and verify one pinned generation. 读取并核验一次请求所固定的版本。"""

from __future__ import annotations

from collections import OrderedDict
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import re
import threading
import time

SCHEMA = "elden-ring-artifact-snapshot@1"
SNAPSHOT_DIRNAME = ".local-work/artifact-snapshots"
ACTIVE_NAME = "active.json"
GENERATION_DIRNAME = "generations"
CANDIDATE_NAME = "candidate.json"
FORMAT_VERSION = 1
CANDIDATE_FIELDS = (
    "schema", "snapshotId", "generationPath", "files", "label", "formatVersion",
    "minReaderVersion", "programVersion", "toolVersion", "rulesVersion",
)
DIGEST = re.compile("[0-9a-f]{64}")


def canonical_relative(path: str | Path) -> str:
    """Require one portable spelling for every logical name. 每个逻辑名称只接受一种可移植写法。"""
    name = path.as_posix() if isinstance(path, Path) else path
    if (not isinstance(name, str) or any(c in name for c in ("\0", ":", "\\"))
            or any(part in ("", ".", "..") or part.endswith((" ", ".")) for part in name.split("/"))):
        raise ValueError(f"invalid artifact path: {path!r}")
    return name


def native_path(path: Path) -> Path:
    """Keep long Windows prefixes out of manifests. Windows 的长路径前缀只用于本机读写。"""
    text = str(path)
    if os.name != "nt" or len(text) < 260 or text.startswith("\\\\?\\"):
        return path
    if not path.is_absolute():
        raise ValueError("long paths require an absolute root")
    return Path("\\\\?\\UNC\\" + text[2:] if text.startswith("\\\\") else "\\\\?\\" + text)


def within(root: Path, name: str | Path) -> Path:
    """Block links to other inputs, including links inside a generation. 禁止跨目录和版本内的链接替换。"""
    target = native_path(root / canonical_relative(name))
    if target.resolve() != target:
        raise ValueError(f"artifact path follows a link: {name}")
    return target


def sha256_file(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def canonical_bytes(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def content_digest(value: dict) -> str:
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def snapshot_content_id(files: dict) -> str:
    return content_digest({name: entry["sha256"] for name, entry in files.items()})


def candidate_digest(payload: dict) -> str:
    # Activation receipts and sequence numbers follow acceptance and stay outside the sealed candidate.
    # 验收后才生成启用记录与序号，候选摘要不包含这些字段。
    return content_digest({name: payload[name] for name in CANDIDATE_FIELDS})


def _distinct(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate manifest key: {key!r}")
        result[key] = value
    return result


def read_manifest(path: Path) -> dict:
    payload = json.loads(path.read_bytes(), object_pairs_hook=_distinct)
    if not isinstance(payload, dict):
        raise ValueError("snapshot manifest is not an object")
    return payload


def _generation_root(root: Path, payload: dict) -> Path:
    name = payload.get("generationPath")
    prefix = f"{SNAPSHOT_DIRNAME}/{GENERATION_DIRNAME}/"
    if not isinstance(name, str) or not name.startswith(prefix) or "/" in name[len(prefix):]:
        raise ValueError("artifact snapshot points outside ignored generations")
    generation = within(root.resolve(), name)
    snapshot = payload.get("snapshotId")
    if not isinstance(snapshot, str) or not DIGEST.fullmatch(snapshot):
        raise ValueError("artifact snapshot id is invalid")
    if generation.name.split("-", 1)[0] != snapshot[:16]:
        raise ValueError("snapshot id does not match the generation directory")
    if not generation.is_dir():
        raise FileNotFoundError(f"missing generation: {name}")
    return generation


def _check_header(root: Path, payload: dict, *, legacy: bool = False) -> Path:
    if not isinstance(payload, dict) or payload.get("schema") != SCHEMA:
        raise ValueError("invalid artifact snapshot schema")
    files = payload.get("files")
    if not isinstance(files, dict) or not files:
        raise ValueError("empty artifact snapshot")
    legacy = legacy and not any(key in payload for key in ("formatVersion", "minReaderVersion", "candidateDigest"))
    seen = {CANDIDATE_NAME}
    for name, metadata in files.items():
        path = canonical_relative(name).casefold()
        if path in seen:
            raise ValueError(f"duplicate artifact name: {name}")
        seen.add(path)
        if not isinstance(metadata, dict) or not DIGEST.fullmatch(str(metadata.get("sha256", ""))):
            raise ValueError(f"invalid artifact hash: {name}")
        if legacy:
            if set(metadata) != {"sha256"}:
                raise ValueError("invalid legacy file record")
        elif (set(metadata) != {"sha256", "size"} or type(metadata["size"]) is not int
              or metadata["size"] < 0):
            raise ValueError(f"invalid artifact length: {name}")
    if snapshot_content_id(files) != payload.get("snapshotId"):
        raise ValueError("artifact snapshot id does not describe its own files")
    generation = _generation_root(root, payload)
    if not legacy:
        for name in ("formatVersion", "minReaderVersion"):
            if type(payload.get(name)) is not int or payload[name] != FORMAT_VERSION:
                raise ValueError(f"incompatible {name}")
        for name in ("label", "programVersion", "toolVersion", "rulesVersion"):
            if not isinstance(payload.get(name), str) or not payload[name].strip():
                raise ValueError(f"missing {name}")
        if payload.get("candidateDigest") != candidate_digest(payload):
            raise ValueError("candidate digest mismatch")
        sealed = {key: payload[key] for key in (*CANDIDATE_FIELDS, "candidateDigest")}
        if within(generation, CANDIDATE_NAME).read_bytes() != canonical_bytes(sealed) + b"\n":
            raise ValueError("sealed candidate mismatch")
    return generation


def _identity(path: Path):
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


class IntegrityVerificationCache:
    """Share one hash across concurrent reads of unchanged bytes. 同一文件未变时，并发读取共用一次校验。"""

    def __init__(self, capacity: int = 128):
        if capacity < 1:
            raise ValueError("cache capacity must be positive")
        self.capacity = capacity
        self._entries = OrderedDict()
        self._lock = threading.RLock()

    def verify(self, path: Path, expected: str, size: int | None = None) -> None:
        with self._lock:
            before = _identity(path)
            if size is not None and before[2] != size:
                raise ValueError(f"artifact length mismatch: {path.name}")
            key = (path, expected, before)
            if key in self._entries:
                self._entries.move_to_end(key)
                return
            if sha256_file(path) != expected:
                raise ValueError(f"active artifact hash mismatch: {path.name}")
            if _identity(path) != before:
                raise ValueError(f"artifact changed while verifying: {path.name}")
            self._entries[key] = None
            if len(self._entries) > self.capacity:
                self._entries.popitem(last=False)


def _verify(cache, generation, relative, metadata):
    path = within(generation, relative)
    if not path.is_file():
        raise FileNotFoundError(f"missing artifact: {relative}")
    cache.verify(path, metadata["sha256"], metadata.get("size"))
    return path


def validate_manifest(root: Path, payload: dict) -> dict:
    """Recheck every candidate byte, bypassing runtime caches. 每次验收都重新核对清单和全部文件。"""
    generation = _check_header(root, payload)
    cache = IntegrityVerificationCache(1)
    for name, metadata in payload["files"].items():
        _verify(cache, generation, name, metadata)
    return payload


class GenerationArtifactCache(IntegrityVerificationCache):
    """Resolve only registered members of a pinned snapshot. 只读取已固定版本登记的文件。"""

    def verified_path(self, root: Path, payload: dict, relative: str | Path) -> Path:
        name = canonical_relative(relative)
        if not payload or name not in payload.get("files", {}):
            raise FileNotFoundError(f"artifact is not in active snapshot: {name}")
        return _verify(self, _generation_root(root, payload), name, payload["files"][name])


class ActiveManifestCache:
    """Capture one pointer across atomic replacements. 按文件身份识别活动指针的原子替换。"""

    def __init__(self, capacity: int = 8):
        if capacity < 1:
            raise ValueError("cache capacity must be positive")
        self.capacity = capacity
        self._entries = OrderedDict()
        self._lock = threading.RLock()

    def load(self, root: Path) -> dict | None:
        active = within(root.resolve(), f"{SNAPSHOT_DIRNAME}/{ACTIVE_NAME}")
        try:
            before = _identity(active)
        except FileNotFoundError:
            return None
        key = (active, before)
        with self._lock:
            if key not in self._entries:
                payload = read_manifest(active)
                _check_header(root, payload, legacy=True)
                if _identity(active) != before:
                    raise OSError("active manifest changed during capture")
                self._entries[key] = payload
                if len(self._entries) > self.capacity:
                    self._entries.popitem(last=False)
            self._entries.move_to_end(key)
            return deepcopy(self._entries[key])


RUNTIME_ACTIVE_MANIFEST_CACHE = ActiveManifestCache()
RUNTIME_GENERATION_ARTIFACT_CACHE = GenerationArtifactCache(256)


def load_active_artifact_manifest(root: Path, *, attempts: int = 5) -> dict | None:
    for attempt in range(max(1, attempts)):
        try:
            return RUNTIME_ACTIVE_MANIFEST_CACHE.load(root)
        except (OSError, json.JSONDecodeError):
            if attempt + 1 >= attempts:
                raise
            time.sleep(0.01 * (attempt + 1))


def active_artifact_path_from_manifest(root: Path, payload: dict | None, relative: str | Path, *,
                                       generation_cache: GenerationArtifactCache | None = None) -> Path:
    if payload is None:
        raise FileNotFoundError(f"no active artifact snapshot for {relative}")
    return (generation_cache or RUNTIME_GENERATION_ARTIFACT_CACHE).verified_path(root, payload, relative)


def active_artifact_path(root: Path, relative: str | Path) -> Path:
    return active_artifact_path_from_manifest(root, load_active_artifact_manifest(root), relative)

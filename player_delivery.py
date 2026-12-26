"""Resolve registered walks and their map images. 按目录解析路线与底图。"""

import json
import re
from pathlib import Path

from scripts.snapshot_reader import (
    CANDIDATE_NAME, active_artifact_path_from_manifest, load_active_artifact_manifest, within,
)
from scripts.walk_index import site_levels

MAP_PREFIX = "/assets/maps/"
PLAYER_ASSETS = frozenset({
    "player.js", "player-progress.js", "navigation.js", "player.css",
    "finds.js", "source-view.js", "grace-view.js",
})
# Include only runtime modules. Adding a tracked experiment must never publish it.
# 只登记运行时模块，新增的实验文件不会随版本库自动发布。
PLAYER_CODE = PLAYER_ASSETS | {
    "index.html", "server.py", "player_delivery.py", "player_entity_read_model.py",
    "condition_contract.py", "scripts/snapshot_reader.py", "scripts/walk_index.py",
    "routing/__init__.py", "routing/contract.py", "routing/explanation.py", "routing/graph.py",
    "routing/planner.py", "routing/runtime.py", "routing/runtime_control.py", "routing/service.py",
    "start.bat", "启动离线导航.bat", "LICENSE",
}
SECTIONS = {"player-search": ("labels",), "player-sources": ("items", "sites", "sources")}
REGISTRIES = {
    "player-guide": ("guides", r"[a-z]{1,32}"),
    "player-trails": ("items", r"walk-[0-9a-f]{10}"),
    "walk-index": ("routes", r"walk-[0-9a-f]{14}"),
    "grace-walks": ("routes", r"grace-[0-9a-f]{14}"),
}


def map_root(root: Path) -> Path:
    public = root / "assets/maps"
    return public if public.is_dir() else root / ".local-assets/maps"


def map_urls(root: Path) -> frozenset[str]:
    """Expose only the planes declared by the player guide. 只开放玩家指引登记的底图。"""
    assets = json.loads((root / "data/player-guide.json").read_bytes())["assets"]
    if not isinstance(assets, dict) or set(assets) != {"M00", "M01", "M10"}:
        raise ValueError("Expected surface, underground and shadow maps")
    names = set()
    for plane, row in assets.items():
        if not isinstance(row, list) or len(row) != 5:
            raise ValueError(f"Invalid map record: {plane}")
        image, width, height, x, y = row
        if (not isinstance(image, str) or not image.startswith(MAP_PREFIX)
                or not re.fullmatch(r"(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.webp", image[len(MAP_PREFIX):])
                or not all(type(value) is int for value in (width, height, x, y))
                or min(width, height) <= 0 or image in names):
            raise ValueError(f"Invalid map asset: {plane}")
        names.add(image)
    return frozenset(names)


def registered_routes(stem: str, data: dict, *, strict: bool):
    """Map every registered walk to its starting grace. 为每条登记路线确定出发赐福。"""
    section, pattern = REGISTRIES[stem]
    rows = data.get(section)
    if not isinstance(rows, dict) or (strict and not rows):
        raise ValueError(f"{stem}: invalid {section}")
    registry = dict(rows)
    if stem == "walk-index":
        partial = data.get("partialRoutes", {})
        if not isinstance(partial, dict) or registry.keys() & partial.keys():
            raise ValueError(f"{stem}: invalid partialRoutes")
        registry.update(partial)
    if stem == "grace-walks":
        if strict:
            pairs = data.get("pairs")
            if not isinstance(pairs, dict) or any(not isinstance(pair, dict) for pair in pairs.values()):
                raise ValueError(f"{stem}: invalid pairs")
            if {key for pair in pairs.values() for key in pair.values()} != registry.keys():
                raise ValueError(f"{stem}: inconsistent pairs")
        variants = data.get("crater", {})
        if not isinstance(variants, dict):
            raise ValueError(f"{stem}: invalid crater")
        for base, row in variants.items():
            if (base in rows and re.fullmatch(pattern, base) and isinstance(row, list)
                    and len(row) == 3 and isinstance(row[0], str)):
                if row[0] in registry:
                    raise ValueError(f"{stem}: duplicate variant {row[0]}")
                registry[row[0]] = rows[base]
            elif strict:
                raise ValueError(f"{stem}: invalid crater route for {base}")
    for key, row in registry.items():
        if re.fullmatch(pattern, key):
            if isinstance(row, dict):
                origin = row.get("origin")
            else:
                origin = row[0] if isinstance(row, list) and row else None
            if not isinstance(origin, str) or not origin:
                raise ValueError(f"{stem}: missing origin for {key}")
            yield key, origin
        elif strict:
            raise ValueError(f"{stem}: invalid route {key!r}")


def read_registries(root: Path, snapshot: dict | None) -> tuple[dict, dict[str, str]]:
    """Read the exact same route set for local staging and static packs.
    本机装配与静态分包按同一套登记规则读取路线。
    """
    registries, starts = {}, {}
    for stem in (*SECTIONS, *REGISTRIES):
        path = f"data/{stem}.json"
        if snapshot is None and stem not in REGISTRIES:
            continue
        try:
            data = json.loads(within(root, path).read_bytes())
            if not isinstance(data, dict):
                raise ValueError(f"{path}: expected an object")
            if snapshot is not None:
                fields = ("snapshotId",) if stem == "walk-index" else ("snapshotId", "rulesVersion", "activationSequence")
                for field in fields:
                    if field not in snapshot or data.get(field) != snapshot[field]:
                        raise ValueError(f"{path}: mismatched {field}")
                for field in SECTIONS.get(stem, ()):
                    if not isinstance(data.get(field), dict) or not data[field]:
                        raise ValueError(f"{path}: invalid {field}")
                if stem == "player-sources" and len(data["sources"]) != data.get("sourceCount"):
                    raise ValueError(f"{path}: inconsistent sourceCount")
            if stem in REGISTRIES:
                rows = dict(registered_routes(stem, data, strict=snapshot is not None))
                if starts.keys() & rows.keys():
                    raise ValueError(f"{path}: duplicate route registration")
                starts.update(rows)
            registries[stem] = data
        except (OSError, ValueError):
            if snapshot is not None:
                raise
    if snapshot is not None:
        site_levels(registries["walk-index"], set(registries["player-sources"]["sites"]))
    return registries, starts


def player_files(root: Path, *, snapshot: dict | None = None) -> frozenset[str]:
    registries, starts = read_registries(root, snapshot)
    names = {f"data/{stem}.json" for stem in SECTIONS.keys() | registries.keys()}
    names.update(f"data/route-{key}.json" for key in starts)
    return PLAYER_ASSETS | names


def read_walk(root: Path, key: str, origin: str, snapshot: str, guides: dict) -> bytes:
    name = f"data/route-{key}.json"
    body = within(root, name).read_bytes()
    try:
        row = json.loads(body)
    except ValueError as exc:
        raise ValueError(f"{name}: {exc}") from exc
    if (not isinstance(row, dict) or row.get("version") != snapshot or row.get("id") != key
            or not isinstance(row.get("parts"), list) or not row["parts"]):
        raise ValueError(f"{name}: invalid route or snapshot")
    if row.get("origin", origin if key in guides else None) != origin:
        raise ValueError(f"{name}: route origin changed")
    return body


def delivery_data(root: Path, snapshot: dict):
    """Yield the files used by local staging and its audit.
    本机装配和逐文件核查共用同一份清单。
    """
    for name in sorted(player_files(root, snapshot=snapshot) - PLAYER_ASSETS):
        yield Path(name), within(root, name)
    for url in sorted(map_urls(root)):
        relative = url.removeprefix(MAP_PREFIX)
        yield Path("assets/maps") / relative, within(map_root(root), relative)
    generation = Path(snapshot["generationPath"])
    for name in sorted(snapshot["files"]):
        yield generation / name, active_artifact_path_from_manifest(root, snapshot, name)
    if "candidateDigest" in snapshot:
        yield generation / CANDIDATE_NAME, within(root, generation / CANDIDATE_NAME)
    pointer = Path(".local-work/artifact-snapshots/active.json")
    if load_active_artifact_manifest(root) != snapshot:
        raise RuntimeError("Release source changed during copy")
    yield pointer, within(root, pointer)


def verify_stage(stage_root: Path) -> None:
    """Follow every registered route in one generation. 逐条核对同一版本登记的路线。"""

    root = stage_root.resolve()
    active = load_active_artifact_manifest(root)
    if not active or not active["files"]:
        raise FileNotFoundError("Missing active snapshot")
    for path in active["files"]:
        active_artifact_path_from_manifest(root, active, path)

    images = map_urls(root)
    for url in images:
        image = map_root(root) / url.removeprefix(MAP_PREFIX)
        if not image.is_file() or not image.stat().st_size:
            raise FileNotFoundError(image)
    guide = json.loads((root / "data/player-guide.json").read_bytes())
    if not guide.get("assets") or any(row[0] not in images for row in guide["assets"].values()):
        raise ValueError("player-guide: unregistered map image")

    registries, starts = read_registries(root, active)
    for path in sorted(PLAYER_ASSETS | {"index.html"}):
        file = within(root, path)
        if not file.is_file() or not file.stat().st_size:
            raise FileNotFoundError(file)
    for key, origin in sorted(starts.items()):
        read_walk(root, key, origin, active["snapshotId"], registries["player-guide"]["guides"])
    if load_active_artifact_manifest(root) != active:
        raise RuntimeError("Active snapshot changed during verification")

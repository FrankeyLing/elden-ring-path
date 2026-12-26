from __future__ import annotations

import argparse
import base64
import binascii
import copy
import gzip
from functools import lru_cache
import hashlib
import json
import math
import os
import re
import select
import socket
import sqlite3
import sys
import threading
import time
import webbrowser
from collections import Counter, OrderedDict, deque
from html import escape
from http import HTTPStatus
from io import BytesIO
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from typing import NamedTuple
from urllib.parse import parse_qs, unquote, urlencode, urlparse

from player_entity_read_model import (
    ENDPOINT_PAGE_DEFAULT,
    ENDPOINT_PAGE_MAX,
    RELATION_PAGE_DEFAULT,
    RELATION_PAGE_MAX,
    SEARCH_LIMIT_DEFAULT,
    SEARCH_LIMIT_MAX,
    connect_read_only,
    load_entity,
    page_value,
    search_entities,
)
from condition_contract import evaluate_condition
from player_delivery import MAP_PREFIX, map_root, map_urls, player_files


ROOT = (
    Path(sys.executable).resolve().parent
    if getattr(sys, "frozen", False)
    else Path(__file__).resolve().parent
)
sys.path.insert(0, str(ROOT / "scripts"))
from scripts.snapshot_reader import (
    active_artifact_path_from_manifest,
    load_active_artifact_manifest,
)

# ---------------------------------------------------------------------------
# Formal routing service integration (contract §7, 2号契约 §7).
#
# ``routing.contract`` / ``routing.runtime`` / ``routing.service`` are developed
# in parallel by other domains and may not exist yet.  Every import here is
# therefore defensive: an integration-phase ``ImportError`` must NEVER stop
# ``server.py`` from starting, because the existing page / catalog / read-model
# endpoints are still the product's live read path.  A missing module is
# reported at request time as 503 ``no_ready_version`` (development document
# §7.4: "服务尚无完整可用版本或暂不可用 -> 503；显示服务状态，不转用浏览器旧引擎").
#
# Hard boundary (contract §1): the algorithm never lives here.  server.py may
# only import ``routing.contract`` / ``routing.runtime`` / ``routing.service``;
# ``routing.graph`` / ``routing.planner`` / ``routing.explanation`` and
# ``data_maintenance.*`` are deliberately NOT imported by this module.
# ---------------------------------------------------------------------------

try:  # pragma: no cover - presence depends on the parallel integration state
    from routing import contract as routing_contract
except ImportError:  # pragma: no cover
    routing_contract = None

try:  # pragma: no cover - presence depends on the parallel integration state
    from routing import runtime as routing_runtime
except ImportError:  # pragma: no cover
    routing_runtime = None

try:  # pragma: no cover - optional until the protected local bridge is integrated
    from routing import runtime_control
except ImportError:  # pragma: no cover
    runtime_control = None

try:  # pragma: no cover - presence depends on the parallel integration state
    from routing import service as routing_service
except ImportError:  # pragma: no cover
    routing_service = None


# Fallbacks used only when ``routing.contract`` is unavailable.  They mirror the
# frozen constant values in that module so ``server.py`` still emits the exact
# contracted error codes and statuses while another domain has not landed yet.
_FALLBACK_ERROR_CODES = {
    "invalid_schema": "invalid_schema",
    "invalid_field": "invalid_field",
    "invalid_value": "invalid_value",
    "oversized_request": "oversized_request",
    "duplicate_field": "duplicate_field",
    "malformed_json": "malformed_json",
    "object_not_found": "object_not_found",
    "version_conflict": "version_conflict",
    "state_conflict": "state_conflict",
    "queue_full": "queue_full",
    "no_ready_version": "no_ready_version",
}


def _contract_error_code(names: tuple[str, ...], fallback: str) -> str:
    """Resolve one contract error-code constant, falling back to its frozen value."""
    if routing_contract is not None:
        for name in names:
            value = getattr(routing_contract, name, None)
            if isinstance(value, str) and value:
                return value
    return _FALLBACK_ERROR_CODES.get(fallback, fallback)


def _contract_constant(name: str, fallback):
    """Resolve one non-error contract constant, falling back to its frozen value."""
    if routing_contract is not None:
        value = getattr(routing_contract, name, None)
        if value is not None:
            return value
    return fallback


ERROR_INVALID_SCHEMA = _contract_error_code(("ERROR_INVALID_SCHEMA",), "invalid_schema")
ERROR_INVALID_FIELD = _contract_error_code(("ERROR_INVALID_FIELD",), "invalid_field")
ERROR_INVALID_VALUE = _contract_error_code(("ERROR_INVALID_VALUE",), "invalid_value")
ERROR_OVERSIZED_REQUEST = _contract_error_code(("ERROR_OVERSIZED_REQUEST",), "oversized_request")
ERROR_DUPLICATE_FIELD = _contract_error_code(("ERROR_DUPLICATE_FIELD",), "duplicate_field")
ERROR_MALFORMED_JSON = _contract_error_code(("ERROR_MALFORMED_JSON",), "malformed_json")
ERROR_OBJECT_NOT_FOUND = _contract_error_code(("ERROR_OBJECT_NOT_FOUND",), "object_not_found")
ERROR_VERSION_CONFLICT = _contract_error_code(("ERROR_VERSION_CONFLICT",), "version_conflict")
ERROR_STATE_CONFLICT = _contract_error_code(("ERROR_STATE_CONFLICT",), "state_conflict")
ERROR_QUEUE_FULL = _contract_error_code(("ERROR_QUEUE_FULL",), "queue_full")
ERROR_NO_READY_VERSION = _contract_error_code(("ERROR_NO_READY_VERSION",), "no_ready_version")

# Preference weights are owned by ``routing.contract``; the frozen page weights
# are duplicated here only as the fallback for ``/api/routes/options`` before
# that module lands.  They are existing scoring weights, not measured seconds.
PREFERENCE_WEIGHTS = _contract_constant(
    "PREFERENCE_WEIGHTS", {"balanced": 2.0, "fast": 0.35, "safe": 5.5}
)



@lru_cache(maxsize=1)
def product_map_asset_urls() -> frozenset[str]:
    try:
        return map_urls(ROOT)
    except (OSError, ValueError, KeyError, TypeError):
        return frozenset()


SUPPORTED_ACQUISITION_CONDITION_MODES = {
    "none", "all_of", "any_of", "not", "fact", "phase", "mutually_exclusive", "unknown",
}


def evaluate_acquisition_condition(
    condition: dict[str, object] | None,
    known_entity_ids: set[str] | None = None,
    facts: dict[str, bool] | None = None,
    phases: dict[str, str | list[str]] | list[str] | None = None,
    definitions: dict[str, dict[str, object]] | None = None,
    active_condition_ids: set[str] | None = None,
) -> dict[str, object]:
    """Evaluate an acquisition prerequisite using the shared tri-state contract."""
    result = evaluate_condition(
        condition,
        known_entity_ids=known_entity_ids,
        facts=facts,
        phases=phases,
        definitions=definitions,
        active_condition_ids=active_condition_ids,
    )
    if isinstance(condition, dict) and "requiredEntityIds" in condition:
        result.setdefault("requiredEntityIds", [
            str(value) for value in condition.get("requiredEntityIds", [])
            if isinstance(value, str) and value
        ])
    return result
PACKAGES_DIR = ROOT / "data" / "v1" / "packages"
PACKAGE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


CATALOG_FILE = ROOT / "data" / "v1" / "entities" / "sites-of-grace.json"
ABSTRACT_TOPOLOGY_ENTITY_EDGE_LIMIT = 2000
PLAYER_ENTITY_INDEX_FILE = ROOT / "data" / "v1" / "entities" / "player-entity-index.json"
ARTIFACT_READ_MODEL_PATH = ".local-work/read-model/player-entity-read-model.sqlite3"
PLAYER_ENTITY_READ_MODEL_CACHE_CAPACITY = 64
# Byte budget as well as an entry budget: a single detail page may be as large
# as the page contract allows (measured up to ~19.5 MiB), so an entry-count-only
# bound could pin hundreds of MiB of payload in one idle process.
#
# 96 MiB, raised from 64 MiB, because 64 caused live THRASHING rather than a smaller
# cache. The full-relations entity loads used by the topology/abstract-route paths are
# large (item_mushroom 39.0 MiB estimated, item_erdleaf_flower 27.6 MiB), so the two
# most-used large entities sum to 66.6 MiB and could never coexist under a 64 MiB budget:
# alternating between them evicted each other and every call paid the full model load.
# Measured by driving the real handler over mushroom/erdleaf/mushroom/erdleaf/mushroom:
#
#     budget  64 MiB -> 1625, 1100, 1614,  985, 1595 ms   entries=1  (never hits)
#     budget  80 MiB -> 1396,  845,  332,  218,  387 ms   entries=2  (hits)
#     budget  96 MiB -> 1383,  954,  498,  261,  505 ms   entries=2  (hits)
#     budget 128 MiB -> 2846, 2018,  489,  409,  393 ms   entries=2  (no better)
#
# 80 MiB is the smallest value that fixes it; 96 MiB is chosen for headroom without
# approaching the saturated 128 MiB, which bought nothing. The bound stays a real bound:
# the four largest entities are still refused outright at 94-117 MiB estimated, so this
# admits ONE additional large entry, not an unbounded number. Peak process RSS under
# concurrent load was measured at 133 MiB with the smaller budget, so a modest rise in a
# budget expressed in estimated-heap units does not translate into hundreds of MiB.
PLAYER_ENTITY_READ_MODEL_CACHE_MAX_BYTES = 96 * 1024 * 1024
PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES = 0
# Encoded (gzipped) topology responses, keyed by generation + entity + world state.
#
# Measured: a repeat topology request re-ran build (89 ms) + json.dumps (251 ms) + gzip
# (98 ms) = 438 ms, even though the underlying entity load was already cached - only the
# ENTITY was cached, not the response. Caching the gzip BYTES is the best single artifact:
#   artifact sizes : identity 11.83 MiB  gzip 0.39 MiB  (30x smaller)
#   gzip client    :   0.0 ms   (serve the stored bytes)
#   non-gzip client:  19.1 ms   (gunzip, still far cheaper than re-dumping at 251 ms)
# so 0.39 MiB in the cache replaces 438 ms of work per repeat, and even the fallback path
# is 13x cheaper than today. Bounded by both count and bytes below.
TOPOLOGY_RESPONSE_CACHE: "OrderedDict[tuple, bytes]" = OrderedDict()
TOPOLOGY_RESPONSE_CACHE_BYTES = 0
TOPOLOGY_RESPONSE_CACHE_CAPACITY = 64
# 64 MiB of ENCODED bytes covers ~164 maximum-size topology responses, so it is generous
# while remaining an explicit bound rather than an unbounded dict.
TOPOLOGY_RESPONSE_CACHE_MAX_BYTES = 64 * 1024 * 1024
TOPOLOGY_RESPONSE_CACHE_LOCK = threading.RLock()
PLAYER_ENTITY_READ_MODEL_CONNECTION_LOCK = threading.Lock()
# Bounded pool of open read-model connections, keyed by generation fingerprint.
# Whole generations are retired together so no reader can observe a half-open
# generation, and the number of simultaneously open 814 MiB views stays small.
PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL: OrderedDict = OrderedDict()
PLAYER_ENTITY_READ_MODEL_GENERATION_LIMIT = 3
# One generation may hold this many SQLite connections; each is borrowed
# exclusively by one request, so this is the real read-parallelism bound.
PLAYER_ENTITY_READ_MODEL_CONNECTION_LIMIT = 8
PLAYER_ENTITY_READ_MODEL_BORROW_TIMEOUT = 30.0
PLAYER_ENTITY_READ_MODEL_CACHE_LOCK = threading.Lock()
# Coalesces concurrent misses of one cache key so a burst of identical requests
# materialises the page once instead of once per caller.
PLAYER_ENTITY_READ_MODEL_INFLIGHT: dict = {}
PLAYER_ENTITY_READ_MODEL_THREAD_STATE = threading.local()
RUNTIME_READ_CONTEXT_STATE = threading.local()
PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE = OrderedDict()
RUNTIME_JSON_CACHE_CAPACITY = 32
RUNTIME_JSON_CACHE_LOCK = threading.RLock()
RUNTIME_JSON_CACHE = OrderedDict()
# Generation-scoped index of the acquisition bridge: relation id -> anchored record ids.
#
# The bridge payload is immutable within a generation, and the abstract-route handler rebuilt this
# grouping from all 81847 records on EVERY request (measured 31.7 ms of a 105.6 ms warm handler,
# with 81847 dict.get calls on one line). The grouping itself does not depend on the request - only
# the FILTER by the entity's relation ids does - so the grouping is cached and each request applies
# its own cheap filter (measured 5.4 ms on the full 49106-relation map).
#
# Keyed by snapshot id, so a generation change cannot reuse another generation's index. One entry
# per generation and at most a handful of generations, so a small cap suffices; each entry is a
# dict of lists of short id strings, far smaller than the payload it indexes.
BRIDGE_RECORD_INDEX_CACHE: "OrderedDict[str, dict]" = OrderedDict()
# Relation id -> file positions, for callers that must emit records in FILE order.
BRIDGE_RECORD_INDEX_POSITIONS_CACHE: "OrderedDict[str, dict]" = OrderedDict()
BRIDGE_RECORD_INDEX_CACHE_CAPACITY = 4
BRIDGE_RECORD_INDEX_LOCK = threading.RLock()
# Generation-scoped index of the contains-bindings file: bridge record id -> (containsStatus,
# tuple(routeNodeIds)).  Same reasoning as the bridge-record index above, applied to the NEXT
# dominant cost: the abstract-route handler iterated all 81847 contains bindings per request to use
# only the ~2679 belonging to the requested entity (3.3%), measured 31.4 ms of a 114.5 ms handler.
# MEASURED: bridgeRecordId is UNIQUE across all 81847 bindings (0 duplicates), so a dict keyed by it
# is lossless - no binding can shadow another.  Values are tuples so a consumer cannot mutate the
# shared cache.
CONTAINS_BINDING_INDEX_CACHE: "OrderedDict[str, dict]" = OrderedDict()
CONTAINS_BINDING_INDEX_CACHE_CAPACITY = 4
CONTAINS_BINDING_INDEX_LOCK = threading.RLock()
# NOTE on bounding this cache by BYTES - measured, and deliberately NOT done.
#
# The cache is bounded by entry count only (RUNTIME_JSON_CACHE_CAPACITY). The generated
# projections it holds are large, so that is not an obvious bound: six distinct files can
# enter it, totalling 241.8 MiB on source disk and 739.3 MiB of real heap when all are
# resident (measured with tracemalloc: bridge 140.2 -> 513.4 MiB, contains 81.9 -> 203.8,
# route-graph 7.7 -> 19.7). A single abstract-route request loads FIVE of them.
#
# A byte budget was therefore evaluated and REJECTED, because the arithmetic makes it
# counter-productive for this working set. One request needs ~1153 MiB of estimated heap,
# so any budget below that evicts files the SAME request just parsed:
#
#     budget  128 MiB -> 4 evictions within one request, 1/5 files survive
#     budget  256 MiB -> 4 evictions within one request, 1/5 files survive
#     budget  512 MiB -> 2 evictions within one request, 3/5 files survive
#     budget 1024 MiB -> 2 evictions within one request, 3/5 files survive
#
# i.e. it keeps re-parsing data it just parsed, which is strictly worse than not caching.
# Above ~1153 MiB the budget stops doing anything at all. And in PRACTICE the entry-count
# bound is sufficient: repeat latencies on the endpoints that use these files are flat
# (bridge relation 40/40/45 ms, bridge map 78/80/85 ms, route-maps 19/20/21 ms), showing
# the files stay resident across requests rather than thrashing.
#
# So the honest conclusion is that this cache's exposure is bounded by capacity x file size
# for a FIXED, small set of generation members, and a byte budget would trade a real
# working set for no measured benefit. Recorded here so it is not "fixed" later by guesswork.


class RuntimeReadContext(NamedTuple):
    """One request's immutable view of the published product generation."""

    root: Path
    manifest: dict

    @property
    def snapshot_id(self) -> str:
        return self.manifest["snapshotId"]

    def artifact_path(self, relative: str) -> Path:
        return active_artifact_path_from_manifest(self.root, self.manifest, relative)

    def read_model_path(self) -> Path:
        return self.artifact_path(ARTIFACT_READ_MODEL_PATH)


def _capture_runtime_read_context() -> RuntimeReadContext:
    """Pin a single generation for the request. 每次请求只固定一个数据版本。"""
    manifest = load_active_artifact_manifest(ROOT)
    if manifest is None:
        raise FileNotFoundError("No active product generation")
    return RuntimeReadContext(ROOT, manifest)


def runtime_json(relative: str, context: RuntimeReadContext):
    """Verify identity before consulting cached data. 先核对文件身份，再复用解析结果。"""
    path = context.artifact_path(relative)
    cache_key = (context.snapshot_id, relative)
    with RUNTIME_JSON_CACHE_LOCK:
        payload = RUNTIME_JSON_CACHE.get(cache_key)
        if payload is not None:
            RUNTIME_JSON_CACHE.move_to_end(cache_key)
            return payload
        payload = json.loads(path.read_text(encoding="utf-8"))
        RUNTIME_JSON_CACHE[cache_key] = payload
        RUNTIME_JSON_CACHE.move_to_end(cache_key)
        while len(RUNTIME_JSON_CACHE) > RUNTIME_JSON_CACHE_CAPACITY:
            RUNTIME_JSON_CACHE.popitem(last=False)
        return payload


def _catalog_acquisition_relations(
    context: RuntimeReadContext, read_model_connection: sqlite3.Connection
) -> list[dict]:
    """Read the route projection declared by the same catalog snapshot.

    The projection is prepared offline and published with the graph, registry,
    and read model. This request path only reads it; it never builds or repairs
    route bindings. A legacy or incomplete snapshot returns no route bindings.
    """
    manifest = context.manifest
    files = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(files, dict):
        return []

    context_rel = ".local-work/read-model/acquisition-routing-context.json"
    v5_rel = "data/v1/entities/formal-composable-acquisition-routes-v5.json"

    context_entry = files.get(context_rel)
    v5_entry = files.get(v5_rel)
    if not isinstance(context_entry, dict) or not isinstance(v5_entry, dict):
        return []
    declared_v5_digest = v5_entry.get("sha256")
    if not isinstance(declared_v5_digest, str) or not declared_v5_digest:
        return []

    try:
        payload = runtime_json(context_rel, context)
        source = payload.get("sourceArtifacts") if isinstance(payload, dict) else None
        if (not isinstance(payload, dict)
                or payload.get("schema") != "elden-ring-routing-acquisition-context@1"
                or not isinstance(source, dict)
                or source.get("formalComposableRoutesV5Sha256") != declared_v5_digest):
            return []
        metadata_row = read_model_connection.execute(
            "SELECT value FROM metadata WHERE key = 'snapshot_id'"
        ).fetchone()
        read_model_snapshot_id = metadata_row[0] if metadata_row else None
        if (not isinstance(read_model_snapshot_id, str)
                or source.get("readModelSnapshotId") != read_model_snapshot_id):
            return []
        relations = payload.get("acquisitionRelations")
        if (not isinstance(relations, list)
                or any(not isinstance(row, dict)
                       or not isinstance(row.get("id"), str)
                       or not isinstance(row.get("endpoints"), list)
                       for row in relations)
                or payload.get("relationCount") != len(relations)
                or payload.get("endpointCount") != sum(
                    len(row["endpoints"]) for row in relations
                )):
            return []
        if len({row["id"] for row in relations}) != len(relations):
            return []
        return relations
    except (FileNotFoundError, OSError, TypeError, ValueError, sqlite3.Error):
        # Catalog search remains available, but an unverified route projection
        # never produces a clickable acquisition destination.
        return []


def _project_catalog_acquisition_routes(
    entity: dict | None, acquisition_relations: list[dict]
) -> dict | None:
    """Copy exact versioned route identities onto matching catalog endpoints.

    The relation and stable physical instance id are the join key. Array order,
    labels, nearby nodes, and display coordinates are never used to choose a
    route binding.
    """
    if not isinstance(entity, dict):
        return entity
    result = copy.deepcopy(entity)
    entity_id = result.get("id")
    relation_index: dict[str, dict] = {}
    ambiguous_relations: set[str] = set()
    for route_relation in acquisition_relations:
        if not isinstance(route_relation, dict):
            continue
        relation_id = route_relation.get("id")
        if not isinstance(relation_id, str) or not relation_id:
            continue
        if relation_id in relation_index:
            ambiguous_relations.add(relation_id)
        else:
            relation_index[relation_id] = route_relation

    copied_fields = (
        "endpointId",
        "endpointIdentityBasis",
        "endpointPhysicalKey",
        "formalRouteId",
        "nodeId",
        "plannableRouteNodeId",
    )
    for acquisition in result.get("acquisitions", []):
        if not isinstance(acquisition, dict):
            continue
        relation_id = acquisition.get("id")
        if (not isinstance(relation_id, str)
                or relation_id in ambiguous_relations):
            continue
        route_relation = relation_index.get(relation_id)
        if not isinstance(route_relation, dict):
            continue
        route_entity_ids = route_relation.get("entityIds")
        if not isinstance(route_entity_ids, list) or entity_id not in route_entity_ids:
            continue
        route_endpoints: dict[str, dict] = {}
        ambiguous_instances: set[str] = set()
        for route_endpoint in route_relation.get("endpoints", []):
            if not isinstance(route_endpoint, dict):
                continue
            physical_id = (route_endpoint.get("physicalInstanceId")
                           or route_endpoint.get("physical_instance_id"))
            if not isinstance(physical_id, str) or not physical_id:
                continue
            if physical_id in route_endpoints:
                ambiguous_instances.add(physical_id)
            else:
                route_endpoints[physical_id] = route_endpoint
        for catalog_endpoint in acquisition.get("endpointInstances", []):
            if not isinstance(catalog_endpoint, dict):
                continue
            # Clear any endpoint routing fields carried by a stale or legacy
            # projection before joining against this request's pinned context.
            for field in copied_fields:
                catalog_endpoint.pop(field, None)
            physical_id = (catalog_endpoint.get("physicalInstanceId")
                           or catalog_endpoint.get("physical_instance_id"))
            if (not isinstance(physical_id, str) or not physical_id
                    or physical_id in ambiguous_instances):
                continue
            route_endpoint = route_endpoints.get(physical_id)
            if route_endpoint is None:
                continue
            endpoint_id = route_endpoint.get("endpointId")
            identity_basis = route_endpoint.get("endpointIdentityBasis")
            route_node = route_endpoint.get("nodeId")
            if (not isinstance(endpoint_id, str)
                    or not endpoint_id.startswith("endpoint-")
                    or identity_basis not in {"native", "assigned"}
                    or (route_node is not None
                        and route_endpoint.get("plannableRouteNodeId") != route_node)):
                continue
            for field in copied_fields:
                if field in route_endpoint:
                    catalog_endpoint[field] = route_endpoint[field]
    return result


PLAYER_ENTITY_INDEX_CACHE = None


def sanitize_player_entity_payload(payload):
    """Keep valid entity records available when one record is malformed.

    A broken projection record is quarantined at the entity layer. A broken
    projection file remains a package-level failure, which is reported by the
    endpoint instead of being confused with a valid empty result.
    """
    entities = []
    quarantined = []
    for index, entity in enumerate(payload.get("entities", [])):
        valid = (
            isinstance(entity, dict)
            and isinstance(entity.get("id"), str)
            and bool(entity.get("id"))
            and isinstance(entity.get("name"), dict)
            and isinstance(entity.get("aliases", []), list)
            and isinstance(entity.get("topology", {}), dict)
            and isinstance(entity.get("acquisitions", []), list)
            and isinstance(entity.get("occurrences", []), list)
            and isinstance(entity.get("reinforcementIncoming", []), list)
            and isinstance(entity.get("reinforcementOutgoing", []), list)
        )
        if valid:
            entities.append(entity)
        else:
            quarantined.append({"index": index, "reason": "invalid_entity_record"})
    sanitized = dict(payload)
    sanitized["entities"] = entities
    sanitized["quarantine"] = quarantined
    stats = dict(payload.get("stats", {}))
    stats["quarantinedEntityCount"] = len(quarantined)
    stats["publishedEntityCount"] = len(entities)
    sanitized["stats"] = stats
    return sanitized


def compute_abstract_legal_reachability(
    route_graph: dict[str, object], origins: dict[str, object]
) -> tuple[set[str], int, int]:
    """Directed union of abstract maps reachable from all legal origins.

    Returns (reachable_map_ids, abstract_map_count, legal_origin_count).
    The traversal follows the same adjacency and edge direction semantics as
    the route endpoint, so this is exactly the "is there at least one legal
    start for this map" universe used by the player page.
    """
    adjacency = route_graph.get("adjacency", {})
    edge_by_id = {row.get("id"): row for row in route_graph.get("edges", [])}
    abstract_maps = {
        row.get("mapId")
        for row in route_graph.get("nodes", [])
        if row.get("nodeType") == "abstract_map" and row.get("mapId")
    }
    start_maps = {
        row.get("originMapId")
        for row in origins.get("records", [])
        if row.get("originMapId") in abstract_maps
    }
    reached: set[str] = set()
    for start in sorted(start_maps):
        if start in reached:
            continue
        seen = {start}
        stack = [start]
        while stack:
            current = stack.pop()
            for edge_id in adjacency.get(current, []):
                edge = edge_by_id.get(edge_id)
                target = (edge or {}).get("toMapId")
                if target and target in abstract_maps and target not in seen:
                    seen.add(target)
                    stack.append(target)
        reached |= seen
    return (
        reached,
        len(abstract_maps),
        len(start_maps),
        len([row for row in origins.get("records", []) if row.get("originMapId") in abstract_maps]),
    )


def bounded_map_bfs(adjacency, starts, targets=None, *, max_hops=2000, max_nodes=10000):
    """Run one directed BFS for many targets with separate hop/node budgets."""
    start_ids = [str(value) for value in starts if value]
    target_ids = {str(value) for value in (targets or []) if value}
    visited = set(start_ids)
    depth = {value: 0 for value in start_ids}
    predecessor = {}
    queue = deque(start_ids)
    node_budget_exhausted = False
    hop_budget_exhausted = False
    edges_scanned = 0
    while queue:
        current = queue.popleft()
        current_depth = depth[current]
        if target_ids and target_ids.issubset(visited):
            break
        neighbors = adjacency.get(current, []) or []
        if current_depth >= max_hops:
            if any(target not in visited for target in neighbors):
                hop_budget_exhausted = True
            continue
        for target in neighbors:
            if not target:
                continue
            edges_scanned += 1
            if target in visited:
                continue
            if len(visited) >= max_nodes:
                node_budget_exhausted = True
                queue.clear()
                break
            visited.add(target)
            depth[target] = current_depth + 1
            predecessor[target] = current
            queue.append(target)
    return {
        "visited": visited,
        "depth": depth,
        "predecessor": predecessor,
        "edgesScanned": edges_scanned,
        "nodeBudgetExhausted": node_budget_exhausted,
        "hopBudgetExhausted": hop_budget_exhausted,
        "budgetExhausted": node_budget_exhausted or hop_budget_exhausted,
    }


def normalize_search_text(value: str) -> str:
    """Strip CJK quotation marks / title brackets and fold full-width digits /
    plus so quoted official names still match plain queries (e.g. “黑刀”狄希
    matches 黑刀狄希; 绘画《英雄之歌》 matches 绘画英雄之歌; ＋２ matches +2)."""
    text = re.sub(r"[“”'\"·・《》\s]", "", value or "")
    full_to_ascii = str.maketrans("０１２３４５６７８９", "0123456789")
    text = text.translate(full_to_ascii).replace("＋", "+")
    return text.casefold()


def _validate_requested_snapshot(query: dict[str, list[str]], snapshot_id: str) -> None:
    requested = _query_value(query, "snapshot_id", "snapshotId").strip()
    if requested and requested != snapshot_id:
        raise SnapshotChangedError(
            f"requested snapshot {requested} is no longer active; current snapshot is {snapshot_id}"
        )


class SnapshotChangedError(ValueError):
    """A client attempted to continue a session after the active generation changed."""


STATIC_GZIP_DISK_CACHE_DIR = ROOT / ".local-work" / "backend-01" / "static-gzip-cache"


STATIC_GZIP_BLOB_LOCK = threading.RLock()
STATIC_GZIP_BLOB_CACHE: OrderedDict[tuple, bytes] = OrderedDict()
STATIC_GZIP_BLOB_MAX_BYTES = 48 * 1024 * 1024
# One compression slot protects peak RSS, but a "slot busy" must not silently
# degrade a client to the raw body: that shipped the 282 MiB projection
# uncompressed to 3 of 4 concurrent cold clients in a measured burst.  Requests
# that cannot take the slot wait for the in-flight compression of the SAME file
# to be published and then reuse it, so every client still gets gzip.
STATIC_GZIP_INFLIGHT_LOCK = threading.Lock()
STATIC_GZIP_INFLIGHT: dict = {}
STATIC_GZIP_INFLIGHT_TIMEOUT = 120.0


def _static_file_identity(path: Path) -> tuple[int, int, int, int] | None:
    """Filesystem identity used to detect a static file changing mid-serve.

    Returns ``None`` when the path cannot be stat'ed.  This is the same
    dev/inode/size/mtime identity used by the artifact snapshot cache, kept
    local so this module does not import its path helper for one call.
    """
    try:
        stat = os.stat(path)
    except OSError:
        return None
    return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)


def _read_model_connection_and_snapshot(context: RuntimeReadContext | None = None):
    """Return one immutable SQLite generation for the current request.

    The database is atomically replaced by the offline builder.  A handler that
    already holds a connection therefore completes against its old generation,
    while the first request after replacement opens the new one.

    Connections are pooled per generation, not per thread.  The previous
    per-thread state was rebuilt on every request because ThreadingHTTPServer
    starts a fresh thread per connection, so each read paid a full
    ``connect_read_only`` on the 814 MiB 9p-mounted database (~30 ms here) plus
    a metadata scan (~100 ms).

    A generation holds a small set of connections.  Each connection has its own
    mutex and is borrowed exclusively for one request, so concurrent reads run
    in parallel while a single SQLite handle is never entered twice (SQLite
    handles are not safe for concurrent statement execution).  A borrower that
    cannot get any connection is refused with a clear error instead of queueing
    without bound.  The fingerprint (path, dev, inode, size, mtime_ns, product
    generation) identifies the generation, so a connection is only ever reused
    for the exact generation it was opened against.
    """
    context = context or getattr(RUNTIME_READ_CONTEXT_STATE, "context", None) or _capture_runtime_read_context()
    path = context.read_model_path()
    product_snapshot_id = context.snapshot_id
    stat = path.stat()
    fingerprint = (
        str(path), stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns,
        product_snapshot_id,
    )
    cached = getattr(PLAYER_ENTITY_READ_MODEL_THREAD_STATE, "borrowed", None)
    if cached is not None and cached[0] == fingerprint:
        return cached[1], cached[2]
    deadline = time.monotonic() + PLAYER_ENTITY_READ_MODEL_BORROW_TIMEOUT
    while True:
        with PLAYER_ENTITY_READ_MODEL_CONNECTION_LOCK:
            entry = PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL.get(fingerprint)
            if entry is None:
                entry = {"snapshotId": None, "idle": [], "busy": set()}
                PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL[fingerprint] = entry
            else:
                PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL.move_to_end(fingerprint)
            while entry["idle"]:
                connection = entry["idle"].pop()
                if _read_model_connection_alive(connection):
                    break
            else:
                connection = None
            if connection is None and len(entry["busy"]) < PLAYER_ENTITY_READ_MODEL_CONNECTION_LIMIT:
                connection = connect_read_only(path)
                metadata = dict(connection.execute("SELECT key, value FROM metadata").fetchall())
                snapshot_id = metadata.get("snapshot_id")
                if not snapshot_id:
                    connection.close()
                    raise ValueError("read model snapshot_id is missing")
                entry["snapshotId"] = product_snapshot_id
            if connection is not None:
                entry["busy"].add(connection)
                response_snapshot_id = entry["snapshotId"]
                PLAYER_ENTITY_READ_MODEL_THREAD_STATE.borrowed = (fingerprint, connection, response_snapshot_id)
                _retire_old_read_model_generations()
                return connection, response_snapshot_id
            if entry["snapshotId"] is None:
                PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL.pop(fingerprint, None)
        if time.monotonic() >= deadline:
            raise TimeoutError(
                "read model is at its connection limit; retry the request"
            )
        time.sleep(0.01)


def _read_model_connection_alive(connection: sqlite3.Connection) -> bool:
    try:
        connection.execute("SELECT 1").fetchone()
        return True
    except sqlite3.Error:
        try:
            connection.close()
        except sqlite3.Error:
            pass
        return False


def _retire_old_read_model_generations() -> None:
    """Keep only the most recent generations' pools open.  Caller holds the lock."""
    if len(PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL) <= PLAYER_ENTITY_READ_MODEL_GENERATION_LIMIT:
        return
    for key in list(PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL):
        if len(PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL) <= PLAYER_ENTITY_READ_MODEL_GENERATION_LIMIT:
            break
        entry = PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL[key]
        if entry["busy"]:
            continue  # readers are still using this generation
        for connection in entry["idle"]:
            try:
                connection.close()
            except sqlite3.Error:
                pass
        PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL.pop(key, None)


def _release_read_model_connection() -> None:
    """Return this request's pooled connection to its generation pool.

    Called from the handler's ``finish()`` so a connection is never lost when a
    request exits early or raises.  Idempotent.
    """
    borrowed = getattr(PLAYER_ENTITY_READ_MODEL_THREAD_STATE, "borrowed", None)
    if borrowed is None:
        return
    PLAYER_ENTITY_READ_MODEL_THREAD_STATE.borrowed = None
    fingerprint, connection, _snapshot_id = borrowed
    with PLAYER_ENTITY_READ_MODEL_CONNECTION_LOCK:
        entry = PLAYER_ENTITY_READ_MODEL_CONNECTION_POOL.get(fingerprint)
        if entry is not None:
            entry["busy"].discard(connection)
            if _read_model_connection_alive(connection):
                entry["idle"].append(connection)
                return
        try:
            connection.close()
        except sqlite3.Error:
            pass


RESPONSE_CACHE_HEAP_FACTOR = 6


def _response_cache_size(value) -> int:
    """Estimated resident size of one cached detail payload, in bytes.

    The cache used to be bounded only by entry count (64).  A detail page may
    legitimately be as large as the page contract allows, so 64 entries could
    pin very large payloads in an otherwise idle process.

    The estimate cannot be the serialized JSON length: the cached object is a
    live Python structure of nested dicts, lists and strings, and measurement
    (tracemalloc against the real read model) shows that costs about 4.6x the
    compact JSON bytes for these payloads — a maximum page measured 19.5 MiB of
    JSON but 90 MiB of Python heap.  A 6x factor covers that ratio with margin,
    and because each cache miss also stores a deep copy, a byte budget in these
    units bounds the real resident cost.

    Bounding by bytes as well as entries keeps the same hit behaviour for
    normal small pages while refusing to let a few huge pages dominate memory.
    """
    try:
        json_bytes = len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
    except (TypeError, ValueError):
        return 0
    return json_bytes * RESPONSE_CACHE_HEAP_FACTOR


def bridge_records_by_relation_positions(snapshot_id, bridge_payload) -> dict:
    """Return relation id -> tuple of FILE POSITIONS of that relation's bridge records.

    Generation-scoped and built at most once per snapshot, like ``bridge_records_by_relation``.

    Why POSITIONS rather than the records themselves: the topology response emits the records in FILE
    order, so a naive dict of relations -> records would change the response bytes as soon as more than one
    relation matched (the caller sorts the positions to restore file order). Storing an int per record also
    keeps the index small: a tuple of ints per relation, not a second reference to every record dict.

    Measured on the served model (81847 records): selecting by position costs 0.31 ms versus 24.66 ms for
    scanning every record, and the contract requires reads to touch only the needed rows.

    Returns an EMPTY dict for a payload with no records, which the caller treats as "no index available"
    and falls back to the previous scan, so an unusual generation is still served correctly.
    """
    records = bridge_payload.get("records") if isinstance(bridge_payload, dict) else None
    if not records:
        return {}
    with BRIDGE_RECORD_INDEX_LOCK:
        cached = BRIDGE_RECORD_INDEX_POSITIONS_CACHE.get(snapshot_id)
        if cached is not None:
            BRIDGE_RECORD_INDEX_POSITIONS_CACHE.move_to_end(snapshot_id)
            return cached
    builder: dict[str, list[int]] = {}
    for position, row in enumerate(records):
        if not isinstance(row, dict):
            continue
        relation_id = str(row.get("relationId") or "")
        if relation_id:
            builder.setdefault(relation_id, []).append(position)
    index = {key: tuple(value) for key, value in builder.items()}
    with BRIDGE_RECORD_INDEX_LOCK:
        BRIDGE_RECORD_INDEX_POSITIONS_CACHE[snapshot_id] = index
        BRIDGE_RECORD_INDEX_POSITIONS_CACHE.move_to_end(snapshot_id)
        while len(BRIDGE_RECORD_INDEX_POSITIONS_CACHE) > BRIDGE_RECORD_INDEX_CACHE_CAPACITY:
            BRIDGE_RECORD_INDEX_POSITIONS_CACHE.popitem(last=False)
    return index


def bridge_records_by_relation(snapshot_id, bridge_payload) -> dict:
    """Return relation id -> anchored record ids for one GENERATION, built at most once.

    Generation-scoped on purpose: the grouping is invariant within a generation, but must never be
    shared across generations. Bounded by BRIDGE_RECORD_INDEX_CACHE_CAPACITY.
    """
    with BRIDGE_RECORD_INDEX_LOCK:
        cached = BRIDGE_RECORD_INDEX_CACHE.get(snapshot_id)
        if cached is not None:
            BRIDGE_RECORD_INDEX_CACHE.move_to_end(snapshot_id)
            return cached
    # Values are TUPLES, not lists. Consumers only iterate them, and a tuple makes the accidental
    # mutation that would silently corrupt the cache for the whole generation impossible rather than
    # merely improbable. A gate (test-backend-01-bridge-index-integrity.py) documents that the
    # previous list-valued form was shared by reference and would have been corrupted by any
    # consumer that appended to it.
    builder: dict[str, list[str]] = {}
    for row in bridge_payload.get("records", []):
        relation_id = str(row.get("relationId") or "")
        if relation_id and (row.get("abstractAnchor") or {}).get("mapIds"):
            builder.setdefault(relation_id, []).append(str(row.get("id")))
    index: dict[str, tuple[str, ...]] = {key: tuple(value) for key, value in builder.items()}
    with BRIDGE_RECORD_INDEX_LOCK:
        BRIDGE_RECORD_INDEX_CACHE[snapshot_id] = index
        BRIDGE_RECORD_INDEX_CACHE.move_to_end(snapshot_id)
        while len(BRIDGE_RECORD_INDEX_CACHE) > BRIDGE_RECORD_INDEX_CACHE_CAPACITY:
            BRIDGE_RECORD_INDEX_CACHE.popitem(last=False)
    return index


def contains_bindings_by_record(snapshot_id, contains_payload) -> dict:
    """Return (index, file_order) for one GENERATION, built at most once.

    `index` maps bridge record id -> (containsStatus, routeNodeIds tuple). Safe as a dict because
    bridgeRecordId is unique across the file (measured: 81847 bindings, 81847 distinct ids, 0
    duplicates). `file_order` is the tuple of ids in the order they appear in the FILE, so a consumer
    that needs the original ordering can reproduce it exactly - iterating a set instead reordered
    formalObjectivesByRelation entries and changed the response bytes. Values are tuples so the shared
    cache cannot be mutated.
    """
    with CONTAINS_BINDING_INDEX_LOCK:
        cached = CONTAINS_BINDING_INDEX_CACHE.get(snapshot_id)
        if cached is not None:
            CONTAINS_BINDING_INDEX_CACHE.move_to_end(snapshot_id)
            return cached
    index: dict[str, tuple[str, tuple[str, ...]]] = {}
    order: list[str] = []
    for binding in contains_payload.get("bindings") or []:
        record_id = binding.get("bridgeRecordId")
        if record_id is None:
            continue
        key = str(record_id)
        node_ids = binding.get("routeNodeIds") or []
        if key not in index:
            order.append(key)
        index[key] = (
            binding.get("containsStatus"),
            tuple(str(node_id) for node_id in node_ids),
        )
    entry = (index, tuple(order))
    with CONTAINS_BINDING_INDEX_LOCK:
        CONTAINS_BINDING_INDEX_CACHE[snapshot_id] = entry
        CONTAINS_BINDING_INDEX_CACHE.move_to_end(snapshot_id)
        while len(CONTAINS_BINDING_INDEX_CACHE) > CONTAINS_BINDING_INDEX_CACHE_CAPACITY:
            CONTAINS_BINDING_INDEX_CACHE.popitem(last=False)
    return entry


def _topology_encoded_get(key):
    """Return (gzip_bytes, identity_size) for an encoded topology response, or None."""
    with TOPOLOGY_RESPONSE_CACHE_LOCK:
        entry = TOPOLOGY_RESPONSE_CACHE.get(key)
        if entry is None:
            return None
        TOPOLOGY_RESPONSE_CACHE.move_to_end(key)
        return entry


def _topology_encoded_put(key, gzip_body: bytes, identity_size: int) -> None:
    """Store an encoded topology response under both a count and a byte bound.

    The artifact is the GZIP form because it is 30x smaller than the identity bytes while
    still allowing a gzip client to be served with zero further work; a non-gzip client is
    served by decompressing, which measured 19 ms against 251 ms to re-serialize.
    """
    global TOPOLOGY_RESPONSE_CACHE_BYTES
    if len(gzip_body) > TOPOLOGY_RESPONSE_CACHE_MAX_BYTES:
        return
    with TOPOLOGY_RESPONSE_CACHE_LOCK:
        previous = TOPOLOGY_RESPONSE_CACHE.pop(key, None)
        if previous is not None:
            TOPOLOGY_RESPONSE_CACHE_BYTES -= len(previous[0])
        TOPOLOGY_RESPONSE_CACHE[key] = (gzip_body, identity_size)
        TOPOLOGY_RESPONSE_CACHE_BYTES += len(gzip_body)
        while TOPOLOGY_RESPONSE_CACHE and (
            len(TOPOLOGY_RESPONSE_CACHE) > TOPOLOGY_RESPONSE_CACHE_CAPACITY
            or TOPOLOGY_RESPONSE_CACHE_BYTES > TOPOLOGY_RESPONSE_CACHE_MAX_BYTES
        ):
            oldest = next(iter(TOPOLOGY_RESPONSE_CACHE))
            if oldest == key and len(TOPOLOGY_RESPONSE_CACHE) == 1:
                break
            _value, size = TOPOLOGY_RESPONSE_CACHE.pop(oldest)
            TOPOLOGY_RESPONSE_CACHE_BYTES -= len(_value)


def _read_model_cache_evict(protected_key=None) -> None:
    """Evict LRU entries until both the entry and byte budgets are satisfied."""
    global PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES
    while PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE:
        over_entries = len(PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE) > PLAYER_ENTITY_READ_MODEL_CACHE_CAPACITY
        over_bytes = PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES > PLAYER_ENTITY_READ_MODEL_CACHE_MAX_BYTES
        if not over_entries and not over_bytes:
            return
        oldest = next(iter(PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE))
        if oldest == protected_key and len(PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE) == 1:
            return
        if oldest == protected_key:
            # Never evict the entry we just inserted while others exist.
            PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE.move_to_end(oldest)
            oldest = next(iter(PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE))
            if oldest == protected_key:
                return
        _value, size = PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE.pop(oldest)
        PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES -= size


def _copy_read_model_payload(value):
    """Return an isolated copy of a cached read-model payload, cheaply.

    The cache hands every caller its own copy so that one caller cannot mutate another's
    response.  ``copy.deepcopy`` is the obvious way to do that, and it cost 66.1 ms for a
    2.0 MiB page - 84% of the copy-plus-serialise time, on a page whose whole HTTP
    response is ~207 ms.

    These payloads are JSON-shaped by construction: they come from ``json.loads`` of
    ``*_json`` columns plus scalars added in Python, so they contain only dicts, lists,
    str, int, float, bool and None.  A container-only recursive copy measured 24.9 ms
    (2.7x cheaper) with identical equality and identical isolation.

    The JSON shape is ASSERTED rather than assumed: an audit over 3 entities x 3 page
    shapes plus 2 search pages found 0 non-JSON scalar types and 0 shared references, and
    this function falls back to ``copy.deepcopy`` the moment it meets anything else, so a
    future payload that embeds, say, a ``bytes`` or a tuple stays correct - just slower.
    """
    if isinstance(value, dict):
        return {
            key: _copy_read_model_payload(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_copy_read_model_payload(item) for item in value]
    if isinstance(value, tuple):
        # Tuples MUST be handled here. `_read_model_entity_cached` stores the whole
        # `(entity, canonical_id, pagination)` tuple, and without this branch the
        # fallback below deep-copied the entire 6 MiB entity on every cached read -
        # silently defeating the container copy that was added to avoid exactly that.
        # Measured on item_mushroom: 319.5 ms -> 115.3 ms (2.8x).
        return tuple(_copy_read_model_payload(item) for item in value)
    if value is None or isinstance(value, (str, bool, int, float)):
        return value
    # Anything else (bytes, datetime, a sqlite3.Row, ...) is not guaranteed to be safely
    # copied this way, so fall back to the general-purpose implementation.
    return copy.deepcopy(value)


def _read_model_cached(key, loader, *, copy: bool = True):
    """Serve one detail page from a bounded LRU with single-flight misses.

    Three separate costs had to be handled, each measured on this data:

    1. Holding the global cache lock while sizing and deep-copying a payload
       stalled unrelated requests (38.8 ms to serialize and 71.8 ms to deep-copy
       a 1.3 MB page).  Those copies now run outside the lock.
    2. Simply moving them out was worse: eight concurrent readers of the SAME
       page would each run the loader, each materialise its own 19 MiB payload
       and each deep-copy it, so a thundering herd multiplied both the work and
       the peak memory.
    3. Therefore concurrent misses on one key are coalesced: the first caller
       loads, and the rest wait for its result and copy from it.  A waiter never
       receives a partially built object because it waits on an Event that is
       only set after the loader returned.

    The value handed to each caller is its own copy by default, so no caller can
    mutate another's response. `copy=False` returns the SHARED stored object and is
    only for callers whose read-only usage has been verified - see
    `_read_model_entity_cached`, where the copy measured 86% of the cached call and all
    three consumers were shown not to mutate.
    """
    global PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES
    with PLAYER_ENTITY_READ_MODEL_CACHE_LOCK:
        cached = PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE.get(key)
        if cached is not None:
            PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE.move_to_end(key)
            value_out = cached[0]
            waiter = None
        else:
            value_out = None
            inflight = PLAYER_ENTITY_READ_MODEL_INFLIGHT.get(key)
            if inflight is None:
                inflight = {"done": threading.Event(), "value": None, "error": None}
                PLAYER_ENTITY_READ_MODEL_INFLIGHT[key] = inflight
                waiter = None
            else:
                waiter = inflight
    if value_out is not None:
        # Copy outside the lock: the stored payload is never mutated, so a
        # concurrent eviction or replacement cannot corrupt this copy.
        return _copy_read_model_payload(value_out) if copy else value_out
    if waiter is not None:
        waiter["done"].wait()
        if waiter["error"] is not None:
            raise waiter["error"]
        return _copy_read_model_payload(waiter["value"]) if copy else waiter["value"]
    # This caller owns the miss for this key.
    try:
        value = loader()
        size = _response_cache_size(value)
        stored = None
        if size <= PLAYER_ENTITY_READ_MODEL_CACHE_MAX_BYTES:
            stored = (_copy_read_model_payload(value), size)
        with PLAYER_ENTITY_READ_MODEL_CACHE_LOCK:
            previous = PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE.pop(key, None)
            if previous is not None:
                PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES -= previous[1]
            if stored is not None:
                PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE[key] = stored
                PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES += stored[1]
                _read_model_cache_evict(protected_key=key)
        inflight["value"] = value
        return value
    except BaseException as exc:
        inflight["error"] = exc
        raise
    finally:
        inflight["done"].set()
        with PLAYER_ENTITY_READ_MODEL_CACHE_LOCK:
            PLAYER_ENTITY_READ_MODEL_INFLIGHT.pop(key, None)


def _read_model_quality(connection, *, only: frozenset[str] | None = None):
    """Load the `quality_*` metadata rows this response actually needs.

    The full set is 1.78 MiB across 8 keys (quality_online_source_gaps alone
    is 1.27 MiB), and every search request used to fetch and json.loads all of
    it even though 7 of the 8 values are only returned when the caller asks
    for quality=full.  The one always-needed key, quality_stats, is tiny.

    ``only`` restricts the load to the keys a caller will use, so a normal
    search no longer pays for the diagnostics payload it discards.
    """
    if only is None:
        rows = connection.execute(
            "SELECT key, value FROM metadata WHERE key LIKE 'quality_%'"
        ).fetchall()
    else:
        keys = tuple(sorted(only)) or ("quality_stats",)
        placeholders = ",".join("?" for _ in keys)
        rows = connection.execute(
            "SELECT key, value FROM metadata WHERE key IN (" + placeholders + ")",
            keys,
        ).fetchall()
    quality = {}
    for row in rows:
        try:
            quality[row["key"]] = json.loads(row["value"])
        except (TypeError, ValueError, json.JSONDecodeError):
            quality[row["key"]] = row["value"]
    return quality


def _query_value(query: dict[str, list[str]], *names: str, default: str = "") -> str:
    for name in names:
        values = query.get(name)
        if values:
            return str(values[0])
    return default


def _read_model_entity(connection, entity_id: str, *, all_relations: bool = False):
    relation_limit = 1_000_000 if all_relations else RELATION_PAGE_DEFAULT
    endpoint_limit = 1_000_000 if all_relations else ENDPOINT_PAGE_DEFAULT
    return load_entity(
        connection,
        entity_id,
        relation_page=1,
        relation_limit=relation_limit,
        endpoint_page=1,
        endpoint_limit=endpoint_limit,
    )


def _read_model_entity_cached(snapshot_id: str, connection, entity_id: str):
    """`_read_model_entity(..., all_relations=True)` with caching.

    Three call sites (abstract route, topology, and topology's prerequisite walk) request
    the FULL relation+endpoint set, which for a large entity costs ~1.0-3.3 s because the
    limits are 1e6. The topology handler was not cached at all, so its repeats paid the
    whole cost: item_sliver_of_meat measured 4.4 s per HTTP request, every time.

    Safe to cache: the call takes only (connection, entity_id, all_relations) - no world
    state - and two consecutive calls were verified byte-identical via a sort_keys=True
    JSON comparison. The generation id is in the key, so a new or rolled-back generation
    cannot reuse an old payload, and the existing bounded LRU, byte budget and
    single-flight coalescing all apply unchanged.
    """
    # `copy=False`: return the SHARED cached object instead of a per-caller copy.
    #
    # Every consumer of this helper only READS through it (`entity.get(...)`,
    # `required_entity.get(...)`) and writes to its own local structures. That was
    # verified rather than assumed: after running all three real consumers three times
    # against a live handler, the stored object still compared byte-identical to a fresh
    # uncached computation. The per-caller copy cost 97.9 ms of a 113.5 ms cached call
    # (86%) for this 6 MiB entity, so skipping it is worth ~86% of the remaining cost.
    #
    # The copy exists to stop one caller mutating another's response. That guarantee is
    # preserved for the OTHER cached shapes (detail pages, search pages), whose consumers
    # still get copies; only this helper's callers opt out, because their read-only usage
    # was measured. If a future caller needs to mutate, it must copy locally or pass
    # copy=True rather than relying on the cache to defend it.
    return _read_model_cached(
        (snapshot_id, "all-relations-entity", entity_id),
        lambda: _read_model_entity(connection, entity_id, all_relations=True),
        copy=False,
    )


def _uses_runtime_snapshot(path: str) -> bool:
    return (
        path == "/api/packages/manifest"
        or path.startswith("/api/packages/")
        or path in {
            "/api/graph",
            "/api/route-profiles",
            "/api/catalog/route-map-anchor-bindings",
            "/api/catalog/formal-map-anchor-index",
            "/api/catalog/abstract-origins",
        }
        or path.startswith("/api/catalog/player-entity")
    )


# ===========================================================================
# Formal routing service runtime (contract §7; 2号契约 §7).
#
# server.py is a THIN transport adapter for the formal planner.  Everything in
# this section is either (a) explicit protection configuration, (b) request
# envelope validation, (c) bounded admission control, or (d) version
# bookkeeping.  No route search, condition evaluation, target resolution or
# explanation logic exists here - that is `routing/*`, owned by other domains
# (2号契约 §7: "算法不得写入 server.py").
# ===========================================================================

MAINTENANCE_CONFIG_FILE = ROOT / "data" / "maintenance" / "maintenance-config.json"

# Frozen protection limits from development document §14.1 / 2号契约 §7.  These
# are used only when the explicit maintenance configuration file has not landed
# yet (it is owned by the preparation/activation domain).  They are explicit
# PROTECTION limits, never measured capacities, and are never raised in
# response to how much memory or CPU this machine happens to have free
# (development document §14.1: "缺配置立即失败，不根据电脑剩余资源自动放大并行").
ROUTING_FROZEN_LIMITS: dict[str, object] = {
    "listenHost": "127.0.0.1",
    "listenPort": 8433,
    "planningConcurrencyLimit": 2,
    "waitingQueueLimit": 16,
    "planTimeoutMs": 2000,
    "maxRequestBytes": 1048576,
    "maxResultNodes": 10000,
    "maxResultEdges": 10000,
    "mapFeaturesLimit": 2000,
    "versionProbeIntervalMs": 15000,
    "maxCandidateEdges": 200000,
    # Not in §14.1's list; explicit viewport bounds for GET /api/map/features.
    # The formal graph's placed nodes span x -485.3..2380.0 and y -759.5..1803.0
    # (measured on data/v1/graph-v1.json, 1143 placed nodes over 7071).  A single
    # request is therefore NOT allowed to ask for the whole extent: development
    # document §11.2 forbids replacing "the full route package download" with
    # "a full map download under another name".  A complete-graph export must be
    # an explicit maintenance function, not this endpoint.
    "mapMaxSpanX": 1200.0,
    "mapMaxSpanY": 900.0,
}

# Numeric limits that must be positive integers/numbers, validated on load so a
# broken or hand-edited configuration fails loudly instead of silently
# disabling a bound.
_ROUTING_INT_LIMITS = (
    "listenPort",
    "planningConcurrencyLimit",
    "waitingQueueLimit",
    "planTimeoutMs",
    "maxRequestBytes",
    "maxResultNodes",
    "maxResultEdges",
    "mapFeaturesLimit",
    "versionProbeIntervalMs",
    "maxCandidateEdges",
)
_ROUTING_NUMBER_LIMITS = ("mapMaxSpanX", "mapMaxSpanY")

ROUTING_LIMITS: dict[str, object] = dict(ROUTING_FROZEN_LIMITS)
ROUTING_LIMITS_SOURCE = "frozen-defaults"
ROUTING_LIMITS_ERROR: str | None = None


def load_routing_limits() -> tuple[dict[str, object], str, str | None]:
    """Load the explicit maintenance limits once, at start-up.

    Returns ``(limits, source, error)``.  A missing file falls back to the
    frozen §14.1 values; an unreadable or malformed file falls back too but
    reports the reason, so the running service never silently operates with
    unvalidated numbers.  The structure of the limits is decided here and not
    on the first player request (development document §14.1).
    """
    limits = dict(ROUTING_FROZEN_LIMITS)
    if not MAINTENANCE_CONFIG_FILE.is_file():
        return limits, "frozen-defaults", (
            f"explicit configuration {MAINTENANCE_CONFIG_FILE.name} is absent; "
            "using the frozen §14.1 protection limits"
        )
    try:
        payload = json.loads(MAINTENANCE_CONFIG_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        return limits, "invalid-config-fallback", (
            f"explicit configuration could not be read ({exc}); using the frozen "
            "§14.1 protection limits"
        )
    if not isinstance(payload, dict):
        return limits, "invalid-config-fallback", (
            "explicit configuration must be a JSON object; using the frozen "
            "§14.1 protection limits"
        )
    # A file that exists but declares none of the recognised keys would otherwise
    # be reported as `maintenance-config`, telling an operator their settings are
    # in effect when every value actually came from the frozen defaults.  The
    # limits stay safe either way; only the report is corrected, so a truncated
    # or emptied config is visible instead of silently looking configured.
    if not any(key in payload for key in ROUTING_FROZEN_LIMITS):
        return limits, "empty-config-fallback", (
            f"explicit configuration {MAINTENANCE_CONFIG_FILE.name} declares none of "
            "the §14.1 limit keys; using the frozen §14.1 protection limits"
        )
    for key, fallback in ROUTING_FROZEN_LIMITS.items():
        value = payload.get(key, fallback)
        if key in _ROUTING_INT_LIMITS:
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                return limits, "invalid-config-fallback", (
                    f"explicit configuration key {key!r} must be a positive integer; "
                    "using the frozen §14.1 protection limits"
                )
        elif key in _ROUTING_NUMBER_LIMITS:
            if isinstance(value, bool) or not isinstance(value, (int, float)) \
                    or not math.isfinite(value) or value <= 0:
                return limits, "invalid-config-fallback", (
                    f"explicit configuration key {key!r} must be a positive finite "
                    "number; using the frozen §14.1 protection limits"
                )
            value = float(value)
        elif key == "listenHost":
            if not isinstance(value, str) or not value:
                return limits, "invalid-config-fallback", (
                    "explicit configuration key 'listenHost' must be a non-empty "
                    "string; using the frozen §14.1 protection limits"
                )
        limits[key] = value
    return limits, "maintenance-config", None


ROUTING_LIMITS, ROUTING_LIMITS_SOURCE, ROUTING_LIMITS_ERROR = load_routing_limits()

# Transmitted-length bounds for the search endpoint.  The cursor pins all three
# run-version components, so a cursor minted for one activation cannot be
# replayed against another (development document §10.3).
ROUTING_NODE_SEARCH_LIMIT_DEFAULT = 50
ROUTING_NODE_SEARCH_LIMIT_MAX = 100
ROUTING_CURSOR_SCHEMA = "formal-route-cursor@1"

ROUTING_READY_STATE_SCHEMA = "runtime-state@1"


class RoutingRequestRejected(Exception):
    """A transport-level rejection produced by server.py itself.

    It deliberately carries the same ``status_code`` / ``error_code`` / ``field``
    surface as ``routing.contract.RouteRequestError`` so one mapper handles both
    (development document §7.4).
    """

    def __init__(self, status_code: int, error_code: str, field: str | None = None,
                 message: str = ""):
        self.status_code = int(status_code)
        self.error_code = str(error_code)
        self.field = field
        self.message = str(message)
        super().__init__(
            f"[{self.status_code}/{self.error_code}] field={field!r} {message}".rstrip()
        )


def _is_loopback_host(host: str) -> bool:
    """True only for an address that cannot receive external traffic."""
    if host in {"localhost", "localhost."}:
        return True
    try:
        import ipaddress  # stdlib; imported here so start-up stays dependency-free
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# ---------------------------------------------------------------------------
# Bounded admission control: planning concurrency and waiting queue.
#
# Plain standard library only (no new dependency): one BoundedSemaphore for the
# concurrency limit plus a lock-guarded waiter counter for the queue limit.  The
# counter is what makes the queue limit a real limit - a semaphore would let an
# unbounded number of callers block on acquire().
# ---------------------------------------------------------------------------

class RoutingPlanGate:
    """Admission control for ``POST /api/routes/plan`` (2号契约 §7).

    Two DIFFERENT conditions are deliberately kept apart, because development
    document §7.4 gives them different answers for the page:

    * ``queue_full`` - there was no room to even wait for a slot.  This is the
      "计算队列已满" row: HTTP 429, and the page shows "busy" and retries within a
      bound.
    * ``deadline`` - the request was admitted to the queue but the planning
      deadline passed before a slot became free.  This is the "达到计算时限" row:
      HTTP 200 with ``status=budget_exceeded``, "明确未完成计算，不得缓存为不可达".
    """

    ACQUIRED = "acquired"
    QUEUE_FULL = "queue_full"
    DEADLINE = "deadline"

    def __init__(self, concurrency: int, queue_limit: int):
        if concurrency < 1 or queue_limit < 0:
            raise ValueError("planning concurrency must be >= 1 and queue limit >= 0")
        self.concurrency = int(concurrency)
        self.queue_limit = int(queue_limit)
        self._slots = threading.BoundedSemaphore(self.concurrency)
        self._lock = threading.Lock()
        self._waiting = 0

    @property
    def waiting(self) -> int:
        with self._lock:
            return self._waiting

    def acquire(self, timeout: float) -> str:
        """Try to take one planning slot within ``timeout`` seconds.

        The waiter counter is what makes the queue limit a REAL limit: a bare
        semaphore would let an unbounded number of callers block on
        ``acquire()``, so the bound has to be enforced before queueing.
        """
        with self._lock:
            if self._waiting >= self.queue_limit:
                return self.QUEUE_FULL
            self._waiting += 1
        acquired = False
        try:
            acquired = self._slots.acquire(timeout=max(0.0, timeout))
            return self.ACQUIRED if acquired else self.DEADLINE
        finally:
            with self._lock:
                self._waiting -= 1

    def release(self) -> None:
        try:
            self._slots.release()
        except ValueError:
            # Releasing a slot that was never taken is a bookkeeping fault that
            # must be visible without masking whatever response is in flight.
            print("routing plan gate released without a matching acquire",
                  file=sys.stderr, flush=True)


ROUTING_PLAN_GATE: RoutingPlanGate | None = None
ROUTING_PLAN_GATE_LOCK = threading.Lock()


def routing_plan_gate() -> RoutingPlanGate:
    """The process-wide plan gate, built from the explicit configuration."""
    global ROUTING_PLAN_GATE
    with ROUTING_PLAN_GATE_LOCK:
        if ROUTING_PLAN_GATE is None:
            ROUTING_PLAN_GATE = RoutingPlanGate(
                int(ROUTING_LIMITS["planningConcurrencyLimit"]),
                int(ROUTING_LIMITS["waitingQueueLimit"]),
            )
        return ROUTING_PLAN_GATE


class RoutingPlanReservation:
    """One request's planning slot + pinned runtime context, released AT MOST ONCE.

    The slot and the context change owner mid-request: the request thread takes
    them, then hands them to the planning worker so the concurrency ceiling stays
    a ceiling even when the deadline expires first.  With two possible releasers
    and an exception path between them, "release exactly once" has to be a
    property of the reservation itself rather than a convention two call sites
    must both honour.  A double release would free a slot another request is
    using (breaking the §14.1 concurrency bound) and decrement the runtime's
    reference count for a context it no longer holds (letting the runtime reclaim
    a version the request still needs).  Both are silent, so this is guarded here.
    """

    def __init__(self, gate: "RoutingPlanGate", manager, context):
        self._gate = gate
        self._manager = manager
        self._context = context
        self._lock = threading.Lock()
        self.admitted = False
        self.released = False

    @property
    def gate(self) -> "RoutingPlanGate":
        return self._gate

    @property
    def context(self):
        return self._context

    def admit(self) -> None:
        self.admitted = True

    def release(self, *, log=None) -> bool:
        """Release the slot and the context.  True the first time, False after."""
        with self._lock:
            if self.released or not self.admitted:
                return False
            self.released = True
        self._gate.release()
        release = getattr(self._manager, "release", None)
        if callable(release):
            try:
                release(self._context)
            except Exception as exc:  # noqa: BLE001 - bookkeeping, never a response
                message = (f"routing context release failed: "
                           f"{type(exc).__name__}: {exc}")
                print(message, file=sys.stderr, flush=True)
                if callable(log):
                    log("%s", message)
        return True


# ---------------------------------------------------------------------------
# Runtime version: one immutable context per request (development document §10.3).
# ---------------------------------------------------------------------------

ROUTING_RUNTIME_MANAGER = None
ROUTING_RUNTIME_MANAGER_LOCK = threading.Lock()
ROUTING_RUNTIME_MANAGER_ERROR: str | None = None
ROUTING_RUNTIME_CONTROL_SERVER = None
ROUTING_RUNTIME_CONTROL_ERROR: str | None = None
ROUTING_RUNTIME_CONTROL_LOCK = threading.RLock()


def _sha256_of(path) -> str | None:
    """SHA-256 of one file, or ``None`` when it cannot be read.

    Used only to *report and check* whether a served artifact is the one the
    active version declares (plan §6-4, 跨代混读).  A read failure is ``None``
    and therefore never compares equal to a declared digest.
    """
    try:
        with open(path, "rb") as handle:
            digest = hashlib.sha256()
            for block in iter(lambda: handle.read(1 << 20), b""):
                digest.update(block)
        return digest.hexdigest()
    except OSError:
        return None


def _routing_context_loader(pointer, manager=None):
    """Load only files named in this generation. 只装载本版清单登记的文件。"""
    payload = dict(pointer)
    generation = payload["generationPath"]
    declared = payload["files"]
    graph_rel = "data/v1/graph-v1.json"
    graph_path = active_artifact_path_from_manifest(ROOT, payload, graph_rel)
    graph_bytes = graph_path.read_bytes()
    observed = hashlib.sha256(graph_bytes).hexdigest()
    if observed != declared[graph_rel]["sha256"]:
        raise ValueError("Graph changed during activation")
    document = json.loads(graph_bytes)
    del graph_bytes
    graph_identity = {
        "path": str(graph_path),
        "declaredSha256": declared[graph_rel]["sha256"],
        "actualSha256": observed,
        "matchesDeclaredVersion": observed == declared[graph_rel]["sha256"],
    }
    read_model_rel = ARTIFACT_READ_MODEL_PATH
    read_model = None
    acquisition_relations = None
    acquisition_context_identity = None
    context_rel = ".local-work/read-model/acquisition-routing-context.json"
    v5_rel = "data/v1/entities/formal-composable-acquisition-routes-v5.json"
    if generation and all(
        relative in declared
        for relative in (read_model_rel, context_rel, v5_rel)
    ):
        try:
            read_model = active_artifact_path_from_manifest(ROOT, payload, read_model_rel)
            context_path = active_artifact_path_from_manifest(ROOT, payload, context_rel)
            v5_path = active_artifact_path_from_manifest(ROOT, payload, v5_rel)
            context_payload = json.loads(context_path.read_text(encoding="utf-8"))
            source_artifacts = context_payload.get("sourceArtifacts") or {}
            v5_sha256 = _sha256_of(v5_path)
            if context_payload.get("schema") != "elden-ring-routing-acquisition-context@1":
                raise ValueError("acquisition routing context schema is unsupported")
            if not isinstance(source_artifacts.get("readModelSnapshotId"), str):
                raise ValueError("acquisition routing context has no read-model identity")
            if source_artifacts.get("formalComposableRoutesV5Sha256") != v5_sha256:
                raise ValueError("acquisition routing context names a different V5 registry")
            metadata_connection = sqlite3.connect(
                read_model.as_uri() + "?mode=ro", uri=True
            )
            try:
                metadata = dict(metadata_connection.execute(
                    "SELECT key, value FROM metadata WHERE key IN ('snapshot_id', 'input_hashes')"
                ).fetchall())
            finally:
                metadata_connection.close()
            input_hashes = json.loads(metadata.get("input_hashes") or "{}")
            if metadata.get("snapshot_id") != source_artifacts["readModelSnapshotId"]:
                raise ValueError("acquisition routing context names a different read model")
            if input_hashes.get("formalComposableRoutesV5") != v5_sha256:
                raise ValueError("read model and V5 registry were built from different inputs")
            candidate_relations = context_payload.get("acquisitionRelations")
            if not isinstance(candidate_relations, list):
                raise ValueError("acquisition routing context has no relation list")
            relation_ids = [row.get("id") for row in candidate_relations
                            if isinstance(row, dict)]
            if (len(relation_ids) != len(candidate_relations)
                    or len(set(relation_ids)) != len(relation_ids)):
                raise ValueError("acquisition routing context has malformed or duplicate relations")
            graph_nodes = {
                row.get("id") for row in (document or {}).get("nodes", [])
                if isinstance(row, dict)
            }
            for relation in candidate_relations:
                entity_ids = relation.get("entityIds")
                if (not isinstance(entity_ids, list)
                        or any(not isinstance(value, str) or not value for value in entity_ids)):
                    raise ValueError("acquisition routing relation has invalid entity identities")
                if not isinstance(relation.get("endpoints"), list):
                    raise ValueError("acquisition routing relation has no endpoint list")
                endpoint_ids = [endpoint.get("endpointId")
                                for endpoint in relation["endpoints"]
                                if isinstance(endpoint, dict) and endpoint.get("endpointId")]
                if len(set(endpoint_ids)) != len(endpoint_ids):
                    raise ValueError(
                        f"acquisition relation {relation.get('id')!r} has duplicate endpoint ids"
                    )
                for endpoint in relation["endpoints"]:
                    if not isinstance(endpoint, dict):
                        raise ValueError("acquisition routing endpoint is malformed")
                    node_id = endpoint.get("nodeId")
                    if node_id is not None and node_id not in graph_nodes:
                        raise ValueError(
                            f"acquisition endpoint node {node_id!r} is absent from the active graph"
                        )
                    if node_id is not None and (
                        not isinstance(endpoint.get("endpointId"), str)
                        or not endpoint["endpointId"].startswith("endpoint-")
                        or endpoint.get("endpointIdentityBasis") not in {"native", "assigned"}
                        or not isinstance(endpoint.get("endpointPhysicalKey"), str)
                    ):
                        raise ValueError("plannable endpoint lacks its stable identity or physical key")
            if context_payload.get("relationCount") != len(candidate_relations):
                raise ValueError("acquisition routing relation count does not match")
            endpoint_count = sum(len(row["endpoints"]) for row in candidate_relations)
            if context_payload.get("endpointCount") != endpoint_count:
                raise ValueError("acquisition routing endpoint count does not match")
            acquisition_relations = candidate_relations
            acquisition_context_identity = {
                "path": str(context_path),
                "declaredSha256": (declared.get(context_rel) or {}).get("sha256"),
                "formalComposableRoutesV5Sha256": v5_sha256,
                "readModelSnapshotId": metadata.get("snapshot_id"),
                "matchesActiveVersion": True,
            }
        except (FileNotFoundError, OSError, TypeError, ValueError, sqlite3.Error) as exc:
            print(f"routing context loader: acquisition projection unavailable: "
                  f"{type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            acquisition_relations = None
            acquisition_context_identity = {
                "matchesActiveVersion": False,
                "error": f"{type(exc).__name__}: {exc}",
            }
    # Route-map anchors are versioned display inputs just like the graph and
    # acquisition relations.  Load only the artifact declared by this pointer;
    # the browser may fetch the same file for its catalog view, but the planner's
    # response must carry the exact path anchors it used so the page cannot draw
    # points from a different generation than the route.
    anchor_rel = "data/v1/entities/route-map-anchor-bindings.json"
    map_anchors = None
    map_anchor_context_identity = None
    if generation and anchor_rel in declared:
        try:
            anchor_path = active_artifact_path_from_manifest(ROOT, payload, anchor_rel)
            anchor_payload = json.loads(anchor_path.read_text(encoding="utf-8"))
            if anchor_payload.get("schema") != "elden-ring-route-map-anchor-bindings@1":
                raise ValueError("route-map anchor schema is unsupported")
            records = anchor_payload.get("records")
            if not isinstance(records, list):
                raise ValueError("route-map anchor records are not a list")
            route_node_ids = [record.get("routeNodeId") for record in records
                              if isinstance(record, dict)]
            if (len(route_node_ids) != len(records)
                    or any(not isinstance(node_id, str) or not node_id
                           for node_id in route_node_ids)
                    or len(route_node_ids) != len(set(route_node_ids))):
                raise ValueError("route-map anchor records have malformed or duplicate node ids")
            usable_records = []
            excluded_exact_route_nodes = []
            for record in records:
                if record.get("bindingStatus") != "exact":
                    usable_records.append(record)
                    continue
                point = record.get("marker") or record.get("anchor")
                pixel = point.get("pixel") if isinstance(point, dict) else None
                master = point.get("master") if isinstance(point, dict) else None
                if (not isinstance(pixel, dict)
                        or not isinstance(pixel.get("x"), (int, float))
                        or not isinstance(pixel.get("y"), (int, float))
                        or not isinstance(master, str) or not master):
                    excluded_exact_route_nodes.append(record["routeNodeId"])
                    continue
                usable_records.append(record)
            map_anchors = usable_records
            map_anchor_context_identity = {
                "path": str(anchor_path),
                "declaredSha256": (declared.get(anchor_rel) or {}).get("sha256"),
                "matchesActiveVersion": True,
                "excludedExactRouteNodeIds": excluded_exact_route_nodes,
            }
        except (FileNotFoundError, OSError, TypeError, ValueError) as exc:
            print(f"routing context loader: route-map anchors unavailable: "
                  f"{type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            map_anchors = None
            map_anchor_context_identity = {
                "matchesActiveVersion": False,
                "error": f"{type(exc).__name__}: {exc}",
            }
    # The simplified route display geometry is a versioned display input exactly like
    # the anchors: it is loaded only from the file this pointer declares, so the page
    # can never draw linework from a different generation than the route it belongs to.
    # Its records are simplified, evidence-backed display lines computed from exact
    # anchors (``scripts/build-route-display-geometry.py``); they are NOT verified
    # per-metre walking geometry and the service reports that distinction.
    display_rel = "data/v1/entities/route-display-geometry-v1.json"
    route_display_roads = None
    route_display_identity = None
    if generation and display_rel in declared:
        try:
            display_path = active_artifact_path_from_manifest(ROOT, payload, display_rel)
            display_payload = json.loads(display_path.read_text(encoding="utf-8"))
            if display_payload.get("schema") != "elden-ring-route-display-geometry@1":
                raise ValueError("route display geometry schema is unsupported")
            raw_roads = display_payload.get("roads")
            if not isinstance(raw_roads, list):
                raise ValueError("route display geometry roads are not a list")
            usable_roads = []
            excluded_roads = []
            seen_road_ids = set()
            for road in raw_roads:
                if not isinstance(road, dict):
                    raise ValueError("route display geometry road is not an object")
                road_id = road.get("roadId")
                master = road.get("master")
                from_pixel, to_pixel = road.get("fromPixel"), road.get("toPixel")
                if (not isinstance(road_id, str) or not road_id
                        or road_id in seen_road_ids
                        or not isinstance(master, str) or not master
                        or not isinstance(from_pixel, dict) or not isinstance(to_pixel, dict)
                        or not isinstance(from_pixel.get("x"), (int, float))
                        or not isinstance(from_pixel.get("y"), (int, float))
                        or not isinstance(to_pixel.get("x"), (int, float))
                        or not isinstance(to_pixel.get("y"), (int, float))
                        or not isinstance(road.get("fromNodeId"), str)
                        or not isinstance(road.get("toNodeId"), str)):
                    excluded_roads.append(str(road_id))
                    continue
                seen_road_ids.add(road_id)
                usable_roads.append(road)
            # Cross-plane links: two exact anchors on DIFFERENT master tiles.  They are
            # validated here too, but they are NOT roads (never joined by a line); the
            # service reports them so the page can locate each end on its own basemap.
            raw_links = display_payload.get("crossPlaneLinks") or []
            if not isinstance(raw_links, list):
                raise ValueError("route display geometry crossPlaneLinks is not a list")

            def _anchor_ok(anchor: Any) -> bool:
                return (isinstance(anchor, dict)
                        and isinstance(anchor.get("master"), str) and bool(anchor["master"])
                        and isinstance((anchor.get("pixel") or {}).get("x"), (int, float))
                        and isinstance((anchor.get("pixel") or {}).get("y"), (int, float)))

            usable_links = []
            excluded_links = []
            for link in raw_links:
                from_anchor = link.get("fromAnchor") if isinstance(link, dict) else None
                to_anchor = link.get("toAnchor") if isinstance(link, dict) else None
                if (not isinstance(link, dict)
                        or not isinstance(link.get("roadId"), str) or not link["roadId"]
                        or not isinstance(link.get("fromNodeId"), str)
                        or not isinstance(link.get("toNodeId"), str)
                        or not _anchor_ok(from_anchor)
                        or not _anchor_ok(to_anchor)
                        or from_anchor.get("master") == to_anchor.get("master")):
                    excluded_links.append(str((link or {}).get("roadId")))
                    continue
                usable_links.append(link)
            route_display_roads = {
                "schema": display_payload.get("schema"),
                "roads": usable_roads,
                "crossPlaneLinks": usable_links,
                "summary": dict(display_payload.get("summary") or {}),
                "excludedRoadIds": excluded_roads,
                "excludedCrossPlaneLinkIds": excluded_links,
            }
            route_display_identity = {
                "path": str(display_path),
                "declaredSha256": (declared.get(display_rel) or {}).get("sha256"),
                "matchesActiveVersion": True,
                "excludedRoadIds": excluded_roads,
            }
        except (FileNotFoundError, OSError, TypeError, ValueError) as exc:
            print(f"routing context loader: route display geometry unavailable: "
                  f"{type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            route_display_roads = None
            route_display_identity = {
                "matchesActiveVersion": False,
                "error": f"{type(exc).__name__}: {exc}",
            }
    rules_version = payload.get("rulesVersion")
    if not isinstance(rules_version, str) or not rules_version.strip():
        raise ValueError("Active generation has no rules version")
    return {
        "graph": document,
        # A snapshot document is scenario-shaped (nodes/edges/conditions), which is
        # what the runtime expects for `scenario`.
        "scenario": document,
        "snapshotId": payload.get("snapshotId") or payload.get("snapshot_id"),
        "rulesVersion": rules_version,
        "readModelPath": str(read_model.relative_to(ROOT)) if read_model else None,
        "acquisitionRelations": acquisition_relations,
        "acquisitionContextIdentity": acquisition_context_identity,
        "mapAnchors": map_anchors,
        "mapAnchorContextIdentity": map_anchor_context_identity,
        "routeDisplayRoads": route_display_roads,
        "routeDisplayIdentity": route_display_identity,
        # Provenance of the exact document served, so a consumer (or a test) can
        # see that the graph came from the active version and not from a
        # working-tree copy (plan §6-4).
        "graphVersionIdentity": graph_identity,
        "displayManifest": {
            "basemapId": payload.get("label"),
            "calibrationVersion": payload.get("label"),
        },
    }


def routing_runtime_manager():
    """Open the active version without performing maintenance.
    服务只读打开当前版本，恢复由维护命令执行。
    """
    global ROUTING_RUNTIME_MANAGER, ROUTING_RUNTIME_MANAGER_ERROR
    global ROUTING_RUNTIME_CONTROL_SERVER, ROUTING_RUNTIME_CONTROL_ERROR
    if ROUTING_RUNTIME_MANAGER is not None:
        _ensure_local_runtime_control(ROUTING_RUNTIME_MANAGER)
        return ROUTING_RUNTIME_MANAGER
    with ROUTING_RUNTIME_MANAGER_LOCK:
        if ROUTING_RUNTIME_MANAGER is None:
            if routing_runtime is None:
                ROUTING_RUNTIME_MANAGER_ERROR = "routing.runtime is unavailable"
                return None
            config = {"contextLoader": _routing_context_loader}
            try:
                manager = routing_runtime.RuntimeManager(root=ROOT, config=config)
                manager.load_active()
            except (OSError, ValueError, routing_runtime.RuntimeActivationError) as exc:
                ROUTING_RUNTIME_MANAGER_ERROR = f"{type(exc).__name__}: {exc}"
                return None
            ROUTING_RUNTIME_MANAGER = manager
            ROUTING_RUNTIME_MANAGER_ERROR = None
        if ROUTING_RUNTIME_MANAGER is not None:
            _ensure_local_runtime_control(ROUTING_RUNTIME_MANAGER)
        return ROUTING_RUNTIME_MANAGER


def _ensure_local_runtime_control(manager):
    """Start the authenticated, non-HTTP control channel for this data root."""
    global ROUTING_RUNTIME_CONTROL_SERVER, ROUTING_RUNTIME_CONTROL_ERROR
    with ROUTING_RUNTIME_CONTROL_LOCK:
        if runtime_control is None:
            ROUTING_RUNTIME_CONTROL_ERROR = "routing.runtime_control is unavailable"
            return None
        if ROUTING_RUNTIME_CONTROL_SERVER is not None:
            if getattr(ROUTING_RUNTIME_CONTROL_SERVER, "root_id", None) == \
                    runtime_control.runtime_root_id(ROOT):
                return ROUTING_RUNTIME_CONTROL_SERVER
            ROUTING_RUNTIME_CONTROL_ERROR = (
                "a control listener for a different data root is already active")
            return None
        try:
            require_match = getattr(manager, "require_active_pointer_match", None)
            if callable(require_match):
                require_match(True)
            elif hasattr(manager, "_require_active_pointer_match"):
                manager._require_active_pointer_match = True
            expected_lock = os.path.abspath(os.path.join(
                os.fspath(ROOT), ".local-work", "data-maintenance", "activation.lock"))
            actual_lock = getattr(manager, "activation_lock_path", None)
            if actual_lock is None or os.path.normcase(os.path.abspath(
                    os.fspath(actual_lock))) != os.path.normcase(expected_lock):
                raise RuntimeError(
                    "runtime manager activation lock does not match the maintenance "
                    "activator lock")
            ROUTING_RUNTIME_CONTROL_SERVER = runtime_control.start_local_runtime_control(
                manager, ROOT)
            ROUTING_RUNTIME_CONTROL_ERROR = None
        except Exception as exc:  # local control failure must not crash read-only service
            ROUTING_RUNTIME_CONTROL_ERROR = f"{type(exc).__name__}: {exc}"
            print(f"local runtime control unavailable: {ROUTING_RUNTIME_CONTROL_ERROR}",
                  file=sys.stderr, flush=True)
        return ROUTING_RUNTIME_CONTROL_SERVER


def stop_local_runtime_control():
    """Stop only the control listener owned by this process."""
    global ROUTING_RUNTIME_CONTROL_SERVER
    with ROUTING_RUNTIME_CONTROL_LOCK:
        control = ROUTING_RUNTIME_CONTROL_SERVER
        ROUTING_RUNTIME_CONTROL_SERVER = None
        if control is not None:
            try:
                control.close()
            except Exception as exc:  # pragma: no cover - shutdown cleanup
                print(f"local runtime control shutdown failed: {type(exc).__name__}: {exc}",
                      file=sys.stderr, flush=True)


def _context_version(context) -> dict[str, object]:
    """Pull the run-version triple off a runtime context, by its frozen names."""
    return {
        "snapshotId": getattr(context, "snapshot_id", None),
        "rulesVersion": getattr(context, "rules_version", None),
        "activationSequence": getattr(context, "activation_sequence", None),
    }


def _normalise_runtime_state(state, triple: dict[str, object]) -> dict[str, object]:
    """Merge whatever the runtime reports into the frozen ``runtime-state@1``.

    Every key of the contracted shape is always present, so a consumer never
    has to guess whether a field is missing or null.
    """
    result: dict[str, object] = {
        "snapshotId": triple.get("snapshotId"),
        "rulesVersion": triple.get("rulesVersion"),
        "activationSequence": triple.get("activationSequence"),
        "ready": False,
        "capabilities": {},
        "preparing": {},
        "error": None,
    }
    if isinstance(state, dict):
        for key in ("snapshotId", "snapshot_id"):
            if state.get(key):
                result["snapshotId"] = state[key]
        for key in ("rulesVersion", "rules_version"):
            if state.get(key):
                result["rulesVersion"] = state[key]
        for key in ("activationSequence", "activation_sequence"):
            if state.get(key) is not None:
                result["activationSequence"] = state[key]
        if isinstance(state.get("capabilities"), dict):
            result["capabilities"] = dict(state["capabilities"])
        if isinstance(state.get("preparing"), dict):
            result["preparing"] = dict(state["preparing"])
        if state.get("error"):
            result["error"] = str(state["error"])
        if "ready" in state:
            result["ready"] = bool(state["ready"])
        else:
            result["ready"] = _triple_is_complete(result)
    else:
        result["ready"] = _triple_is_complete(result)
    if not result["ready"] and not result["error"]:
        result["error"] = "no complete prepared version is active"
    return result


def _triple_is_complete(state: dict[str, object]) -> bool:
    return bool(
        state.get("snapshotId")
        and state.get("rulesVersion")
        and isinstance(state.get("activationSequence"), int)
        and not isinstance(state.get("activationSequence"), bool)
        and state["activationSequence"] >= 1
    )


def _runtime_call(entry, *args):
    """Call one optional runtime entry point, folding every failure into a message."""
    if not callable(entry):
        return None, None
    try:
        return entry(*args), None
    except TypeError as exc:
        return None, f"{type(exc).__name__}: {exc}"
    except Exception as exc:  # noqa: BLE001 - a broken runtime is a 503, not a crash
        return None, f"{type(exc).__name__}: {exc}"


def routing_runtime_state() -> dict[str, object]:
    """Current run version + readiness, as ``runtime-state@1``.  Never raises."""
    caps = {
        "formalRouting": False,
        "formalPlanEndpoint": "/api/routes/plan",
        "dataWriteEndpoints": False,
        "localMaintenanceControl": False,
        "listenLoopbackOnly": True,
        "planningConcurrencyLimit": ROUTING_LIMITS["planningConcurrencyLimit"],
        "waitingQueueLimit": ROUTING_LIMITS["waitingQueueLimit"],
        "planTimeoutMs": ROUTING_LIMITS["planTimeoutMs"],
        "maxRequestBytes": ROUTING_LIMITS["maxRequestBytes"],
        "maxResultNodes": ROUTING_LIMITS["maxResultNodes"],
        "maxResultEdges": ROUTING_LIMITS["maxResultEdges"],
        "mapFeaturesLimit": ROUTING_LIMITS["mapFeaturesLimit"],
        "versionProbeIntervalMs": ROUTING_LIMITS["versionProbeIntervalMs"],
        "maxCandidateEdges": ROUTING_LIMITS["maxCandidateEdges"],
        "mapMaxSpanX": ROUTING_LIMITS["mapMaxSpanX"],
        "mapMaxSpanY": ROUTING_LIMITS["mapMaxSpanY"],
        "researchInterfacesSeparate": True,
        "configurationSource": ROUTING_LIMITS_SOURCE,
    }
    triple = {"snapshotId": None, "rulesVersion": None, "activationSequence": None}
    if routing_runtime is None:
        state = _normalise_runtime_state(None, triple)
        state["error"] = "routing.runtime is not available"
    else:
        manager = routing_runtime_manager()
        if manager is None:
            state = _normalise_runtime_state(None, triple)
            state["error"] = ROUTING_RUNTIME_MANAGER_ERROR
        else:
            # Preferred: the contracted `runtime-state@1` entry point.  The
            # runtime module owns its exact shape, so several spellings are
            # probed and the frozen context attributes are the fallback.
            reported, call_error = _runtime_call(
                getattr(routing_runtime, "runtime_state", None), manager)
            if reported is None:
                reported, method_error = _runtime_call(getattr(manager, "state", None))
                if reported is None and call_error:
                    call_error = method_error or call_error
            if reported is None:
                context, context_error = _runtime_call(getattr(manager, "current", None))
                if context is None:
                    state = _normalise_runtime_state(None, triple)
                    state["error"] = context_error or call_error or (
                        "runtime exposes no state entry point or current()")
                else:
                    if isinstance(reported_context := context, dict):
                        state = _normalise_runtime_state(reported_context, triple)
                    else:
                        state = _normalise_runtime_state(
                            _context_version(context), _context_version(context))
            else:
                state = _normalise_runtime_state(reported, triple)
    state["capabilities"] = {**caps, **(state.get("capabilities") or {})}
    state["capabilities"]["formalRouting"] = bool(state["ready"])
    if runtime_control is not None:
        state["runtimeRootId"] = runtime_control.runtime_root_id(ROOT)
        state["capabilities"]["localMaintenanceControl"] = (
            runtime_control.local_runtime_control_ready(ROOT))
    else:
        state["runtimeRootId"] = None
    if ROUTING_RUNTIME_CONTROL_ERROR:
        state["localMaintenanceControlError"] = ROUTING_RUNTIME_CONTROL_ERROR
    preparing = state.get("preparing") or {}
    if not isinstance(preparing, dict) or not preparing:
        preparing = {
            "state": "ready" if state["ready"] else "not_ready",
            "reason": None if state["ready"] else state.get("error"),
        }
    state["preparing"] = preparing
    return state


def _routing_version_triple() -> dict[str, object]:
    """The triple used to stamp responses and verify cursors."""
    state = routing_runtime_state()
    return {
        "snapshotId": state.get("snapshotId"),
        "rulesVersion": state.get("rulesVersion"),
        "activationSequence": state.get("activationSequence"),
    }


def _routing_service_is_ready() -> bool:
    """True only when a COMPLETE prepared version is active (§7.4, §10.1).

    Deliberately derived from the same ``runtime-state@1`` answer that
    ``/api/runtime/state`` reports, so the readiness a player is shown and the
    readiness this service acts on can never disagree.
    """
    try:
        state = routing_runtime_state()
    except Exception as exc:  # noqa: BLE001 - an unreadable state is not ready
        print(f"routing readiness check failed: {type(exc).__name__}: {exc}",
              file=sys.stderr, flush=True)
        return False
    return bool(state.get("ready"))


def _routing_transition_fields() -> dict[str, object]:
    """The transitional version fields added to existing responses (2号契约 §7).

    Deliberately additive: every pre-existing field keeps its name, position and
    value.  ``null`` means "no complete prepared version is active yet", which is
    the truthful answer while the routing domains are still landing.
    """
    try:
        triple = _routing_version_triple()
    except Exception as exc:  # noqa: BLE001 - never let bookkeeping break a read path
        print(f"routing version fields unavailable: {type(exc).__name__}: {exc}",
              file=sys.stderr, flush=True)
        return {"activationSequence": None, "rulesVersion": None}
    return {
        "activationSequence": triple.get("activationSequence"),
        "rulesVersion": triple.get("rulesVersion"),
    }


# ---------------------------------------------------------------------------
# Formal node index for GET /api/routes/nodes.
#
# Built from the ALREADY-PREPARED runtime graph.  It never reads a source file,
# never extracts evidence, never audits and never rebuilds an index on disk:
# development document §1.2 forbids a player request from triggering material
# extraction, evidence review, whole-map indexing or database rebuilds.
# ---------------------------------------------------------------------------

ROUTING_NODE_INDEX_CACHE: "OrderedDict[tuple, list]" = OrderedDict()
ROUTING_NODE_INDEX_CACHE_CAPACITY = 4
ROUTING_NODE_INDEX_LOCK = threading.RLock()


def _formal_node_index(context) -> list[dict[str, object]]:
    """Deterministic, sorted index of the formal graph's searchable endpoints."""
    key = (
        getattr(context, "snapshot_id", None),
        getattr(context, "rules_version", None),
        getattr(context, "activation_sequence", None),
    )
    with ROUTING_NODE_INDEX_LOCK:
        cached = ROUTING_NODE_INDEX_CACHE.get(key)
        if cached is not None:
            ROUTING_NODE_INDEX_CACHE.move_to_end(key)
            return cached
    graph = getattr(context, "graph", None)
    if graph is None:
        raise RoutingRequestRejected(
            503, ERROR_NO_READY_VERSION, None,
            "the active runtime context carries no prepared formal graph",
        )
    nodes = getattr(graph, "nodes", None)
    if nodes is None:
        raise RoutingRequestRejected(
            503, ERROR_NO_READY_VERSION, None,
            "the prepared formal graph exposes no node view",
        )
    reachable_endpoints: set[str] = set()
    for edge in (getattr(graph, "edges", ()) or ()):
        try:
            reachable_endpoints.add(edge["from"])
            reachable_endpoints.add(edge["to"])
        except (KeyError, TypeError):
            continue
    grace_ids = getattr(graph, "grace_ids", frozenset()) or frozenset()
    index: list[dict[str, object]] = []
    for node_id, record in nodes.items():
        if not isinstance(record, dict):
            record = dict(record)
        label = record.get("label") or node_id
        aliases = record.get("aliases")
        if not isinstance(aliases, (list, tuple)):
            # A missing/!list aliases field means "no aliases", never an
            # iteration over None.
            aliases = ()
        index.append({
            "nodeId": node_id,
            "label": label,
            "kind": record.get("kind"),
            "region": record.get("region"),
            "layer": record.get("layer"),
            "mapId": record.get("mapId"),
            "x": record.get("x"),
            "y": record.get("y"),
            "isGrace": node_id in grace_ids,
            "endpointEligible": node_id in reachable_endpoints,
            "search": (
                normalize_search_text(str(label)),
                normalize_search_text(str(node_id)),
                tuple(normalize_search_text(str(alias))
                      for alias in aliases if isinstance(alias, str)),
                normalize_search_text(str(record.get("region") or "")),
            ),
        })
    index.sort(key=lambda row: row["nodeId"])
    with ROUTING_NODE_INDEX_LOCK:
        ROUTING_NODE_INDEX_CACHE[key] = index
        ROUTING_NODE_INDEX_CACHE.move_to_end(key)
        while len(ROUTING_NODE_INDEX_CACHE) > ROUTING_NODE_INDEX_CACHE_CAPACITY:
            ROUTING_NODE_INDEX_CACHE.popitem(last=False)
    return index


def encode_routing_cursor(*, snapshot_id, rules_version, activation_sequence,
                          offset: int, query: str, kind: str) -> str:
    """Base64url cursor that pins the FULL run version (development document §7.1)."""
    payload = {
        "schema": ROUTING_CURSOR_SCHEMA,
        "snapshotId": snapshot_id,
        "rulesVersion": rules_version,
        "activationSequence": activation_sequence,
        "offset": int(offset),
        "query": query,
        "kind": kind,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True,
                     separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_routing_cursor(cursor: str, current: dict[str, object]) -> dict[str, object]:
    """Decode and version-check one pagination cursor.

    A cursor whose ``snapshotId`` differs from the active run version is refused
    with 409 ``version_conflict`` rather than being reinterpreted against another
    generation (development document §10.3, §3.3 item 3).
    """
    padded = cursor + "=" * (-len(cursor) % 4)
    try:
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
    except (ValueError, UnicodeDecodeError, json.JSONDecodeError, binascii.Error) as exc:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, "cursor", f"cursor is not a decodable cursor: {exc}"
        ) from None
    if not isinstance(payload, dict) or payload.get("schema") != ROUTING_CURSOR_SCHEMA:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, "cursor", "cursor schema is not recognised")
    for key, label in (("snapshotId", "snapshotId"), ("rulesVersion", "rulesVersion"),
                       ("activationSequence", "activationSequence")):
        if payload.get(key) != current.get(key):
            raise RoutingRequestRejected(
                409, ERROR_VERSION_CONFLICT, "cursor",
                f"cursor {label} {payload.get(key)!r} is no longer active; "
                f"current {label} is {current.get(key)!r}",
            )
    offset = payload.get("offset")
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, "cursor", "cursor offset must be a non-negative integer")
    return payload


def _positive_int_query(query: dict[str, list[str]], name: str, *, default: int,
                        maximum: int) -> int:
    raw = _query_value(query, name).strip()
    if not raw:
        return default
    try:
        value = int(raw, 10)
    except ValueError:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, name, f"{name} must be a base-10 integer") from None
    if value < 1:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, name, f"{name} must be >= 1")
    if value > maximum:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, name,
            f"{name} must not exceed the configured limit {maximum}")
    return value


def _finite_query(query: dict[str, list[str]], name: str, *, default: float | None) -> float | None:
    raw = _query_value(query, name).strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, name, f"{name} must be a number") from None
    if not math.isfinite(value):
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, name, f"{name} must be a finite number")
    return value


def _identifier_field(value: str, name: str) -> str:
    if value and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value):
        raise RoutingRequestRejected(
            400, ERROR_INVALID_VALUE, name,
            f"{name} must match [A-Za-z0-9][A-Za-z0-9._-]{{0,127}}")
    return value


def _require_snapshot_match(query: dict[str, list[str]], current: dict[str, object]) -> None:
    """Honour an explicit ``snapshot_id`` / ``snapshotId`` query parameter."""
    requested = _query_value(query, "snapshot_id", "snapshotId").strip()
    if not requested:
        return
    active = current.get("snapshotId")
    if requested != active:
        raise RoutingRequestRejected(
            409, ERROR_VERSION_CONFLICT, "snapshot_id",
            f"requested snapshot {requested} is not the active run version "
            f"({active!r})",
        )


# ---------------------------------------------------------------------------
# Error mapping: the §7.4 table, expressed once (development document §7.4).
#
# | category                                        | HTTP | error_code        |
# | normal conclusion (reachable/unreachable/...)    |  200 | -                 |
# | format / field / length / value error            |  400 | invalid_* / ...   |
# | named object missing or retired                  |  404 | object_not_found  |
# | expected version expired                         |  409 | version_conflict  |
# | player-state or configuration conflict           |  422 | state_conflict    |
# | computation queue full                           |  429 | queue_full        |
# | no complete usable version / unavailable         |  503 | no_ready_version  |
# | deadline or work ceiling reached                 |  200 | status=budget_exceeded |
#
# Transport-level statuses that the PAGE needs (413, 500) are NOT invented here:
# 413 mirrors ``routing.contract.parse_request``'s own oversized-body answer so
# the transport and the contract agree, and 500 is a real internal failure, never
# a re-labelled contract category.
# ---------------------------------------------------------------------------

ROUTING_PLAN_PATH = "/api/routes/plan"
ROUTING_GET_PATHS = frozenset({
    "/api/runtime/state",
    "/api/routes/options",
    "/api/routes/nodes",
    "/api/map/features",
})
ROUTING_MAP_LAYERS = {"surface", "underground", "legacy", "all"}

# Per-process counters; reported through /api/runtime/state so an operator can
# see real behaviour instead of inferring it (development document §14.2).
ROUTING_METRICS = Counter({
    "plansStarted": 0,
    "plansCompleted": 0,
    "planBudgetExceeded": 0,
    "queueFull": 0,
    "versionConflicts": 0,
    "noReadyVersion": 0,
    "clientDisconnects": 0,
})


def _classify_routing_exception(exc) -> RoutingRequestRejected | None:
    """Translate one exception into a contraction-defined rejection, or None.

    ``None`` means "this is not a contract category" - the caller must then
    decide, so a genuine programming fault is never silently rewritten into a
    tidy 400/503 and mistaken for expected behaviour.
    """
    status = getattr(exc, "status_code", None)
    code = getattr(exc, "error_code", None)
    if isinstance(status, int) and isinstance(code, str) and code:
        return RoutingRequestRejected(status, code, getattr(exc, "field", None),
                                     str(exc))
    # ``routing.runtime.VersionConflict`` is frozen to carry exactly these two
    # attributes (2号契约 §5).  Class-name matching is the fallback for a runtime
    # revision that raises before the attributes are attached.
    if type(exc).__name__ == "VersionConflict":
        return RoutingRequestRejected(409, ERROR_VERSION_CONFLICT,
                                      getattr(exc, "field", None), str(exc))
    if isinstance(exc, SnapshotChangedError):
        return RoutingRequestRejected(409, ERROR_VERSION_CONFLICT, "snapshot_id",
                                      str(exc))
    if isinstance(exc, FileNotFoundError):
        return RoutingRequestRejected(404, ERROR_OBJECT_NOT_FOUND, None, str(exc))
    if isinstance(exc, KeyError):
        return RoutingRequestRejected(404, ERROR_OBJECT_NOT_FOUND, None, str(exc))
    return None


def _describe_routing_rejection(exc) -> tuple[int, str, str | None, str]:
    """Normalise any rejection into ``(status, error_code, field, message)``.

    A raw exception first goes through :func:`_classify_routing_exception`, so a
    ``VersionConflict`` raised by ``routing.runtime``, a ``SnapshotChangedError``
    or a not-found error is mapped by the §7.4 table even when it reaches this
    function directly instead of via the request path.
    """
    classified = _classify_routing_exception(exc)
    if classified is not None:
        exc = classified
    status = getattr(exc, "status_code", None)
    code = getattr(exc, "error_code", None)
    if not isinstance(status, int):
        status = 500
    if not isinstance(code, str) or not code:
        code = "internal_error"
    field = getattr(exc, "field", None)
    if field is not None:
        field = str(field)
    message = getattr(exc, "message", None) or str(exc)
    return status, code, field, str(message)


def _parse_routing_request(body: bytes):
    """Validate one request body through the contracted parser.

    ``routing.contract`` owns every field rule; with it absent the endpoint can
    only answer 503, because guessing the schema here would be a second,
    divergent source of truth about the request format.
    """
    if routing_contract is None:
        raise RoutingRequestRejected(
            503, ERROR_NO_READY_VERSION, None,
            "routing.contract is not available in this build",
        )
    parser = getattr(routing_contract, "parse_request_mapping_or_bytes", None)
    if not callable(parser):
        parser = getattr(routing_contract, "parse_request", None)
    if not callable(parser):
        raise RoutingRequestRejected(
            503, ERROR_NO_READY_VERSION, None,
            "routing.contract exposes no request parser",
        )
    return parser(body, max_bytes=int(ROUTING_LIMITS["maxRequestBytes"]))


def _self_check_response(response: dict, *, log=None) -> list[str]:
    """Run the contract's own envelope check and LOUDLY report any violation.

    Development document §7.3 is the minimum-information rule; a response that
    does not satisfy it is a defect, so it is logged explicitly.  It is NOT
    silently replaced with an error: the computed route is still real
    information, and dropping it would hide the defect behind a plausible 500.
    """
    validator = getattr(routing_contract, "validate_response_envelope", None) if routing_contract else None
    if not callable(validator):
        return []
    try:
        problems = validator(response)
    except Exception as exc:  # noqa: BLE001 - the validator must never break a reply
        print(f"response envelope self-check raised: {type(exc).__name__}: {exc}",
              file=sys.stderr, flush=True)
        return []
    if problems:
        detail = "; ".join(str(item) for item in problems)
        message = f"response envelope self-check FAILED: {detail}"
        print(message, file=sys.stderr, flush=True)
        if callable(log):
            log("%s", message)
    return list(problems or [])


def _budget_exceeded_envelope(request, context, started: float, queued_ms: int) -> dict:
    """A truthful §7.4 ``budget_exceeded`` answer for a request that ran out of time.

    ``status`` and ``navigation.state`` are set together so the mapping in
    ``routing.contract.validate_response_envelope`` holds: ``budget_exceeded`` is
    one of the two terminal statuses exempt from the navigation/acquisition
    mapping.  ``explanation.complete=False`` says the result is incomplete, so a
    consumer can never read this as "no road exists in the game".
    """
    triple = _context_version(context)
    return {
        "schema": _contract_constant("RESPONSE_SCHEMA", "formal-route-response@1"),
        "requestId": request.get("requestId"),
        "snapshotId": triple["snapshotId"],
        "rulesVersion": triple["rulesVersion"],
        "activationSequence": triple["activationSequence"],
        "status": "budget_exceeded",
        "resolvedTarget": {
            "kind": (request.get("target") or {}).get("kind"),
            "nodeId": (request.get("target") or {}).get("nodeId"),
            "entityId": (request.get("target") or {}).get("entityId"),
            "relationId": (request.get("target") or {}).get("relationId"),
            "endpointId": (request.get("target") or {}).get("endpointId"),
            "physicalInstanceId": None,
            "bindingIds": [],
            "resolution": "not_evaluated",
        },
        "navigation": {
            "state": "not_evaluated",
            "nodes": [],
            "edges": [],
            "score": None,
            "cost": None,
            "risk": None,
            "steps": None,
            "evaluated": False,
        },
        "acquisition": {
            "state": "not_applicable",
            "reason": "the planning deadline passed before the target was evaluated",
            "conditions": [],
        },
        "mapDisplay": {
            "applicable": False,
            "anchors": [],
            "basemapId": None,
            "calibrationVersion": None,
            "gaps": [{
                "kind": "budget_exceeded",
                "detail": "no navigation result exists for this request",
            }],
        },
        "explanation": {
            "category": "budget_exhausted",
            "items": [{
                "kind": "rule",
                "id": "planTimeoutMs",
                "state": "exhausted",
                "reason": (
                    f"the planning deadline of {ROUTING_LIMITS['planTimeoutMs']} ms "
                    "was reached; the calculation is incomplete and must not be "
                    "cached as unreachable"
                ),
            }],
            "complete": False,
        },
        "provenanceRefs": [],
        "simulated": bool((request.get("travel") or {}).get("simulateAllGraces")),
        "metrics": {
            "elapsedMs": int((time.monotonic() - started) * 1000),
            "queuedMs": int(queued_ms),
            "expandedNodes": None,
            "expandedEdges": None,
        },
    }


def _build_routing_options(handler, context, triple: dict) -> dict:
    """``GET /api/routes/options``: preferences, explicit base facts, phase groups.

    Base facts and phase groups come from the PREPARED runtime context only.
    This handler never reads a source file and never derives a new condition:
    development document §6.1 requires an explicit schema for the base-fact
    input range, and §1.2 forbids a player request from triggering extraction.
    """
    graph = getattr(context, "graph", None)
    conditions = getattr(graph, "conditions", None) if graph is not None else None
    base_facts: list[dict[str, object]] = []
    defs = getattr(context, "conditions", None)
    if isinstance(defs, dict) and defs:
        source = defs
    elif conditions is not None:
        try:
            source = dict(conditions)
        except (TypeError, ValueError):
            source = {}
    else:
        source = {}
    base_condition_ids: list[str] = []
    for condition_id, record in sorted(source.items()):
        if not isinstance(record, dict):
            continue
        # A derived condition (expression/mode) is evaluated, never asserted
        # directly by a client (development document §6.1).
        if "expression" in record or "mode" in record:
            continue
        base_condition_ids.append(str(condition_id))
        base_facts.append({
            "id": str(condition_id),
            "label": record.get("label") or str(condition_id),
            "hint": record.get("hint"),
            "kind": "legacy_base_condition",
        })

    profiles = getattr(context, "travel_profiles", None)
    if not isinstance(profiles, list) or not profiles:
        profiles = [
            {"id": "physical_no_fast_travel", "label": "物理拓扑 / 禁止快速旅行",
             "dynamicFastTravel": False},
            {"id": "normal_fast_travel", "label": "正常流程 / 允许快速旅行",
             "dynamicFastTravel": True},
        ]
    groups = getattr(context, "exclusive_groups", None)
    if not isinstance(groups, list):
        groups = []
    travel_rule_id = getattr(context, "travel_rule_id", None)
    return {
        "schema": "formal-route-options@1",
        "preferences": [
            {
                "id": preference_id,
                "weight": float(weight),
                "label": ROUTING_PREFERENCE_LABELS.get(preference_id, preference_id),
            }
            for preference_id, weight in sorted(PREFERENCE_WEIGHTS.items())
        ],
        "weightSemantics": (
            "edgeScore = cost + risk * weight; these are the existing scoring "
            "weights, not measured travel seconds or probabilities"
        ),
        "baseFacts": base_facts,
        "baseFactInputMode": {
            "mode": "explicit",
            "note": (
                "only the listed legacy base conditions may be asserted through "
                "worldState.legacyBaseConditionIds; derived conditions are computed "
                "and can never be forced active by naming them"
            ),
            "derivedConditionIds": sorted(
                str(condition_id) for condition_id, record in source.items()
                if isinstance(record, dict)
                and ("expression" in record or "mode" in record)
            ),
        },
        "legacyBaseConditionIds": base_condition_ids,
        "phaseGroups": groups,
        "travel": {
            "profiles": profiles,
            "defaultProfileId": "physical_no_fast_travel",
            "fastTravelRuleId": travel_rule_id,
            "forbiddenSourceIds": sorted(getattr(context, "forbidden_source_ids", []) or []),
            "forbiddenTargetIds": sorted(getattr(context, "forbidden_target_ids", []) or []),
            "requiresExplicitActivatedGraces": True,
            "simulateAllGracesIsSimulation": True,
        },
        "limits": {
            "maxRequestBytes": ROUTING_LIMITS["maxRequestBytes"],
            "planningConcurrencyLimit": ROUTING_LIMITS["planningConcurrencyLimit"],
            "waitingQueueLimit": ROUTING_LIMITS["waitingQueueLimit"],
            "planTimeoutMs": ROUTING_LIMITS["planTimeoutMs"],
            "maxResultNodes": ROUTING_LIMITS["maxResultNodes"],
            "maxResultEdges": ROUTING_LIMITS["maxResultEdges"],
            "maxCandidateEdges": ROUTING_LIMITS["maxCandidateEdges"],
            "versionProbeIntervalMs": ROUTING_LIMITS["versionProbeIntervalMs"],
        },
        **triple,
    }


ROUTING_PREFERENCE_LABELS = {
    "balanced": "综合时间与风险",
    "fast": "最少总代价",
    "safe": "最低风险",
}

PRODUCT_STATIC_FILES = player_files(ROOT) | {"index.html"}


class AppHandler(SimpleHTTPRequestHandler):
    """Small dependency-free server for the Online Verified V1 UI and data."""

    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".webp": "image/webp",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    # Client disconnects are NORMAL traffic, not server faults.  Measured: a client that
    # aborts mid-response makes the write raise BrokenPipeError / ConnectionResetError inside
    # `socketserver`, and the default error handler prints a full TRACEBACK for each one - 12
    # disconnects produced 12 tracebacks.  The service itself stays healthy (HTTP 200 after 3
    # abrupt RSTs), but the log becomes floodable at one traceback per connection for free,
    # which buries real errors and wastes the write.
    #
    # These exceptions are therefore handled here: a single concise line, no traceback.  Every
    # OTHER exception still propagates to `handle_error`, so a genuine fault remains loud.
    CLIENT_DISCONNECT_ERRORS = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)

    # Bound how long ONE connection may occupy a worker thread.  Measured with timeout=None:
    # 1000 idle connections that send NOTHING spawned 1001 threads, all parked forever in
    # `rfile.readline()`, and RSS rose ~22 MiB.  The service still answered on loopback, so this
    # is not an availability failure at that scale - but an inert client could grow the thread
    # count without bound, and the contract names 超时 (timeout) explicitly in item 6.
    #
    # 60 s is far above any legitimate request on this read path (the largest measured response is
    # 11.83 MiB and the slowest cold verification is ~10 s), so it cannot cut off real work.
    # CPython's handle_one_request ALREADY catches TimeoutError, logs it and closes the
    # connection, so no extra error handling is needed here.
    timeout = 60

    def handle_one_request(self):
        try:
            return super().handle_one_request()
        except self.CLIENT_DISCONNECT_ERRORS as exc:
            # The peer went away mid-response.  Nothing to send and nothing to fix; the
            # request's work is discarded, which is the client's prerogative.
            self.close_connection = True
            try:
                self.log_message("client disconnected during response: %s", exc.__class__.__name__)
            except (OSError, ValueError):
                pass

    def handle(self):
        try:
            return super().handle()
        except self.CLIENT_DISCONNECT_ERRORS as exc:
            self.close_connection = True
            try:
                self.log_message("client disconnected: %s", exc.__class__.__name__)
            except (OSError, ValueError):
                pass

    # ------------------------------------------------------------------
    # Compress admitted assets only after the client opts in.
    # 仅在客户端支持压缩时压缩准许交付的资源。
    # Dynamic JSON compression. 64 KiB is chosen because below it the gzip header and the
    # CPU cost exceed the bytes saved, and because every measured real payload above it
    # (topology 11.83 MiB, detail 1.02 MiB, abstract-route 0.23 MiB) compresses 12-30x.
    JSON_GZIP_MIN_BYTES = 64 * 1024
    JSON_GZIP_LEVEL = 6
    STATIC_GZIP_MIN_BYTES = 4 * 1024 * 1024
    STATIC_GZIP_MAX_BYTES = 512 * 1024 * 1024
    STATIC_GZIP_EXTENSIONS = (".json", ".jsonl")
    # At most one large static compression in flight.  Compressing the ~282 MiB
    # projection buffers the whole payload, so an unbounded burst of concurrent
    # requests could multiply peak RSS.  A request that cannot take the slot
    # within a short window is served the plain body, which is always correct.
    STATIC_GZIP_SLOT = threading.BoundedSemaphore(1)
    STATIC_GZIP_SLOT_WAIT = 5.0
    STATIC_GZIP_BLOB_LOCK = STATIC_GZIP_BLOB_LOCK
    STATIC_GZIP_BLOB_CACHE = STATIC_GZIP_BLOB_CACHE
    STATIC_GZIP_BLOB_MAX_BYTES = STATIC_GZIP_BLOB_MAX_BYTES
    STATIC_GZIP_INFLIGHT_LOCK = STATIC_GZIP_INFLIGHT_LOCK
    STATIC_GZIP_INFLIGHT = STATIC_GZIP_INFLIGHT
    STATIC_GZIP_INFLIGHT_TIMEOUT = STATIC_GZIP_INFLIGHT_TIMEOUT

    def _static_gzip_disk_meta(self, path: Path, stat: tuple[int, int, int, int]) -> tuple[Path, Path]:
        digest = hashlib.sha256(f"{path}\x00{stat}".encode("utf-8")).hexdigest()
        return (
            STATIC_GZIP_DISK_CACHE_DIR / f"{digest}.gz",
            STATIC_GZIP_DISK_CACHE_DIR / f"{digest}.json",
        )

    def _load_static_gzip_from_disk(self, path: Path, stat):
        """Return a validated on-disk gzip blob for this file identity, or None.

        The sidecar records the blob's SHA-256 and its byte length, so a
        truncated or edited cache entry is discarded instead of served; the
        entry is keyed by the source file's dev/inode/size/mtime identity, so a
        rebuilt projection can never reuse the previous blob.
        """
        blob_path, meta_path = self._static_gzip_disk_meta(path, stat)
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            blob = blob_path.read_bytes()
        except (OSError, ValueError, json.JSONDecodeError):
            return None
        if meta.get("identity") != list(stat):
            return None
        if meta.get("blobBytes") != len(blob) or meta.get("blobSha256") != hashlib.sha256(blob).hexdigest():
            return None
        return blob

    def _reclaim_static_gzip_temporaries(self) -> None:
        """Drop staging files left by a writer that was killed mid-copy.

        A process killed between ``write_bytes`` and ``os.replace`` leaves a
        ``*.tmp-<pid>-<tid>`` file in the cache directory forever, because the
        ``except OSError`` handler never runs for a signal.  Only files whose
        owning pid is gone are removed, so a concurrent writer is never
        disturbed; the cache is regenerable, so this is pure housekeeping.
        """
        try:
            candidates = list(STATIC_GZIP_DISK_CACHE_DIR.glob("*.tmp-*"))
        except OSError:
            return
        for candidate in candidates:
            parts = candidate.name.rsplit(".tmp-", 1)
            if len(parts) != 2:
                continue
            pid_text = parts[1].split("-", 1)[0]
            if not pid_text.isdigit():
                continue
            pid = int(pid_text)
            if pid in (0, os.getpid()):
                continue
            if os.name == "nt":
                try:
                    import ctypes
                    kernel32 = ctypes.windll.kernel32
                    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
                    if handle:
                        exit_code = ctypes.c_ulong()
                        is_active = (kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)) and exit_code.value == 259)
                        kernel32.CloseHandle(handle)
                        if is_active:
                            continue  # still alive: leave its staging file alone
                    elif kernel32.GetLastError() == 5:  # ERROR_ACCESS_DENIED
                        continue  # active process with restricted access
                except Exception:
                    continue
            else:
                try:
                    proc_stat = Path(f"/proc/{pid}")
                    if proc_stat.exists():
                        continue  # still alive: leave its staging file alone
                except Exception:
                    continue
            try:
                candidate.unlink()
            except OSError:
                continue

    def _reclaim_stale_static_gzip_blobs(self, keep_path: Path) -> None:
        """Drop cached blobs that are no longer valid for any current source.

        The cache filename is ``sha256("<source path>\0<dev,inode,size,mtime>")``,
        so every time a source file is replaced -- a rebuild, a republish, a new
        artifact generation -- the SAME source path produces a DIFFERENT filename
        and the previous blob is orphaned.  Nothing removed those orphans, so the
        cache grew without bound across generations: one 282 MiB projection
        cached ~13 MiB per identity, and the number of identities only ever rises.

        A blob is removed when it is not the one just written AND its recorded
        identity no longer matches the source file on disk, i.e. it cannot be
        served any more.  A blob still matching its source is always kept, so a
        live generation is never evicted.  The cache is regenerable, so losing a
        blob costs one recompression, never correctness.
        """
        try:
            entries = list(STATIC_GZIP_DISK_CACHE_DIR.glob("*.json"))
        except OSError:
            return
        for meta_path in entries:
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError, json.JSONDecodeError):
                continue
            blob_path = meta_path.with_name(meta_path.name[: -len(".json")] + ".gz")
            if blob_path == keep_path:
                continue  # never evict the blob we are storing right now
            source = Path(str(meta.get("source", "")))
            identity = meta.get("identity")
            if not isinstance(identity, list) or len(identity) != 4 or not source:
                continue
            try:
                stat = os.stat(source)
            except OSError:
                # The source is gone entirely; the blob can never be served.
                stale = True
            else:
                stale = list(_static_file_identity(source)) != identity
            if not stale:
                continue
            for candidate in (blob_path, meta_path):
                try:
                    candidate.unlink()
                except OSError:
                    pass

    def _store_static_gzip_on_disk(self, path: Path, stat, blob: bytes) -> None:
        blob_path, meta_path = self._static_gzip_disk_meta(path, stat)
        try:
            STATIC_GZIP_DISK_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            self._reclaim_static_gzip_temporaries()
            self._reclaim_stale_static_gzip_blobs(blob_path)
            temporary = blob_path.with_name(f"{blob_path.name}.tmp-{os.getpid()}-{threading.get_ident()}")
            temporary.write_bytes(blob)
            os.replace(temporary, blob_path)
            meta = {
                "schema": "elden-ring-static-gzip-cache@1",
                "source": str(path),
                "identity": list(stat),
                "sourceBytes": stat[2],
                "blobBytes": len(blob),
                "blobSha256": hashlib.sha256(blob).hexdigest(),
                "level": 1,
            }
            temporary_meta = meta_path.with_name(f"{meta_path.name}.tmp-{os.getpid()}-{threading.get_ident()}")
            temporary_meta.write_text(json.dumps(meta, sort_keys=True), encoding="utf-8")
            os.replace(temporary_meta, meta_path)
        except OSError:
            # The cache is an optimization; a read-only or full cache directory
            # must never turn a working static file into a failed response.
            pass

    def _static_gzip_blob(self, path: Path) -> bytes | None:
        """Return the gzip level-1 bytes of ``path``, memoized by file identity.

        The bytes are a pure function of the file content and level, so the only
        correctness requirement is invalidating when the file identity changes.
        Memory is tried first, then a validated on-disk blob that survives a
        server restart, then a fresh read+compress.  The identity is re-checked
        after the read, so a partially-read or replaced file is never cached or
        served as complete.
        """
        stat = _static_file_identity(path)
        if stat is None:
            return None
        key = (str(path), stat)
        with self.STATIC_GZIP_BLOB_LOCK:
            blob = self.STATIC_GZIP_BLOB_CACHE.get(key)
            if blob is not None:
                self.STATIC_GZIP_BLOB_CACHE.move_to_end(key)
                return blob
        blob = self._load_static_gzip_from_disk(path, stat)
        if blob is None:
            key = str(path)
            with STATIC_GZIP_INFLIGHT_LOCK:
                inflight = STATIC_GZIP_INFLIGHT.get(key)
                if inflight is None:
                    inflight = {"done": threading.Event(), "result": None}
                    STATIC_GZIP_INFLIGHT[key] = inflight
                    owner = True
                else:
                    owner = False
            if not owner:
                # another thread is already compressing this exact file
                inflight["done"].wait(timeout=self.STATIC_GZIP_INFLIGHT_TIMEOUT)
                if inflight["result"]:
                    return inflight["result"]
                blob = self._load_static_gzip_from_disk(path, stat)
                if blob is not None:
                    return blob
                return None
            try:
                raw = path.read_bytes()
                if _static_file_identity(path) != stat:
                    return None
                blob = gzip.compress(raw, 1)
                del raw
                self._store_static_gzip_on_disk(path, stat, blob)
            finally:
                inflight["result"] = blob
                inflight["done"].set()
                with STATIC_GZIP_INFLIGHT_LOCK:
                    STATIC_GZIP_INFLIGHT.pop(key, None)
        with self.STATIC_GZIP_BLOB_LOCK:
            self.STATIC_GZIP_BLOB_CACHE[key] = blob
            self.STATIC_GZIP_BLOB_CACHE.move_to_end(key)
            while sum(len(v) for v in self.STATIC_GZIP_BLOB_CACHE.values()) > self.STATIC_GZIP_BLOB_MAX_BYTES:
                if len(self.STATIC_GZIP_BLOB_CACHE) == 1:
                    self.STATIC_GZIP_BLOB_CACHE.popitem(last=False)
                    break
                self.STATIC_GZIP_BLOB_CACHE.popitem(last=False)
        return blob

    def _accepts_gzip(self) -> bool:
        accept = (self.headers.get("Accept-Encoding") or "").lower()
        for token in accept.split(","):
            name, _, params = token.strip().partition(";")
            if name.strip() != "gzip":
                continue
            if "q=0" in params.replace(" ", ""):
                continue
            return True
        return False

    def _static_gzip_eligible(self, path: str) -> Path | None:
        """Return the path if transparent gzip COULD apply, regardless of negotiation.

        Eligibility must be decided independently of the client's Accept-Encoding,
        because `Vary: Accept-Encoding` has to be emitted on the IDENTITY response
        too - that is the whole point of Vary.  Deciding eligibility after the
        accepts-gzip check (as the first version of this fix did) meant the identity
        response never carried the header, so the bug was not actually fixed.
        """
        if not path.endswith(self.STATIC_GZIP_EXTENSIONS):
            return None
        candidate = Path(path)
        try:
            size = candidate.stat().st_size
        except OSError:
            return None
        minimum = self.STATIC_GZIP_MIN_BYTES
        if Path(path).name in {"grace-walks.json", "walk-index.json", "player-sources.json", "player-search.json", "player-trails.json", "player-guide.json"}:
            minimum = self.JSON_GZIP_MIN_BYTES
        if not (minimum <= size <= self.STATIC_GZIP_MAX_BYTES):
            return None
        return candidate

    def _static_gzip_candidate(self, path: str) -> Path | None:
        """Return a path we should actually serve gzipped, or ``None``."""
        if not self._accepts_gzip():
            return None
        return self._static_gzip_eligible(path)

    def _await_static_gzip_blob(self, path: Path) -> bytes | None:
        """Wait (bounded) for another thread's compression of the same file.

        Returns the finished blob, or ``None`` so the caller falls back to the
        plain body when no compression is actually in flight or the wait
        expires.
        """
        deadline = time.monotonic() + self.STATIC_GZIP_INFLIGHT_TIMEOUT
        while time.monotonic() < deadline:
            with STATIC_GZIP_INFLIGHT_LOCK:
                inflight = STATIC_GZIP_INFLIGHT.get(str(path))
            if not inflight:
                break
            if inflight["done"].wait(timeout=0.5):
                return inflight["result"]
            time.sleep(0.05)
        # give the blob cache one last chance in case it was published while we
        # were waking up
        try:
            return self._load_static_gzip_from_disk(path, _static_file_identity(path))
        except (OSError, TypeError):
            return None

    def _send_static_gzip(self, path: Path, ctype: str) -> bool:
        """Send a gzip-compressed static file.  ``True`` if fully handled.

        A slot-busy condition must not degrade the client to the raw body.  If
        the single compression slot is taken, this request waits for the
        in-flight compression of the same file to be published (a bounded wait)
        and then serves the finished blob, so concurrent cold clients all still
        receive gzip instead of one getting gzip and the rest getting hundreds
        of MiB uncompressed.
        """
        if not self.STATIC_GZIP_SLOT.acquire(timeout=self.STATIC_GZIP_SLOT_WAIT):
            compressed = self._await_static_gzip_blob(path)
            if not compressed:
                return False
        else:
            try:
                try:
                    compressed = self._static_gzip_blob(path)
                except OSError:
                    return False
            finally:
                self.STATIC_GZIP_SLOT.release()
        if not compressed:
            return False
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-type", ctype)
        self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(compressed)))
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(compressed)
        return True

    def end_headers(self):  # noqa: N802 - stdlib handler API
        """Emit `Vary: Accept-Encoding` for any gzip-eligible resource.

        The stdlib identity path does not know the resource could have been served
        gzipped, so the header has to be added here, once, for whatever path
        actually sent the response.  Without this the identity body of a
        gzip-eligible file was cacheable WITHOUT Vary while the gzipped body
        carried it, which lets a shared cache hand the 422 MB uncompressed body to
        a client that accepts gzip.
        """
        if getattr(self, "_static_gzip_vary", False) and not getattr(
                self, "_static_gzip_vary_sent", False):
            self._static_gzip_vary_sent = True
            if not self._header_already_sent("Vary"):
                self.send_header("Vary", "Accept-Encoding")
        return super().end_headers()

    def _header_already_sent(self, name: str) -> bool:
        """True if this response already has that header (stdlib keeps a raw list)."""
        wanted = name.lower() + ":"
        try:
            for item in (self._headers_buffer or []):
                text = item.decode("latin-1") if isinstance(item, (bytes, bytearray)) else str(item)
                if text.lower().startswith(wanted):
                    return True
            return False
        except Exception:  # noqa: BLE001 - unknown stdlib internals: be safe, add it
            return False

    def send_head(self):  # noqa: N802 - stdlib handler API
        page = urlparse(self.path)
        if unquote(page.path) in ("/research.html", "/workbench.html"):
            # Retire both addresses without serving cached application scripts.
            # 两个旧地址只返回退役提示，原书签可带着目标转到玩家地图。
            query = parse_qs(page.query, keep_blank_values=True)
            fields = {key: query[key] for key in ("to", "from") if key in query}
            target = "/?" + urlencode(fields, doseq=True) if "to" in fields else "/"
            message = (
                '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
                '<meta name="viewport" content="width=device-width,initial-scale=1">'
                '<title>交界地行路图</title><h1>研究台已退役</h1>'
                f'<p><a href="{escape(target)}">打开玩家地图</a></p></html>'
            ).encode()
            self.send_response(HTTPStatus.GONE)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(message)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return BytesIO(message)
        path = self.translate_path(self.path)
        # Mark Vary whenever the resource COULD be gzipped, before the negotiation
        # check, so the identity response carries it too.
        if self._static_gzip_eligible(path) is not None:
            self._static_gzip_vary = True
        gzip_path = self._static_gzip_candidate(path)
        if gzip_path is not None:
            # Transparent gzip changes the bytes on the wire for the SAME URL, so
            # every response for an eligible resource must carry
            # `Vary: Accept-Encoding` - not only the responses that happen to be
            # gzipped.  Measured before this: the gzipped response carried Vary
            # while the identity response for the same file did not, which lets a
            # shared cache store the 422 MB identity body and hand it to a
            # gzip-capable client.  `_static_gzip_identity` below marks the response
            # so the header is emitted on the identity path too.
            ctype = self.guess_type(str(gzip_path))
            if self._send_static_gzip(gzip_path, ctype):
                return None
            self._static_gzip_vary = True
        return super().send_head()

    def translate_path(self, path):  # noqa: N802 - stdlib handler API
        """Mount development map inputs at the release-stable runtime URL.

        The application always requests ``/assets/maps/...``.  During local
        development those files live under ``.local-assets/maps``; a release
        archive has the same URL backed by its real ``assets/maps`` directory.
        No gameplay code or catalog record needs to know this physical-path
        difference.

        This override also guards EVERY static route, not just the map assets: the
        stdlib's own `send_head` calls `open(path)`, so a NUL byte reaching it raises
        `ValueError: embedded null byte` and the connection is closed with NO HTTP
        response. Measured on the un-overridden paths: `/data/v1/%00`, `/%00` and
        `/assets/%00` all returned zero bytes with no status. A client cannot tell
        that apart from a dead server, so control characters are rejected for all
        paths here and the handler answers a normal 404 instead.
        """
        pathname = unquote(urlparse(path).path).replace("\\", "/")
        if any(ord(character) < 0x20 or ord(character) == 0x7F for character in pathname):
            # Point at a name that cannot exist; the handler answers 404 (a clean
            # status) rather than letting ValueError escape from open().
            return str(ROOT / "__rejected_control_character_path__")
        if pathname.startswith(MAP_PREFIX):
            map_asset_root = map_root(ROOT)
            relative = pathname[len(MAP_PREFIX):]
            parts = PurePosixPath(relative).parts
            # Reject any part that is not a plain name, which also covers
            # the root part, drive letters and empty segments.
            if not parts or any(
                part in {"", ".", "..", "/"} or part.startswith("/") or ":" in part
                or any(ord(character) < 0x20 or ord(character) == 0x7F for character in part)
                for part in parts
            ):
                return str(ROOT / "__missing_map_asset__")
            candidate = map_asset_root.joinpath(*parts)
            root_text = str(map_asset_root)
            if not root_text.endswith(os.sep):
                root_text += os.sep
            if not str(candidate).startswith(root_text):
                return str(ROOT / "__missing_map_asset__")
            # Serve only what the catalog actually references (section 170): the tree holds 7095
            # files, most of it build input and production residue, so the runtime surface is the
            # catalog plus its twelve runtime images.
            if pathname not in product_map_asset_urls():
                return str(ROOT / "__missing_map_asset__")
            return str(candidate)
        # Everything else must be an explicitly admitted product file (see PRODUCT_STATIC_FILES).
        # Without this, the stdlib fallback serves the whole repository including `.git/config`.
        if pathname.lstrip("/") not in PRODUCT_STATIC_FILES:
            return str(ROOT / "__not_a_product_static_file__")
        return super().translate_path(path)

    def _runtime_read_context(self) -> RuntimeReadContext:
        context = getattr(self, "_read_context", None)
        if context is None:
            context = _capture_runtime_read_context()
            self._read_context = context
        return context

    def finish(self):  # noqa: N802 - stdlib handler API
        """Always release this request's pooled read-model connection.

        ``do_GET`` can return through many paths, including ``send_json_error``
        and unexpected exceptions, so the release is centralized here and is
        idempotent.
        """
        try:
            super().finish()
        finally:
            _release_read_model_connection()

    def do_GET(self):  # noqa: N802 - stdlib handler API
        parsed = urlparse(self.path)
        # -- formal routing read endpoints (contract §7.1 / 2号契约 §7) -------
        # Placed before the snapshot-capture branch below because these endpoints
        # take their version from the routing runtime, not from the artifact
        # manifest, and they must answer 503 with a machine-readable reason even
        # when no product generation is published.  Every pre-existing branch is
        # left exactly as it was; this block adds four paths and changes none.
        if parsed.path in ROUTING_GET_PATHS:
            try:
                if parsed.path == "/api/runtime/state":
                    self.send_routing_runtime_state()
                elif parsed.path == "/api/routes/options":
                    self.send_routing_options(parse_qs(parsed.query))
                elif parsed.path == "/api/routes/nodes":
                    self.send_routing_nodes(parse_qs(parsed.query))
                else:
                    self.send_routing_map_features(parse_qs(parsed.query))
            except RoutingRequestRejected as exc:
                self.send_routing_error(exc)
            except Exception as exc:  # noqa: BLE001 - classify, then report honestly
                mapped = _classify_routing_exception(exc)
                if mapped is not None:
                    self.send_routing_error(mapped)
                    return
                print(f"unhandled routing read failure on {parsed.path}: "
                      f"{type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
                self.send_routing_error(RoutingRequestRejected(
                    500, "internal_error", None, f"{type(exc).__name__}: {exc}"))
            return
        if _uses_runtime_snapshot(parsed.path):
            try:
                self._read_context = _capture_runtime_read_context()
                RUNTIME_READ_CONTEXT_STATE.context = self._read_context
            except (OSError, TypeError, ValueError, json.JSONDecodeError) as exc:
                self.send_json_error(exc)
                return
        if parsed.path == "/api/packages/manifest":
            self.send_package_manifest(parse_qs(parsed.query))
            return
        if parsed.path.startswith("/api/packages/"):
            package_id = parsed.path[len("/api/packages/"):]
            self.send_package_file(package_id)
            return
        if parsed.path == "/api/graph":
            self.send_runtime_json_file('data/v1/graph.json', parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/sites-of-grace":
            self.send_catalog_json_file(CATALOG_FILE)
            return
        if parsed.path == "/api/route-profiles":
            self.send_runtime_json_file('data/v1/route-profiles.json', parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/route-map-anchor-bindings":
            self.send_runtime_json_file('data/v1/entities/route-map-anchor-bindings.json', parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/formal-map-anchor-index":
            self.send_runtime_json_file('data/v1/entities/formal-map-anchor-index.json', parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/projected-graces":
            self.send_projected_graces(parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/player-entities":
            self.send_player_entities(parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/player-entity-topology":
            self.send_player_entity_topology(parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/player-entity-abstract-route":
            self.send_player_entity_abstract_route(parse_qs(parsed.query))
            return
        if parsed.path == "/api/catalog/abstract-origins":
            self.send_abstract_origins(parse_qs(parsed.query))
            return
        if parsed.path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def send_package_file(self, package_id: str):
        """Serve one JSONL data package. Package ids are strictly validated so
        a request can never escape the packages directory."""
        if not PACKAGE_ID_RE.fullmatch(package_id):
            self.send_json_error(
                ValueError(f"invalid package id: {package_id!r}"), status=HTTPStatus.BAD_REQUEST
            )
            return
        context = self._runtime_read_context()
        try:
            snapshot_id = context.snapshot_id
            _validate_requested_snapshot(parse_qs(urlparse(self.path).query), snapshot_id)
        except SnapshotChangedError as exc:
            self.send_json_error(exc, status=HTTPStatus.CONFLICT)
            return
        except (OSError, ValueError, sqlite3.Error) as exc:
            self.send_json_error(exc)
            return
        # A well-formed but unpublished package id is a normal client mistake.
        # Resolving it must never propagate out of the handler: that used to
        # reset the connection with no HTTP response at all.
        try:
            path = context.artifact_path(f'data/v1/packages/{package_id}.jsonl')
        except FileNotFoundError:
            self.send_json_error(
                FileNotFoundError(f"package not found: {package_id}"), status=HTTPStatus.NOT_FOUND
            )
            return
        except (OSError, ValueError, sqlite3.Error) as exc:
            self.send_json_error(exc)
            return
        if not path.is_file():
            self.send_json_error(
                FileNotFoundError(f"package not found: {package_id}"), status=HTTPStatus.NOT_FOUND
            )
            return
        try:
            payload = path.read_bytes()
        except OSError as exc:
            self.send_json_error(exc)
            return
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def send_package_manifest(self, query: dict[str, list[str]]):
        """Return the package manifest tagged with the same product snapshot
        used by the database and package endpoints."""
        context = self._runtime_read_context()
        try:
            path = context.artifact_path('data/v1/packages/manifest.json')
            payload = json.loads(path.read_text(encoding="utf-8"))
            snapshot_id = context.snapshot_id
            _validate_requested_snapshot(query, snapshot_id)
            # Transitional run-version fields (2号契约 §7).  Purely additive: the
            # existing snapshotId / snapshotVersion keys keep their exact values,
            # and a reader that does not know the new keys is unaffected.
            payload = {
                **payload,
                "snapshotId": snapshot_id,
                "snapshotVersion": snapshot_id,
                **_routing_transition_fields(),
            }
            self.send_json_payload(payload)
        except SnapshotChangedError as exc:
            self.send_json_error(exc, status=HTTPStatus.CONFLICT)
        except (OSError, ValueError, TypeError, json.JSONDecodeError, sqlite3.Error) as exc:
            self.send_json_error(exc)

    def send_runtime_json_file(self, relative: str, query: dict[str, list[str]]):
        context = self._runtime_read_context()
        try:
            path = context.artifact_path(relative)
            payload = json.loads(path.read_text(encoding="utf-8"))
            snapshot_id = context.snapshot_id
            _validate_requested_snapshot(query, snapshot_id)
            self.send_json_payload({
                **payload,
                "snapshotId": snapshot_id,
                "snapshotVersion": snapshot_id,
                **_routing_transition_fields(),
            })
        except SnapshotChangedError as exc:
            self.send_json_error(exc, status=HTTPStatus.CONFLICT)
        except (OSError, ValueError, TypeError, json.JSONDecodeError, sqlite3.Error) as exc:
            self.send_json_error(exc)

    def send_catalog_json_file(self, path: Path):
        """Serve one catalog file, adding the transitional run-version fields.

        The catalog series is listed in 2号契约 §7 as receiving
        ``activationSequence`` / ``rulesVersion``.  The body is otherwise served
        byte-for-byte as before (same content type, same no-store policy), so
        every existing catalog consumer keeps working unchanged.
        """
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            self.send_json_error(exc)
            return
        if isinstance(payload, dict):
            payload = {**payload, **_routing_transition_fields()}
            self.send_json_payload(payload)
            return
        # A non-object catalog has no field to extend; serve it unchanged rather
        # than reshaping a published payload.
        self.send_json_file(path)

    def send_json_file(self, path: Path):
        try:
            payload = path.read_bytes()
            json.loads(payload)
        except (OSError, json.JSONDecodeError) as exc:
            body = json.dumps({"error": str(exc)}).encode("utf-8")
            self.send_response(HTTPStatus.INTERNAL_SERVER_ERROR)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def send_abstract_origins(self, query: dict[str, list[str]]):
        """List the legal abstraction starts with exact formal identity.

        Each record is one grace whose abstract origin map is exactly bound.
        These are the only starts the player page offers: a legal start, not an
        arbitrary coordinate.  The list never implies a player-executable route.
        """
        context = self._runtime_read_context()
        try:
            snapshot_id = context.snapshot_id
            _validate_requested_snapshot(query, snapshot_id)
        except SnapshotChangedError as exc:
            self.send_json_error(exc, status=HTTPStatus.CONFLICT)
            return
        except (OSError, sqlite3.Error) as exc:
            self.send_json_error(exc)
            return
        try:
            origin_payload = runtime_json('data/v1/entities/abstract-origin-bindings.json', context)
        except (OSError, TypeError, ValueError, json.JSONDecodeError) as exc:
            self.send_json_error(exc)
            return
        try:
            limit = min(max(int(query.get("limit", ["20000"])[0]), 1), 50000)
        except ValueError:
            limit = 20000
        records = [
            {
                "id": row.get("id"),
                "name": row.get("name"),
                "region": row.get("region"),
                "formalNodeId": row.get("formalNodeId"),
                "formalNodeKind": row.get("formalNodeKind"),
                "originMapId": row.get("originMapId"),
                "originMapNodeId": row.get("originMapNodeId"),
                "position": row.get("position"),
                "bindingStatus": (row.get("binding") or {}).get("status"),
                "abstractOriginRouteable": row.get("abstractOriginRouteable") is True,
            }
            for row in origin_payload.get("records", [])
        ][:limit]
        self.send_json_payload({
            "schema": "elden-ring-reachability-map/abstract-origin-list@1",
            "snapshotId": snapshot_id,
            "snapshotVersion": snapshot_id,
            "recordCount": len(records),
            "records": records,
            "playerRouteable": False,
            "routeable": False,
            "note": "合法抽象起点（赐福正式身份绑定）。起点本身不表示连续步行，也不会进入正式玩家路线图。",
        })

    def send_player_entity_abstract_route(self, query: dict[str, list[str]]):
        """Find abstract map paths to one entity's exact acquisition maps.

        The result is deliberately separate from the formal player route graph.
        It reports map-level topology evidence and keeps candidate, external,
        unresolved, and unbound endpoint coverage visible instead of silently
        converting those records into routes.
        """
        entity_id = query.get("id", [""])[0].strip()
        from_map_id = query.get("from_map_id", [""])[0].strip()
        from_node_id = query.get("from_node_id", [""])[0].strip()
        target_map_id = query.get("target_map_id", [""])[0].strip()
        map_pattern = r"m\d+_\d+_\d+_\d+"
        if not entity_id:
            self.send_json_error(ValueError("player entity abstract route requires id"))
            return
        if not from_map_id and not from_node_id:
            self.send_json_error(ValueError("invalid player entity abstract route from_map_id"))
            return
        if target_map_id and not re.fullmatch(map_pattern, target_map_id, flags=re.IGNORECASE):
            self.send_json_error(ValueError("invalid player entity abstract route target_map_id"))
            return
        try:
            max_hops = min(max(int(query.get("max_hops", ["2000"])[0]), 1), 5000)
        except ValueError:
            max_hops = 2000
        try:
            max_paths = min(max(int(query.get("max_paths", ["20"])[0]), 1), 100)
        except ValueError:
            max_paths = 20
        try:
            max_nodes = min(max(int(query.get("max_nodes", ["10000"])[0]), 1), 50000)
        except ValueError:
            max_nodes = 10000
        try:
            context = self._runtime_read_context()
            snapshot_id = context.snapshot_id
            _validate_requested_snapshot(query, snapshot_id)
            route_data = runtime_json('data/v1/entities/abstract-topology-route-graph.json', context)
            origin_payload = runtime_json('data/v1/entities/abstract-origin-bindings.json', context)
            duty_payload = runtime_json('data/v1/entities/abstract-map-duty-classification.json', context)
            bridge_payload = runtime_json('data/v1/entities/acquisition-topology-bridge.json', context)
            contains_payload = runtime_json('data/v1/entities/acquisition-contains-bindings.json', context)
            connection, _model_snapshot_id = _read_model_connection_and_snapshot(context)
            entity, canonical_entity_id, _pagination = _read_model_entity_cached(
                _model_snapshot_id, connection, entity_id
            )
            schema = "elden-ring-reachability-map/player-entity-abstract-route@1"
            if entity is None:
                self.send_json_payload({
                    "schema": schema,
                    "found": False,
                    "entityId": entity_id,
                    "canonicalEntityId": None,
                    "reason": "entity_not_found",
                    "abstractRouteable": False,
                    "playerRouteable": False,
                    "routeable": False,
                })
                return
            origin_resolution = {
                "status": "explicit_map_id" if from_map_id else "unresolved",
                "formalNodeId": from_node_id or None,
                "mapId": from_map_id or None,
            }
            if from_node_id:
                origin_records = [
                    row for row in origin_payload.get("records", [])
                    if row.get("formalNodeId") == from_node_id
                ]
                exact_origin_records = [
                    row for row in origin_records
                    if row.get("abstractOriginRouteable") is True
                ]
                exact_origin_map_ids = sorted({row.get("originMapId") for row in exact_origin_records})
                if len(exact_origin_map_ids) != 1:
                    candidate_rows = [
                        {
                            "id": row.get("id"),
                            "name": row.get("name"),
                            "originMapId": row.get("originMapId"),
                            "status": row.get("binding", {}).get("status"),
                            "abstractOriginRouteable": row.get("abstractOriginRouteable") is True,
                        }
                        for row in origin_records
                    ]
                    self.send_json_payload({
                        "schema": "elden-ring-reachability-map/player-entity-abstract-route@1",
                        "found": True,
                        "entityId": entity_id,
                        "canonicalEntityId": canonical_entity_id,
                        "fromNodeId": from_node_id,
                        "fromMapId": from_map_id or None,
                        "pathFound": False,
                        "reason": "origin_node_not_exactly_bound_to_one_abstract_map",
                        "originResolution": {
                            "status": (
                                "candidate_origin_identity"
                                if candidate_rows
                                else "unbound_origin_identity"
                            ),
                            "formalNodeId": from_node_id,
                            "candidateRecords": candidate_rows,
                        },
                        "abstractRouteable": False,
                        "playerRouteable": False,
                        "routeable": False,
                        "paths": [],
                    })
                    return
                resolved_map_id = exact_origin_map_ids[0]
                if from_map_id and from_map_id != resolved_map_id:
                    self.send_json_error(ValueError("from_node_id and from_map_id identify different abstract maps"))
                    return
                from_map_id = resolved_map_id
                origin_resolution = {
                    "status": "exact_formal_node_to_abstract_map",
                    "formalNodeId": from_node_id,
                    "mapId": from_map_id,
                    "bindingRecordIds": [row.get("id") for row in exact_origin_records],
                }
            if not re.fullmatch(map_pattern, from_map_id, flags=re.IGNORECASE):
                self.send_json_error(ValueError("invalid player entity abstract route from_map_id"))
                return
            map_nodes = {
                row.get("mapId"): row
                for row in route_data.get("nodes", [])
                if row.get("nodeType") == "abstract_map" and row.get("mapId")
            }
            (legal_reached, abstract_map_count, legal_origin_count,
             legal_origin_record_count) = compute_abstract_legal_reachability(
                route_data, origin_payload
            )
            base = {
                "schema": schema,
                "found": True,
                "entityId": entity_id,
                "canonicalEntityId": canonical_entity_id,
                "fromNodeId": from_node_id or None,
                "fromMapId": from_map_id,
                "targetMapId": target_map_id or None,
                "originResolution": origin_resolution,
                "maxHops": max_hops,
                "maxNodes": max_nodes,
                "maxPaths": max_paths,
                "abstractRouteable": False,
                "playerRouteable": False,
                "routeable": False,
            }
            if from_map_id not in map_nodes:
                self.send_json_payload({
                    **base,
                    "pathFound": False,
                    "reason": "origin_map_not_in_abstract_route_graph",
                    "targetMapCount": 0,
                    "paths": [],
                })
                return

            endpoint_groups: dict[str, list[dict[str, object]]] = {}
            endpoint_count = 0
            unbound_endpoint_count = 0
            candidate_endpoint_count = 0
            external_endpoint_count = 0
            unresolved_endpoint_count = 0

            def add_endpoint_reference(
                relation: dict[str, object],
                endpoint: dict[str, object] | None,
                endpoint_index: int | None,
                binding: dict[str, object],
            ) -> None:
                nonlocal endpoint_count
                nonlocal unbound_endpoint_count
                nonlocal candidate_endpoint_count
                nonlocal external_endpoint_count
                nonlocal unresolved_endpoint_count
                map_status = binding.get("mapBindingStatus")
                exact_map_ids = [
                    map_id for map_id in binding.get("mapIds", [])
                    if re.fullmatch(map_pattern, str(map_id), flags=re.IGNORECASE)
                ]
                candidate_map_ids = [
                    map_id for map_id in binding.get("mapCandidateIds", [])
                    if re.fullmatch(map_pattern, str(map_id), flags=re.IGNORECASE)
                ]
                if endpoint is not None or endpoint_index is not None:
                    endpoint_count += 1
                if exact_map_ids:
                    for map_id in exact_map_ids:
                        endpoint_groups.setdefault(map_id, []).append(
                            {
                                "relationId": relation.get("id"),
                                "method": relation.get("method"),
                                "endpointIndex": endpoint_index,
                                "physicalInstanceId": (endpoint or {}).get("physicalInstanceId"),
                                "endpointKind": (endpoint or {}).get("kind") or (endpoint or {}).get("spawnKind"),
                                "mapBindingStatus": map_status,
                            }
                        )
                    return
                if map_status == "candidate_map_instance" or candidate_map_ids:
                    candidate_endpoint_count += 1
                elif map_status in {"external_map_scope", "unresolved_map_scope"}:
                    external_endpoint_count += 1
                elif map_status in {"unresolved_map_instance", "map_index_unavailable"}:
                    unresolved_endpoint_count += 1
                else:
                    unbound_endpoint_count += 1

            for relation in entity.get("acquisitions", []):
                endpoints = relation.get("endpointInstances", [])
                if endpoints:
                    for endpoint_index, endpoint in enumerate(endpoints):
                        binding = endpoint.get("topologyBinding") or relation.get("topologyBinding") or {}
                        add_endpoint_reference(relation, endpoint, endpoint_index, binding)
                else:
                    binding = relation.get("topologyBinding") or {}
                    if binding.get("mapIds") or binding.get("mapCandidateIds"):
                        add_endpoint_reference(relation, None, None, binding)

            # Location occurrences are routeable targets too: a world-map
            # location (church, ruins, palace) carries its own map binding.
            for occurrence in entity.get("occurrences", []):
                occurrence_binding = occurrence.get("topologyBinding") or {}
                add_endpoint_reference(
                    {
                        "id": f"occurrence:{occurrence.get('kind') or 'occurrence'}:{occurrence.get('map')}",
                        "method": occurrence.get("kind") or "occurrence",
                    },
                    occurrence,
                    None,
                    occurrence_binding,
                )

            if target_map_id:
                endpoint_groups = {
                    target_map_id: endpoint_groups.get(target_map_id, [])
                }

            selected_relation_id = query.get("relation_id", [""])[0].strip()
            formal_route_objective: dict[str, object] | None = None
            selected_index_raw = query.get("endpoint_index", [""])[0].strip()
            selected_instance_id = query.get("endpoint_instance_id", [""])[0].strip()
            selected_endpoint: dict[str, object] | None = None
            if selected_relation_id:
                wanted_index = int(selected_index_raw) if selected_index_raw.isdigit() else None
                endpoint_groups = {
                    map_id: [
                        reference for reference in references
                        if reference.get("relationId") == selected_relation_id
                        and (wanted_index is None or reference.get("endpointIndex") == wanted_index)
                        and (not selected_instance_id or reference.get("physicalInstanceId") == selected_instance_id)
                    ]
                    for map_id, references in endpoint_groups.items()
                }
                endpoint_groups = {
                    map_id: references
                    for map_id, references in endpoint_groups.items()
                    if references
                }
                for relation in entity.get("acquisitions", []):
                    if relation.get("id") != selected_relation_id:
                        continue
                    endpoints = relation.get("endpointInstances", [])
                    selected_matches = [
                        (index, endpoint) for index, endpoint in enumerate(endpoints)
                        if (wanted_index is None or index == wanted_index)
                        and (not selected_instance_id or endpoint.get("physicalInstanceId") == selected_instance_id)
                    ]
                    if selected_matches:
                        selected_endpoint_index, endpoint_entry = selected_matches[0]
                        selected_endpoint = {
                            "relationId": selected_relation_id,
                            "endpointIndex": selected_endpoint_index,
                            "physicalInstanceId": endpoint_entry.get("physicalInstanceId"),
                            "method": relation.get("method"),
                            "map": endpoint_entry.get("map"),
                            "part": endpoint_entry.get("part"),
                            "position": endpoint_entry.get("position"),
                            "mapStudioLayer": endpoint_entry.get("mapStudioLayer"),
                            "kind": endpoint_entry.get("kind")
                            or endpoint_entry.get("spawnKind"),
                            "topologyBinding": endpoint_entry.get("topologyBinding"),
                            "sourceEvidence": endpoint_entry.get("sourceEvidence"),
                        }
                    elif not endpoints:
                        selected_endpoint = {
                            "relationId": selected_relation_id,
                            "method": relation.get("method"),
                            "endpointInstances": 0,
                        }
                formal_route_objective: dict[str, object] | None = None
                try:
                    bridge_record_ids = {
                        row.get("id")
                        for row in bridge_payload.get("records", [])
                        if row.get("relationId") == selected_relation_id
                        and (row.get("abstractAnchor") or {}).get("mapIds")
                    }
                    if bridge_record_ids:
                        region_nodes = sorted({
                            node_id
                            for binding in (contains_payload.get("bindings") or [])
                            if binding.get("bridgeRecordId") in bridge_record_ids
                            and binding.get("containsStatus") == "region_containment"
                            for node_id in (binding.get("routeNodeIds") or [])
                        })
                        if region_nodes:
                            formal_route_objective = {
                                "routeNodeIds": region_nodes,
                                "basis": "region_containment",
                                "evidence": "acquisition-contains-bindings region hub anchor in the formal player route graph",
                            }
                except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                    formal_route_objective = None

            objectives_by_relation: dict[str, list[str]] = {}
            try:
                relation_ids = {
                    str(rel.get("id"))
                    for rel in entity.get("acquisitions", [])
                    if rel.get("id")
                }
                if relation_ids:
                    # Use the GENERATION-scoped index instead of re-scanning all 81847 bridge
                    # records per request. Only the filter by THIS entity's relation ids is
                    # request-dependent; the grouping is not. Measured: the per-request scan cost
                    # 31.7 ms of a 105.6 ms warm handler with 81847 dict.get calls on one line,
                    # while filtering the cached 49106-relation map costs 5.4 ms.
                    _index = bridge_records_by_relation(snapshot_id, bridge_payload)
                    bridge_by_relation: dict[str, list[str]] = {
                        relation_id: _index[relation_id]
                        for relation_id in relation_ids
                        if relation_id in _index
                    }
                    if bridge_by_relation:
                        wanted = {
                            record_id
                            for ids in bridge_by_relation.values()
                            for record_id in ids
                        }
                        # Reverse index, built ONCE, instead of re-scanning every
                        # relation for every binding. The previous shape was
                        # O(bindings x relations): measured on the real payloads there are
                        # 81847 contains bindings and 49106 anchored relations, and it
                        # performed 4,010,463 dict.get calls on this one line during a
                        # single request for a 1512-relation entity. Verified exactly
                        # equivalent (the reverse map preserves every relation a record
                        # belongs to - and on the real data no record id belongs to more
                        # than one relation anyway): 418.6 -> 54.3 ms, 7.7x, byte-identical
                        # output.
                        relations_by_record: dict[str, list[str]] = {}
                        for relation_id, record_ids in bridge_by_relation.items():
                            for record_id in record_ids:
                                relations_by_record.setdefault(record_id, []).append(relation_id)
                        # Look up only the wanted records in the GENERATION-scoped index instead of
                        # scanning all 81847 bindings. Measured: the scan cost 31.4 ms of a 114.5 ms
                        # warm handler and used 2679 of 81847 rows (3.3%). bridgeRecordId is unique
                        # across the file, so the index is lossless.
                        #
                        # ORDER MATTERS: the previous sequential scan appended node ids in FILE order,
                        # and `wanted` is a SET. Iterating it directly reordered
                        # formalObjectivesByRelation entries - byte-different output with identical
                        # sizes, caught by the byte-identity comparison. The index therefore carries
                        # the file order and this loop walks the wanted ids in THAT order.
                        _bindings, _binding_order = contains_bindings_by_record(snapshot_id, contains_payload)
                        for bridge_record_id in _binding_order:
                            if bridge_record_id not in wanted:
                                continue
                            _entry = _bindings.get(str(bridge_record_id))
                            if _entry is None:
                                continue
                            _status, node_ids = _entry
                            if _status != "region_containment" or not node_ids:
                                continue
                            for relation_id in relations_by_record.get(bridge_record_id, ()):
                                objectives_by_relation.setdefault(relation_id, [])
                                for node_id in node_ids:
                                    if node_id not in objectives_by_relation[relation_id]:
                                        objectives_by_relation[relation_id].append(node_id)
            except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                objectives_by_relation = {}

            edge_by_id = {row.get("id"): row for row in route_data.get("edges", [])}
            raw_adjacency = route_data.get("adjacency", {})
            adjacency = {
                source: [
                    edge_by_id[edge_id].get("toMapId")
                    for edge_id in edge_ids
                    if edge_id in edge_by_id and edge_by_id[edge_id].get("toMapId")
                ]
                for source, edge_ids in raw_adjacency.items()
            }
            search = bounded_map_bfs(
                adjacency,
                [from_map_id],
                endpoint_groups.keys(),
                max_hops=max_hops,
                max_nodes=max_nodes,
            )
            visited = search["visited"]
            predecessor = search["predecessor"]

            def build_path(target: str) -> tuple[list[str], list[dict[str, object]]]:
                edge_ids: list[str] = []
                map_ids = [target]
                current = target
                while current != from_map_id:
                    previous = predecessor[current]
                    edge_id = next(
                        edge_id
                        for edge_id in raw_adjacency.get(previous, [])
                        if (edge_by_id.get(edge_id) or {}).get("toMapId") == current
                    )
                    edge_ids.append(edge_id)
                    map_ids.append(previous)
                    current = previous
                edge_ids.reverse()
                map_ids.reverse()
                return map_ids, [edge_by_id[edge_id] for edge_id in edge_ids]

            target_statuses = []
            paths = []
            duty_class_by_map: dict[str, str] = {}
            try:
                duty_class_by_map = {
                    row.get("mapId"): row.get("dutyClass")
                    for row in duty_payload.get("records", [])
                    if row.get("mapId")
                }
            except (OSError, TypeError, ValueError, json.JSONDecodeError):
                duty_class_by_map = {}
            for map_id in sorted(endpoint_groups):
                references = endpoint_groups[map_id]
                reachable = map_id in visited
                in_graph = map_id in map_nodes
                duty_class = duty_class_by_map.get(map_id)
                status = {
                    "mapId": map_id,
                    "endpointCount": len(references),
                    "relationIds": sorted({row.get("relationId") for row in references if row.get("relationId")}),
                    "inAbstractRouteGraph": in_graph,
                    "reachable": reachable,
                    "abstractRouteable": reachable,
                    "playerRouteable": False,
                    "routeable": False,
                }
                if duty_class:
                    status["dutyClass"] = duty_class
                if reachable:
                    map_ids, edges = build_path(map_id)
                    status["pathEdgeCount"] = len(edges)
                    if len(paths) < max_paths:
                        warnings = [
                            {
                                "edgeId": edge.get("id"),
                                "conditionStatus": edge.get("conditionStatus"),
                                "requires": edge.get("requires") or [],
                            }
                            for edge in edges
                            if edge.get("conditionStatus") not in {None, "", "not_evaluated"}
                            or edge.get("requires")
                        ]
                        paths.append(
                            {
                                "targetMapId": map_id,
                                "endpointCount": len(references),
                                "endpointReferenceCount": len(references),
                                "endpointReferences": references[:100],
                                "mapIds": map_ids,
                                "maps": [map_nodes[row] for row in map_ids],
                                "edges": edges,
                                "warnings": warnings,
                                "abstractRouteable": True,
                                "playerRouteable": False,
                                "routeable": False,
                            }
                        )
                elif not in_graph:
                    status["reason"] = "target_map_not_in_abstract_route_graph"
                elif search["budgetExhausted"]:
                    status["reason"] = "abstract_route_search_budget_exhausted"
                elif duty_class == "non_player_navigation_carrier":
                    status["reason"] = "target_map_is_non_player_navigation_carrier"
                elif duty_class == "legal_independent_component":
                    status["reason"] = "target_map_in_legal_independent_component"
                else:
                    status["reason"] = "no_identity_backed_abstract_topology_path"
                target_statuses.append(status)

            reachable_target_count = sum(row["reachable"] for row in target_statuses)
            self.send_json_payload({
                **base,
                "pathFound": bool(paths),
                "selectedEndpoint": selected_endpoint,
                "selectedRelationId": selected_relation_id or None,
                "formalRouteObjective": formal_route_objective,
                "formalObjectivesByRelation": objectives_by_relation,
                "visitedMapCount": len(visited),
                "edgesScanned": search["edgesScanned"],
                "budgetExhausted": search["budgetExhausted"],
                "targetMapCount": len(target_statuses),
                "reachableTargetMapCount": reachable_target_count,
                "unreachableTargetMapCount": len(target_statuses) - reachable_target_count,
                "endpointCount": endpoint_count,
                "unboundEndpointCount": unbound_endpoint_count,
                "candidateEndpointCount": candidate_endpoint_count,
                "externalEndpointCount": external_endpoint_count,
                "unresolvedEndpointCount": unresolved_endpoint_count,
                "targetMapStatuses": target_statuses,
                "paths": paths,
                "abstractRouteable": bool(paths),
                "playerRouteable": False,
                "routeable": False,
                "universalLegalReachability": {
                    "legalOriginCount": legal_origin_record_count,
                    "legalOriginMapCount": legal_origin_count,
                    "abstractMapCount": abstract_map_count,
                    "reachableMapCount": len(legal_reached),
                    "entityTargetMapCount": len(endpoint_groups),
                    "entityTargetMapsInLegalReachability": sum(
                        1 for map_id in endpoint_groups if map_id in legal_reached
                    ),
                },
                "note": "这是从指定起始地图到实体精确获取地图端点的抽象拓扑证据路径；它不表示连续步行，也不会进入正式玩家路线图。",
            })
        except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            self.send_json_error(exc)

    def send_projected_graces(self, query: dict[str, list[str]]):
        """Removed: the projected-pixel snapshot came from an unlicensed
        third-party repository (jw-ofs/elden-ring-map) and was dropped when the
        project switched to self-datamined grace positions."""
        self.send_json_payload(
            {
                "schema": "elden-ring-reachability-map/projected-grace-query@1",
                "removed": True,
                "record_count": 0,
                "records": [],
                "note": "projected grace view removed: source markers.js had no license; use local-grace-positions (game-local XYZ) instead",
            }
        )


    def load_player_entity_index(self):
        global PLAYER_ENTITY_INDEX_CACHE
        if PLAYER_ENTITY_INDEX_CACHE is None:
            PLAYER_ENTITY_INDEX_CACHE = sanitize_player_entity_payload(
                json.loads(PLAYER_ENTITY_INDEX_FILE.read_bytes())
            )
        return PLAYER_ENTITY_INDEX_CACHE

    def send_player_entities(self, query: dict[str, list[str]]):
        """Serve the player-facing entity/acquisition projection.

        This endpoint is intentionally independent from route packages. An
        entity can be returned with a semantic-only or unbound topology state;
        that state is data shown to the player, not a reason to drop the entity
        from search.
        """
        return self.send_player_entities_read_model(query)

    def send_player_entities_read_model(self, query: dict[str, list[str]]):
        """Serve search/detail pages from one immutable SQLite snapshot."""
        search = normalize_search_text(_query_value(query, "q"))
        entity_id = _query_value(query, "id").strip()
        kind = _query_value(query, "kind").strip().casefold()
        category = _query_value(query, "category").strip().casefold()
        family = _query_value(query, "family").strip().casefold()
        technical_flag = _query_value(query, "include_technical", "includeTechnical", "research").strip().casefold()
        include_technical = technical_flag in {"1", "true", "yes", "on"} or bool(kind or category)
        page = page_value(_query_value(query, "page", default="1"), 1, 1_000_000)
        limit = page_value(_query_value(query, "limit", default=str(SEARCH_LIMIT_DEFAULT)), SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX)
        relation_page = page_value(_query_value(query, "relation_page", "relationPage", default="1"), 1, 1_000_000)
        relation_limit = page_value(_query_value(query, "relation_limit", "relationLimit", default=str(RELATION_PAGE_DEFAULT)), RELATION_PAGE_DEFAULT, RELATION_PAGE_MAX)
        endpoint_page = page_value(_query_value(query, "endpoint_page", "endpointPage", default="1"), 1, 1_000_000)
        endpoint_limit = page_value(_query_value(query, "endpoint_limit", "endpointLimit", default=str(ENDPOINT_PAGE_DEFAULT)), ENDPOINT_PAGE_DEFAULT, ENDPOINT_PAGE_MAX)
        try:
            request_context = self._runtime_read_context()
            connection, snapshot_id = _read_model_connection_and_snapshot(request_context)
            _validate_requested_snapshot(query, snapshot_id)
            snapshot = {"snapshotId": snapshot_id, "snapshotVersion": snapshot_id}
            if entity_id:
                entity, canonical_id, pagination = _read_model_cached(
                    (snapshot_id, "detail", entity_id, relation_page, relation_limit, endpoint_page, endpoint_limit),
                    lambda: load_entity(
                        connection,
                        entity_id,
                        relation_page=relation_page,
                        relation_limit=relation_limit,
                        endpoint_page=endpoint_page,
                        endpoint_limit=endpoint_limit,
                    ),
                )
                if entity is not None:
                    acquisition_relations = _catalog_acquisition_relations(
                        request_context, connection
                    )
                    entity = _project_catalog_acquisition_routes(
                        entity, acquisition_relations
                    )
                self.send_json_payload({
                    "schema": "elden-ring-reachability-map/player-entity-detail@2",
                    **snapshot,
                    "found": entity is not None,
                    "entity": entity,
                    "requestedId": entity_id,
                    "canonicalEntityId": canonical_id,
                    "pagination": pagination,
                })
                return

            family_keyword = {
                "盾牌": "shield", "盾": "shield", "法杖": "staff",
                "圣印记": "sacred_seal", "弓": "bow", "弓箭": "bow",
                "弩": "crossbow", "弩箭": "crossbow", "弩炮": "ballista",
                "大弩": "ballista", "火把": "torch",
            }.get(search) if not kind and not family and not category else None
            category_keyword = {
                "战灰": "ash_of_war", "护符": "accessory", "骨灰": "spirit_ash",
                "铃珠": "bell_bearing", "锻造石": "smithing_stone", "铃兰": "grave_glovewort",
                "地图残片": "map_fragment", "石剑钥匙": "stone_sword_key", "记忆石": "memory_stone",
                "星光碎片": "starlight_shard", "死根": "deathroot", "防具": "armor",
                "防具套装": "armor_set", "套装": "armor_set",
            }.get(search) if not kind and not family and not category else None
            # First honor the normalized text/alias match.  Keyword families
            # are fallbacks, not hard filters: “铃兰” is a shared alias for
            # both grave and ghost glovewort and must not discard half the
            # category.
            actual_family = family
            actual_category = category
            # Cache the search page too, not just entity detail.  Measured: the
            # search branch was never routed through _read_model_cached, so
            # `stats.cacheEntries` stayed 0 across repeated identical searches
            # while detail requests incremented it - meaning every repeated
            # search re-ran its SQL, including the unfiltered "list all" query
            # the UI issues as `?limit=1` to read `stats` (10154 rows scanned and
            # temp-sorted, ~3.5 s, for one row it discards).
            matches, total, pagination = _read_model_cached(
                (snapshot_id, "search", search, kind, actual_category,
                 actual_family, include_technical, page, limit),
                lambda: search_entities(
                    connection,
                    search,
                    kind=kind,
                    category=actual_category,
                    family=actual_family,
                    include_technical=include_technical,
                    page=page,
                    limit=limit,
                ),
            )
            if not matches and family_keyword:
                matches, total, pagination = _read_model_cached(
                    (snapshot_id, "search", "", kind, actual_category,
                     family_keyword, include_technical, page, limit),
                    lambda: search_entities(
                        connection, "", kind=kind, category=actual_category,
                        family=family_keyword, include_technical=include_technical,
                        page=page, limit=limit,
                    ),
                )
            if not matches and category_keyword:
                matches, total, pagination = _read_model_cached(
                    (snapshot_id, "search", "", kind, category_keyword,
                     actual_family, include_technical, page, limit),
                    lambda: search_entities(
                        connection, "", kind=kind, category=category_keyword,
                        family=actual_family, include_technical=include_technical,
                        page=page, limit=limit,
                    ),
                )
            # Preserve the useful “套/套装” compatibility query without a
            # Python scan: retry the normalized shorter term only if needed.
            if not matches and search.endswith("套装") and len(search) > 2:
                matches, total, pagination = search_entities(
                    connection, search[:-2], kind=kind, category=actual_category,
                    family=actual_family, include_technical=include_technical,
                    page=page, limit=limit,
                )
            if not matches and search.endswith("套") and len(search) > 1:
                matches, total, pagination = search_entities(
                    connection, search[:-1], kind=kind, category=actual_category,
                    family=actual_family, include_technical=include_technical,
                    page=page, limit=limit,
                )
            quality_full = _query_value(query, "quality").strip().casefold() == "full"
            quality = _read_model_quality(
                connection,
                only=(
                    frozenset({
                        "quality_stats",
                        "quality_coverage_gaps",
                        "quality_online_source_gaps",
                        "quality_verified_no_drop_facts",
                        "quality_verified_unused_map_lot_facts",
                        "quality_seller_unresolved_records",
                        "quality_service_menu_records",
                        "quality_test_shop_row_records",
                    })
                    if quality_full
                    else frozenset({"quality_stats"})
                ),
            )
            quality_stats = dict(quality.get("quality_stats") or {})
            quality_stats.update({
                "readModel": True,
                "cacheCapacity": PLAYER_ENTITY_READ_MODEL_CACHE_CAPACITY,
                "cacheMaxBytes": PLAYER_ENTITY_READ_MODEL_CACHE_MAX_BYTES,
                "cacheUsedBytes": PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE_BYTES,
                "cacheEntries": len(PLAYER_ENTITY_READ_MODEL_RESPONSE_CACHE),
                "categoryCounts": dict(Counter(row.get("category") for row in matches)),
                "weaponFamilyCounts": dict(Counter(row.get("weaponFamily") for row in matches if row.get("weaponFamily"))),
            })
            self.send_json_payload({
                "schema": "elden-ring-reachability-map/player-entity-query@2",
                **snapshot,
                "query": {
                    "q": search, "kind": kind, "category": category,
                    "family": family, "includeTechnical": include_technical,
                    "page": page, "limit": limit,
                },
                "record_count": len(matches),
                "total_matches": total,
                "records": matches,
                "pagination": pagination,
                "stats": quality_stats,
                "coverageGaps": quality.get("quality_coverage_gaps", []) if quality_full else [],
                "onlineSourceGaps": quality.get("quality_online_source_gaps", []) if quality_full else [],
                "verifiedNoDropFacts": quality.get("quality_verified_no_drop_facts", []) if quality_full else [],
                "verifiedUnusedMapLotFacts": quality.get("quality_verified_unused_map_lot_facts", []) if quality_full else [],
                "sellerUnresolvedRecords": quality.get("quality_seller_unresolved_records", []) if quality_full else [],
                "serviceMenuRecords": quality.get("quality_service_menu_records", []) if quality_full else [],
                "testShopRowRecords": quality.get("quality_test_shop_row_records", []) if quality_full else [],
            })
        except SnapshotChangedError as exc:
            self.send_json_error(exc, status=HTTPStatus.CONFLICT)
        except (OSError, KeyError, TypeError, ValueError, sqlite3.Error, json.JSONDecodeError) as exc:
            self.send_json_error(exc)

    def send_player_entity_topology(self, query: dict[str, list[str]]):
        """Expose the acquisition-to-topology bridge without fabricating edges.

        Acquisition records and route records remain independently usable. The
        response reports whether each acquisition endpoint is a formal route
        anchor, a semantic graph endpoint, a coordinate-only endpoint, or not
        bound. Only formal route anchors are eligible for route planning.
        """
        global ABSTRACT_TOPOLOGY_ROUTE_GRAPH_CACHE
        global ACQUISITION_TOPOLOGY_BRIDGE_CACHE
        entity_id = query.get("id", [""])[0].strip()
        known_entity_ids_raw = (
            query.get("known_entity_ids", [""])[0]
            or query.get("knownEntityIds", [""])[0]
        )
        known_entity_ids = None
        if known_entity_ids_raw.strip():
            known_entity_ids = {
                item.strip()
                for item in known_entity_ids_raw.split(",")
                if item.strip()
            }
        facts_raw = query.get("facts", [""])[0]
        facts: dict[str, bool] = {}
        for item in facts_raw.split(","):
            if ":" not in item:
                continue
            key, value = item.split(":", 1)
            if key.strip() and value.strip().lower() in {"true", "false"}:
                facts[key.strip()] = value.strip().lower() == "true"
        active_condition_ids_raw = (
            query.get("active_condition_ids", [""])[0]
            or query.get("activeConditionIds", [""])[0]
            or query.get("conditions", [""])[0]
        )
        active_condition_ids = {
            item.strip()
            for item in active_condition_ids_raw.split(",")
            if item.strip()
        }
        phase_values = [item.strip() for item in query.get("phases", [""])[0].split(",") if item.strip()]
        phases: dict[str, str | list[str]] | list[str] | None = phase_values or None
        # Serve a previously encoded response when the generation and every world-state
        # input match. This is checked BEFORE loading the entity, the graph or the bridge,
        # so a repeat costs one dict lookup instead of ~438 ms of rebuild+serialize+gzip.
        #
        # NOTE: a SnapshotChangedError raised here must be translated to the contract's 409
        # HERE. This block sits outside the handler's own try/except, so letting the error
        # propagate dropped the connection with no HTTP status at all - the same defect class
        # as the NUL-byte case. Both a cached AND an uncached stale pin must answer 409.
        try:
            context_probe = self._runtime_read_context()
        except (OSError, ValueError, sqlite3.Error):
            context_probe = None
        if context_probe is not None and context_probe.snapshot_id is not None:
            try:
                # Validate the caller's pinned generation BEFORE consulting the cache. The
                # cache lookup was originally placed above this validation, which let a
                # request pinning a SUPERSEDED snapshot receive a 200 from the cache instead
                # of the contract's 409 - measured: uncached entity + stale pin returned 409
                # (correct, via the normal path) while a CACHED entity + stale pin returned
                # 200 (wrong). Validation must run first so a cache hit cannot bypass it.
                _validate_requested_snapshot(query, context_probe.snapshot_id)
            except SnapshotChangedError as exc:
                self.send_json_error(exc, status=HTTPStatus.CONFLICT)
                return
            encoded_key = (
                context_probe.snapshot_id,
                entity_id,
                tuple(sorted(known_entity_ids)) if known_entity_ids is not None else None,
                tuple(sorted(facts.items())),
                tuple(sorted(active_condition_ids)),
                tuple(phases) if isinstance(phases, list) else None,
            )
            cached_encoded = _topology_encoded_get(encoded_key)
            if cached_encoded is not None:
                gzip_body, identity_size = cached_encoded
                self._send_encoded_json(gzip_body, identity_size)
                return
        try:
            if not entity_id:
                raise ValueError("player entity topology requires id")
            context = self._runtime_read_context()
            connection, snapshot_id = _read_model_connection_and_snapshot(context)
            _validate_requested_snapshot(query, snapshot_id)
            graph_payload = runtime_json('data/v1/graph-v1.json', context)
            condition_definitions = {
                str(row.get("id")): row
                for row in graph_payload.get("conditions", [])
                if isinstance(row, dict) and row.get("id")
            }
            entity, canonical_entity_id, _pagination = _read_model_entity_cached(
                snapshot_id, connection, entity_id
            )
            if entity is None:
                self.send_json_payload(
                    {
                        "schema": "elden-ring-reachability-map/player-entity-topology@1",
                        "found": False,
                        "entityId": entity_id,
                        "canonicalEntityId": None,
                        "bindings": [],
                        "routeNodeIds": [],
                    }
                )
                return
            bindings = []
            route_node_ids = {
                node.get("id")
                for node in entity.get("topology", {}).get("graphNodes", [])
                if node.get("routeable") and node.get("id")
            }
            condition_states: set[str] = set()
            unsatisfied_required_entity_ids: set[str] = set()
            for acquisition in entity.get("acquisitions", []):
                binding = acquisition.get("topologyBinding") or {
                    "status": "not_bound",
                    "routeNodeIds": [],
                    "semanticNodeIds": [],
                    "endpointInstanceCount": len(acquisition.get("endpointInstances", [])),
                    "reason": "该获取关系尚未生成拓扑绑定状态",
                }
                condition = acquisition.get("acquisitionCondition")
                condition_evaluation = evaluate_acquisition_condition(
                    condition,
                    known_entity_ids,
                    facts=facts,
                    phases=phases,
                    active_condition_ids=active_condition_ids,
                )
                condition_state = str(condition_evaluation.get("state", "unknown"))
                condition_states.add(condition_state)
                route_conditions_by_node = {
                    str(node_id): [str(value) for value in values]
                    for node_id, values in (
                        binding.get("routeConditionIdsByNode") or {}
                    ).items()
                    if isinstance(values, list)
                }
                navigation_condition_evaluations = {}
                navigation_states: set[str] = set()
                for node_id in binding.get("routeNodeIds", []):
                    condition_ids = route_conditions_by_node.get(str(node_id), [])
                    navigation_condition = (
                        {"mode": "none"}
                        if not condition_ids
                        else {
                            "mode": "all_of",
                            # Keep references as ids so legacy id-only
                            # conditions remain explicitly activatable base
                            # facts; derived definitions are resolved from the
                            # captured graph definition below and cannot be
                            # satisfied by merely repeating their id.
                            "conditions": condition_ids,
                        }
                    )
                    navigation_definitions = dict(condition_definitions)
                    for condition_id in condition_ids:
                        navigation_definitions.setdefault(
                            condition_id,
                            {"id": condition_id, "mode": "unknown"},
                        )
                    navigation_evaluation = evaluate_acquisition_condition(
                        navigation_condition,
                        known_entity_ids,
                        facts=facts,
                        phases=phases,
                        definitions=navigation_definitions,
                        active_condition_ids=active_condition_ids,
                    )
                    navigation_condition_evaluations[str(node_id)] = navigation_evaluation
                    navigation_states.add(str(navigation_evaluation.get("state", "unknown")))
                if navigation_states and navigation_states <= {"satisfied"}:
                    navigation_condition_state = "satisfied"
                elif "mutually_exclusive" in navigation_states:
                    navigation_condition_state = "mutually_exclusive"
                elif "unknown" in navigation_states:
                    navigation_condition_state = "unknown"
                elif "unsatisfied" in navigation_states:
                    navigation_condition_state = "unsatisfied"
                else:
                    navigation_condition_state = "satisfied"
                condition_states.update(navigation_states)
                usable_route_nodes = [
                    str(node_id)
                    for node_id in binding.get("routeNodeIds", [])
                    if str(
                        navigation_condition_evaluations.get(str(node_id), {}).get(
                            "state", "unknown"
                        )
                    ) != "unsatisfied"
                ]
                if condition_state == "unsatisfied":
                    unsatisfied_required_entity_ids.update(
                        condition_evaluation.get("requiredEntityIds", [])
                    )
                else:
                    # An unsatisfied purchase relation is not a usable route
                    # objective: the player must first satisfy its prerequisites.
                    route_node_ids.update(usable_route_nodes)
                bindings.append(
                    {
                        "relationId": acquisition.get("id"),
                        "method": acquisition.get("method"),
                        "binding": binding,
                        "acquisitionCondition": condition,
                        "conditionEvaluation": condition_evaluation,
                        "navigationConditionIdsByNode": route_conditions_by_node,
                        "navigationConditionEvaluations": navigation_condition_evaluations,
                        "navigationConditionState": navigation_condition_state,
                        "navigationState": "available" if usable_route_nodes else "unavailable",
                        "usableNow": bool(usable_route_nodes)
                        and condition_state == "satisfied"
                        and navigation_condition_state == "satisfied",
                        "endpointInstances": acquisition.get("endpointInstances", []),
                    }
                )
            # Aggregate only answers the item-level question. Every relation
            # remains independently inspectable above: one failed or unknown
            # method must not negate another method that is usable now.
            if condition_states and condition_states <= {"satisfied"}:
                aggregate_condition_state = "satisfied"
            elif "mutually_exclusive" in condition_states:
                aggregate_condition_state = "mutually_exclusive"
            elif "unknown" in condition_states:
                aggregate_condition_state = "unknown"
            elif "unsatisfied" in condition_states:
                aggregate_condition_state = "unsatisfied"
            else:
                aggregate_condition_state = "satisfied"
            prerequisite_routes: dict[str, dict[str, object]] = {}
            if aggregate_condition_state == "unsatisfied":
                for required_entity_id in sorted(unsatisfied_required_entity_ids):
                    (required_entity, _required_canonical_id,
                     _required_pagination) = _read_model_entity_cached(
                        snapshot_id, connection, required_entity_id
                    )
                    if required_entity is None:
                        continue
                    required_nodes = {
                        node.get("id")
                        for node in required_entity.get("topology", {}).get("graphNodes", [])
                        if node.get("routeable") and node.get("id")
                    }
                    for required_acquisition in required_entity.get("acquisitions", []):
                        required_nodes.update(
                            (required_acquisition.get("topologyBinding") or {}).get("routeNodeIds", [])
                        )
                    prerequisite_routes[required_entity_id] = {
                        "name": required_entity.get("name"),
                        "kind": required_entity.get("kind"),
                        "category": required_entity.get("category"),
                        "routeNodeIds": sorted(required_nodes),
                        "routeReady": bool(required_nodes),
                    }
            bridge_projection = {
                "status": "unavailable",
                "records": [],
                "statusCounts": {},
                "routeable": False,
            }
            try:
                bridge_records_source = runtime_json('data/v1/entities/acquisition-topology-bridge.json', self._runtime_read_context())
                relation_ids = {
                    row.get("relationId")
                    for row in bindings
                    if row.get("relationId")
                }
                # Use the GENERATION-scoped bridge index instead of scanning every record.
                # Measured on the served model: scanning all 81847 records per request costs 24.66 ms,
                # versus 0.31 ms for an indexed lookup - the contract requires reads to touch only the
                # needed rows ("只读必要页,无全量物化"). The index stores each record's FILE POSITION, so
                # selecting positions and sorting them reproduces exactly the order the previous scan
                # produced; emitting in relation-id set order would reorder the response bytes.
                _positions = bridge_records_by_relation_positions(snapshot_id, bridge_records_source)
                if _positions:
                    bridge_records = [
                        bridge_records_source["records"][position]
                        for position in sorted(
                            position
                            for relation_id in relation_ids
                            for position in _positions.get(relation_id, ())
                        )
                    ]
                else:
                    bridge_records = [
                        row for row in bridge_records_source.get("records", [])
                        if row.get("relationId") in relation_ids
                    ]
                status_counts = {}
                for row in bridge_records:
                    status = row.get("abstractAnchor", {}).get("status", "unbound")
                    status_counts[status] = status_counts.get(status, 0) + 1
                bridge_projection = {
                    "status": "acquisition_endpoint_bridge_evidence_only",
                    "records": [
                        {
                            "id": row.get("id"),
                            "relationId": row.get("relationId"),
                            "method": row.get("method"),
                            "endpointKind": row.get("endpointKind"),
                            "abstractAnchor": row.get("abstractAnchor"),
                            "semanticGraphAnchor": row.get("semanticGraphAnchor"),
                            "localPartSemanticAnchor": row.get("localPartSemanticAnchor"),
                            "localEndpointIdentity": row.get("localEndpointIdentity"),
                            "nativeIdentity": row.get("nativeIdentity"),
                            "formalRouteAnchor": row.get("formalRouteAnchor"),
                            "routeable": False,
                        }
                        for row in bridge_records
                    ],
                    "statusCounts": status_counts,
                    "routeable": False,
                }
            except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                # The player entity projection remains usable if this optional
                # bridge package is missing or malformed.
                pass
            candidate_map_ids = set()
            for acquisition in entity.get("acquisitions", []):
                binding = acquisition.get("topologyBinding") or {}
                candidate_map_ids.update(binding.get("mapIds", []))
                candidate_map_ids.update(binding.get("mapCandidateIds", []))
                for endpoint in acquisition.get("endpointInstances", []):
                    endpoint_binding = endpoint.get("topologyBinding") or {}
                    candidate_map_ids.update(endpoint_binding.get("mapIds", []))
                    candidate_map_ids.update(endpoint_binding.get("mapCandidateIds", []))
            # Keep map identifiers for the published graph. Raw candidates stay offline.
            # 保留查询已发布路网所需的地图编号，原始候选只供离线查证。
            candidate_topology = {
                "status": "unavailable",
                "mapIds": sorted(
                    map_id
                    for map_id in candidate_map_ids
                    if re.fullmatch(r"m\d+_\d+_\d+_\d+", str(map_id), flags=re.IGNORECASE)
                ),
                "maps": [],
                "layers": [],
                "layerRelations": [],
                "edges": [],
                "transportRelations": [],
                "abstractConnectedEdgeCount": 0,
                "abstractUnresolvedEdgeCount": 0,
                "routeable": False,
            }
            abstract_route_evidence = {
                "status": "unavailable",
                "requestedMapIds": candidate_topology["mapIds"],
                "mapIds": [],
                "missingMapIds": candidate_topology["mapIds"],
                "maps": [],
                "layers": [],
                "layerMembership": [],
                "edges": [],
                "adjacentMapIds": [],
                "edgeCounts": {"incident": 0, "outgoing": 0, "incoming": 0},
                "truncated": False,
                "abstractRouteable": False,
                "playerRouteable": False,
                "routeable": False,
            }
            try:
                route_data = runtime_json('data/v1/entities/abstract-topology-route-graph.json', self._runtime_read_context())
                requested_map_ids = set(candidate_topology["mapIds"])
                route_map_ids = {
                    row.get("mapId")
                    for row in route_data.get("nodes", [])
                    if row.get("nodeType") == "abstract_map"
                    and row.get("mapId") in requested_map_ids
                }
                route_maps = [
                    row for row in route_data.get("nodes", [])
                    if row.get("nodeType") == "abstract_map"
                    and row.get("mapId") in route_map_ids
                ]
                route_layers = [
                    row for row in route_data.get("nodes", [])
                    if row.get("nodeType") == "abstract_layer"
                    and row.get("mapId") in route_map_ids
                ]
                route_memberships = [
                    row for row in route_data.get("layerMembership", [])
                    if row.get("mapId") in route_map_ids
                ]
                incident_edges = [
                    row for row in route_data.get("edges", [])
                    if row.get("fromMapId") in route_map_ids
                    or row.get("toMapId") in route_map_ids
                ]
                outgoing_edges = [
                    row for row in incident_edges
                    if row.get("fromMapId") in route_map_ids
                ]
                incoming_edges = [
                    row for row in incident_edges
                    if row.get("toMapId") in route_map_ids
                ]
                adjacent_map_ids = {
                    map_id
                    for row in incident_edges
                    for map_id in (row.get("fromMapId"), row.get("toMapId"))
                    if map_id and map_id not in route_map_ids
                }
                abstract_route_evidence.update(
                    {
                        "status": "abstract_topology_route_evidence" if route_map_ids else "no_abstract_map_match",
                        "mapIds": sorted(route_map_ids),
                        "missingMapIds": sorted(requested_map_ids - route_map_ids),
                        "maps": route_maps,
                        "layers": route_layers,
                        "layerMembership": route_memberships,
                        "edges": incident_edges[:ABSTRACT_TOPOLOGY_ENTITY_EDGE_LIMIT],
                        "adjacentMapIds": sorted(adjacent_map_ids),
                        "edgeCounts": {
                            "incident": len(incident_edges),
                            "outgoing": len(outgoing_edges),
                            "incoming": len(incoming_edges),
                        },
                        "truncated": len(incident_edges) > ABSTRACT_TOPOLOGY_ENTITY_EDGE_LIMIT,
                        "abstractRouteable": bool(route_map_ids),
                        "note": "这是与实体端点关联的地图级抽象拓扑证据，不是连续步行路线；正式玩家路线资格仍由 routeNodeIds 独立决定。",
                    }
                )
            except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                # The player entity projection remains usable if the independent
                # abstract route evidence package is missing or malformed.
                pass
            _topology_response = {
                    "schema": "elden-ring-reachability-map/player-entity-topology@1",
                    "found": True,
                    "entityId": entity_id,
                    "canonicalEntityId": entity.get("id"),
                    "entity": {
                        "id": entity.get("id"),
                        "name": entity.get("name"),
                        "topology": entity.get("topology", {}),
                    },
                    "bindings": bindings,
                    "acquisitionBridge": bridge_projection,
                    "abstractTopology": candidate_topology,
                    "abstractRouteEvidence": abstract_route_evidence,
                    "routeNodeIds": sorted(route_node_ids),
                    # This is intentionally independent of the aggregate
                    # condition label: an unsatisfied purchase must not hide
                    # a separately usable pickup route. The per-binding state
                    # says which relation is actionable now.
                    "routeReady": bool(route_node_ids),
                    "conditionState": aggregate_condition_state,
                    "conditionSatisfied": aggregate_condition_state == "satisfied",
                    "knownEntityIds": sorted(known_entity_ids) if known_entity_ids is not None else None,
                    "knownFacts": facts or None,
                    "activeConditionIds": sorted(active_condition_ids),
                    "activePhases": phases,
                    "requiredPrerequisiteEntityIds": sorted(unsatisfied_required_entity_ids),
                    "prerequisiteRoutes": prerequisite_routes,
                    "note": "仅 routeNodeIds 中的正式导航节点可进入路线规划；购买关系在条件未满足时不会成为可导航目标，条件未知时明确保留 unknown。",
            }
            # Encode ONCE and reuse those exact bytes for both the response and the cache.
            #
            # The previous shape called `send_json_payload(_topology_response)` and THEN encoded
            # the payload again for the cache, so every cold miss serialized and gzipped the
            # 11.83 MiB body TWICE. Measured: json.dumps 245.4 ms + gzip 100.8 ms = 346.2 ms, so
            # the duplicate cost ~346 ms of the request.
            #
            # Doing it here also removes a visibility race: storing AFTER the response was written
            # meant a fast client could observe the body and then find the cache still empty.
            #
            # `snapshotId`/`snapshotVersion` are added by `send_json_payload` at SEND time, so a
            # payload sent through that helper needs them added explicitly here to match. Caching
            # without them made every cache hit return `snapshotId: null`, which the
            # generation-pinning contract depends on - found by diffing a first response against a
            # repeat and seeing exactly those two keys differ.
            _cacheable = {
                "snapshotId": snapshot_id,
                "snapshotVersion": snapshot_id,
                **_topology_response,
            }
            try:
                _encoded = json.dumps(_cacheable, ensure_ascii=False).encode("utf-8")
                _gzipped = None
                if len(_encoded) >= self.JSON_GZIP_MIN_BYTES:
                    _candidate = gzip.compress(_encoded, self.JSON_GZIP_LEVEL)
                    if len(_candidate) < len(_encoded):
                        _gzipped = _candidate
                if _gzipped is not None:
                    # Publish to the cache BEFORE writing the response, so a client that has the
                    # body can never observe a still-empty cache for it.
                    _topology_encoded_put(encoded_key, _gzipped, len(_encoded))
                    self._send_encoded_json(_gzipped, len(_encoded))
                else:
                    self._send_encoded_json_bytes(_encoded, gzipped=False)
            except (TypeError, ValueError, OSError):
                # Encoding failed for an unexpected payload shape; fall back to the normal path so
                # the client still gets a correct response.
                self.send_json_payload(_topology_response)
        except SnapshotChangedError as exc:
            self.send_json_error(exc, status=HTTPStatus.CONFLICT)
        except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            self.send_json_error(exc)

    def _send_encoded_json(self, gzip_body: bytes, identity_size: int) -> None:
        """Send a cached, gzipped JSON response body.

        `identity_size` is the length of the UNCOMPRESSED body, needed only for the
        non-gzip path. Compression is not re-decided here: the body was stored because it
        compressed, and the same size/saving gates applied when it was produced.
        """
        if self._accepts_gzip():
            body = gzip_body
            gzipped = True
        else:
            body = gzip.decompress(gzip_body)
            gzipped = False
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if gzipped:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_encoded_json_bytes(self, body: bytes, *, gzipped: bool) -> None:
        """Send already-encoded JSON bytes, optionally already gzipped.

        Used so a response can be encoded ONCE and the same bytes stored in the cache, instead of
        encoding for the response and again for the cache.
        """
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if gzipped:
            self.send_header("Content-Encoding", "gzip")
            # Only advertise the encoding choice for a body that actually varies with it; a
            # below-threshold identity response must not claim Vary (test-backend-01-json-gzip
            # asserts exactly that).
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _routing_client_disconnected(self) -> bool:
        """Best-effort detection of a client that closed the connection.

        Development document §7.4: "客户端取消传输不等于后端已经停止计算。后端
        定期检查请求期限和取消状态；若当前传输适配无法可靠发现断开，至少保证工作量
        和时间有界。"

        LIMITATION, stated explicitly rather than implied: this handler runs on
        ``SimpleHTTPRequestHandler`` (HTTP/1.0, one request per connection).  A
        non-destructive ``recv(MSG_PEEK)`` returning ``b""`` is a real EOF and is
        reported as "disconnected"; anything else - including a keep-alive or
        pipelining client that has queued more bytes - is reported as "still
        connected", because this transport adapter cannot distinguish a pipelined
        request from in-flight body bytes without consuming them.  Detection is
        therefore best effort and is NEVER the bound that protects the process:
        the planning deadline (``planTimeoutMs``), the concurrency ceiling and
        the planner's own work budget are.  A missed disconnect costs one bounded
        computation, never an unbounded one.
        """
        connection = getattr(self, "connection", None)
        if connection is None:
            return False
        try:
            # Never block: poll for readable state only, then peek a single byte
            # so the request body is left untouched for the reader that follows.
            ready, _, _ = select.select([connection], [], [], 0)
            if not ready:
                return False
            peeked = connection.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError):
            return False
        return peeked == b""

    def _read_routing_body(self) -> bytes:
        """Read one request body, bounded by ``maxRequestBytes`` (2号契约 §7).

        The ceiling is checked from ``Content-Length`` BEFORE reading a single
        byte, so an oversized body cannot make this process allocate it first.
        """
        maximum = int(ROUTING_LIMITS["maxRequestBytes"])
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise RoutingRequestRejected(
                400, ERROR_INVALID_FIELD, "Content-Length",
                "the planning endpoint requires an explicit Content-Length",
            )
        try:
            length = int(str(raw_length).strip(), 10)
        except ValueError:
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "Content-Length",
                "Content-Length must be a base-10 integer",
            ) from None
        if length < 0:
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "Content-Length",
                "Content-Length must not be negative",
            )
        if length > maximum:
            # routing.contract.parse_request maps the same condition to 413
            # oversized_request; the transport refuses it identically.
            raise RoutingRequestRejected(
                413, ERROR_OVERSIZED_REQUEST, None,
                f"request body of {length} bytes exceeds the configured limit "
                f"of {maximum} bytes",
            )
        body = self.rfile.read(length)
        if len(body) != length:
            raise RoutingRequestRejected(
                400, ERROR_MALFORMED_JSON, None,
                f"request body was truncated: expected {length} bytes, received {len(body)}",
            )
        return body

    def _active_routing_context(self, *, expected=None):
        """Take one immutable run-version context, or explain why none exists.

        ``expected`` is the request's expected triple.  When it is supplied the
        check goes through ``RuntimeManager.acquire`` so the comparison is made
        under the same lock the activator uses (development document §10.3);
        a mismatch is a 409 ``version_conflict``.

        Readiness is checked FIRST, because §7.4 distinguishes two situations
        that both mean "you cannot plan right now" but need different answers:

        * **no complete usable version exists** -> 503 ``no_ready_version``
          ("服务尚无完整可用版本或暂不可用").  The client holds nothing stale;
          the service simply cannot serve.  Its documented handling is "显示服务
          状态，不转用浏览器旧引擎".
        * **a usable version exists but the request expected another one** ->
          409 ``version_conflict`` ("期望版本过期").

        Letting ``acquire()`` answer both would collapse the second case onto the
        first whenever the service has no active version: the request is not
        stale, so reporting 409 would tell the page to refresh metadata and
        re-confirm a target when the truth is that there is no version to
        re-confirm against.
        """
        if routing_runtime is None:
            raise RoutingRequestRejected(
                503, ERROR_NO_READY_VERSION, None,
                "routing.runtime is not available in this build",
            )
        if routing_service is None:
            raise RoutingRequestRejected(
                503, ERROR_NO_READY_VERSION, None,
                "routing.service is not available in this build",
            )
        manager = routing_runtime_manager()
        if manager is None:
            raise RoutingRequestRejected(
                503, ERROR_NO_READY_VERSION, None,
                ROUTING_RUNTIME_MANAGER_ERROR or "no runtime manager is available",
            )
        if not _routing_service_is_ready():
            state = routing_runtime_state()
            raise RoutingRequestRejected(
                503, ERROR_NO_READY_VERSION, None,
                state.get("error") or "no complete prepared version is active",
            )
        if expected is None:
            context, error = _runtime_call(getattr(manager, "current", None))
            if context is None:
                raise RoutingRequestRejected(
                    503, ERROR_NO_READY_VERSION, None,
                    error or "no prepared version is active",
                )
            return context
        acquire = getattr(manager, "acquire", None)
        if not callable(acquire):
            raise RoutingRequestRejected(
                503, ERROR_NO_READY_VERSION, None,
                "RuntimeManager exposes no acquire() for version pinning",
            )
        try:
            return acquire(
                expected.get("snapshotId"),
                expected.get("rulesVersion"),
                expected.get("activationSequence"),
            )
        except Exception as exc:  # noqa: BLE001 - classified just below
            mapped = _classify_routing_exception(exc)
            if mapped is None:
                raise
            # A version conflict is only a conflict if some version was ACTIVE
            # when the request arrived.  A concurrent deactivation between the
            # readiness check above and this acquire is therefore re-read as
            # "no usable version", not blamed on the client's expectation.
            if mapped.status_code == 409 and not _routing_service_is_ready():
                raise RoutingRequestRejected(
                    503, ERROR_NO_READY_VERSION, mapped.field,
                    "the active run version disappeared while this request was "
                    "starting; no complete version is usable",
                ) from exc
            raise mapped from exc

    def _release_routing_context(self, manager, context) -> None:
        """Release a held context; a release failure must not break the response."""
        release = getattr(manager, "release", None)
        if not callable(release):
            return
        try:
            release(context)
        except Exception as exc:  # noqa: BLE001 - bookkeeping, never a response
            print(f"routing context release failed: {type(exc).__name__}: {exc}",
                  file=sys.stderr, flush=True)

    def send_routing_error(self, exc) -> None:
        """Map one rejection onto the §7.4 table and send it (never raises).

        ``RouteRequestError.status_code/error_code/field`` are carried through
        verbatim; ``field`` is what lets the page point at the offending input
        instead of guessing (development document §7.4; T23 ⑤).
        """
        status, code, field, message = _describe_routing_rejection(exc)
        if status == 409:
            ROUTING_METRICS["versionConflicts"] += 1
        elif status == 429:
            ROUTING_METRICS["queueFull"] += 1
        elif status == 503:
            ROUTING_METRICS["noReadyVersion"] += 1
        body = {
            "error": message,
            "errorCode": code,
            "field": field,
            "status": status,
        }
        self.send_json_error_body(status, body)

    def send_json_error_body(self, status: int, body: dict) -> None:
        encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    # ------------------------------------------------------------------
    # POST /api/routes/plan - the ONE formal planning entry point.
    # ------------------------------------------------------------------

    def do_POST(self):  # noqa: N802 - stdlib handler API
        parsed = urlparse(self.path)
        if parsed.path != ROUTING_PLAN_PATH:
            # No other write endpoint exists, by design: the running service
            # offers no unprotected data-write interface (development document
            # §7.1).  Data maintenance happens through the local explicit tool.
            self.send_json_error(
                ValueError(f"no POST endpoint at {parsed.path!r}"),
                status=HTTPStatus.NOT_FOUND,
            )
            return
        try:
            self.send_routing_plan()
        except RoutingRequestRejected as exc:
            self.send_routing_error(exc)
        except Exception as exc:  # noqa: BLE001 - last-resort classification
            mapped = _classify_routing_exception(exc)
            if mapped is not None:
                self.send_routing_error(mapped)
                return
            print(f"unhandled planning failure: {type(exc).__name__}: {exc}",
                  file=sys.stderr, flush=True)
            self.send_routing_error(RoutingRequestRejected(
                500, "internal_error", None, f"{type(exc).__name__}: {exc}"))

    def send_routing_plan(self) -> None:
        """Validate, admit, plan, serialise.  No algorithm lives here."""
        started = time.monotonic()
        budget_seconds = float(ROUTING_LIMITS["planTimeoutMs"]) / 1000.0
        body = self._read_routing_body()

        # -- contract validation (routing.contract owns every rule) --------
        parsed_request = _parse_routing_request(body)
        expected = {
            "snapshotId": parsed_request.get("expectedSnapshotId"),
            "rulesVersion": parsed_request.get("expectedRulesVersion"),
            "activationSequence": parsed_request.get("expectedActivationSequence"),
        }

        # -- version pinning: every component is checked, not just the data --
        context = self._active_routing_context(expected=expected)
        manager = routing_runtime_manager()
        reservation = RoutingPlanReservation(routing_plan_gate(), manager, context)
        outcome: dict[str, object] = {}
        try:
            remaining = budget_seconds - (time.monotonic() - started)
            decision = reservation.gate.acquire(remaining)
            if decision == RoutingPlanGate.QUEUE_FULL:
                # §7.4 "计算队列已满" -> 429 queue_full.  No work was started, so
                # this must NOT be reported as budget_exceeded (which would claim
                # a calculation ran and hit its limit).
                raise RoutingRequestRejected(
                    429, ERROR_QUEUE_FULL, None,
                    f"the planning queue is full ({reservation.gate.waiting} waiting, "
                    f"{reservation.gate.queue_limit} allowed); retry within the "
                    "advertised bound",
                )
            if decision == RoutingPlanGate.DEADLINE:
                # §7.4 "达到计算时限或工作量上限" -> HTTP 200 status=budget_exceeded.
                # The request was admitted but the deadline passed before a slot
                # was free; that is an unfinished calculation, not a full queue
                # and certainly not "unreachable".
                ROUTING_METRICS["planBudgetExceeded"] += 1
                response = _budget_exceeded_envelope(
                    parsed_request, context, started,
                    int((time.monotonic() - started) * 1000),
                )
                _self_check_response(response, log=self.log_message)
                self._send_planning_response(
                    response, client_gone=self._routing_client_disconnected())
                return
            reservation.admit()
            queued_ms = int((time.monotonic() - started) * 1000)
            outcome = self._run_planning_worker(
                parsed_request, context, started, budget_seconds, queued_ms,
                reservation,
            )
        finally:
            if not outcome.get("transferred"):
                # No worker owns the reservation, so this request still does.
                # ``release`` is idempotent, so this cannot double-free even if a
                # future edit adds a second release on some other path.
                reservation.release(log=self.log_message)
        error = outcome.get("error")
        if error is not None:
            # Raised only AFTER ownership is settled, so cleanup runs exactly once.
            mapped = _classify_routing_exception(error)
            if mapped is not None:
                raise mapped from error
            raise error

    def _run_planning_worker(self, parsed_request, context, started,
                             budget_seconds, queued_ms, reservation) -> dict[str, object]:
        """Run ``routing.service.plan`` under a bounded wait.

        Returns an outcome dict.  ``transferred`` is True once the worker thread
        owns the reservation (its own ``finally`` releases it); errors are
        RETURNED, never raised from here, so the caller's cleanup runs exactly
        once regardless of how the plan ended.

        The planning slot is released by the WORKER, not by the request thread:
        if the deadline expires first, the request answers immediately while the
        computation is still finishing, and the slot must stay occupied until
        that computation really ends - otherwise the concurrency ceiling stops
        being a ceiling.  For the same reason the pinned runtime context is
        released only after the computation finishes: releasing a run version
        while a planner is still reading it would let the runtime reclaim a
        version that is still in use (development document §10.3).

        Note on cancellation: this transport adapter cannot interrupt a running
        planner (see ``_routing_client_disconnected``).  Bounded work is
        guaranteed instead by three independent limits - the planning deadline
        enforced here, ``maxCandidateEdges`` inside the planner, and the
        concurrency ceiling - so a computation whose client vanished is still
        finite, and the honest degradation is a truthful 200 ``budget_exceeded``
        rather than a fabricated route.
        """
        result: dict[str, object] = {}
        finished = threading.Event()

        def _work():
            try:
                result["response"] = routing_service.plan(parsed_request, context)
            except BaseException as exc:  # noqa: BLE001 - returned to the caller
                result["error"] = exc
            finally:
                result["elapsedMs"] = int((time.monotonic() - started) * 1000)
                finished.set()
                reservation.release(log=self.log_message)

        ROUTING_METRICS["plansStarted"] += 1
        worker = threading.Thread(target=_work, name="formal-route-plan", daemon=True)
        try:
            worker.start()
        except RuntimeError as exc:
            ROUTING_METRICS["plansStarted"] -= 1
            print(f"could not start the planning worker: {exc}",
                  file=sys.stderr, flush=True)
            return {"transferred": False,
                    "error": RoutingRequestRejected(
                        500, "internal_error", None,
                        f"could not start the planning worker: {exc}")}

        remaining = budget_seconds - (time.monotonic() - started)
        if not finished.wait(max(0.0, remaining)):
            # The deadline passed.  The planner owns the authoritative
            # ``budget_exceeded`` verdict, but a computation that outlives the
            # request deadline must NOT be reported as a route or as
            # "unreachable": §7.4 requires "明确未完成计算，不得缓存为不可达".
            ROUTING_METRICS["planBudgetExceeded"] += 1
            print(
                f"planning exceeded the {ROUTING_LIMITS['planTimeoutMs']} ms deadline; "
                f"queuedMs={queued_ms} answering status=budget_exceeded "
                "(computation continues bounded in the background)",
                file=sys.stderr, flush=True,
            )
            response = _budget_exceeded_envelope(
                parsed_request, context, started, queued_ms,
            )
            _self_check_response(response, log=self.log_message)
            self._send_planning_response(
                response, client_gone=self._routing_client_disconnected())
            return {"transferred": True}

        error = result.get("error")
        if error is not None:
            return {"transferred": True, "error": error}
        response = result.get("response")
        if not isinstance(response, dict):
            return {"transferred": True,
                    "error": RoutingRequestRejected(
                        500, "internal_error", None,
                        "routing.service.plan returned a non-object response")}
        ROUTING_METRICS["plansCompleted"] += 1
        _self_check_response(response, log=self.log_message)
        self._send_planning_response(
            response, client_gone=self._routing_client_disconnected())
        return {"transferred": True}

    def _send_planning_response(self, response: dict, *, client_gone: bool) -> None:
        if client_gone:
            # The client withdrew; the computation was still bounded and the
            # result is simply discarded.  This is not a server fault.
            ROUTING_METRICS["clientDisconnects"] += 1
            self.log_message("planning client disconnected; response discarded")
            self.close_connection = True
            return
        self.send_json_payload(response)

    # ------------------------------------------------------------------
    # GET /api/runtime/state
    # ------------------------------------------------------------------

    def send_routing_runtime_state(self) -> None:
        state = dict(routing_runtime_state())
        state["capabilities"]["listenLoopbackOnly"] = _is_loopback_host(self.server.server_address[0])
        state["schema"] = ROUTING_READY_STATE_SCHEMA
        state["configurationSource"] = ROUTING_LIMITS_SOURCE
        if ROUTING_LIMITS_ERROR:
            state["configurationNotice"] = ROUTING_LIMITS_ERROR
        # Real observed counts, so an operator reads behaviour instead of
        # inferring it (development document §14.2).  No sensitive environment
        # or credential data is included.
        state["metrics"] = {key: int(value) for key, value in sorted(ROUTING_METRICS.items())}
        self.send_json_payload(state)

    # ------------------------------------------------------------------
    # GET /api/routes/options
    # ------------------------------------------------------------------

    def send_routing_options(self, query: dict[str, list[str]]) -> None:
        triple = _routing_version_triple()
        _require_snapshot_match(query, triple)
        if not _triple_is_complete(triple):
            state = routing_runtime_state()
            raise RoutingRequestRejected(
                503, ERROR_NO_READY_VERSION, None,
                state.get("error") or "no complete prepared version is active",
            )
        context = self._active_routing_context()
        manager = routing_runtime_manager()
        try:
            payload = _build_routing_options(self, context, triple)
        finally:
            self._release_routing_context(manager, context)
        self.send_json_payload(payload)

    # ------------------------------------------------------------------
    # GET /api/routes/nodes
    # ------------------------------------------------------------------

    def send_routing_nodes(self, query: dict[str, list[str]]) -> None:
        triple = _routing_version_triple()
        context = self._active_routing_context()
        manager = routing_runtime_manager()
        try:
            index = _formal_node_index(context)
        finally:
            self._release_routing_context(manager, context)

        search = _query_value(query, "query").strip()
        kind = _identifier_field(_query_value(query, "kind").strip(), "kind")
        limit = _positive_int_query(
            query, "limit",
            default=ROUTING_NODE_SEARCH_LIMIT_DEFAULT,
            maximum=ROUTING_NODE_SEARCH_LIMIT_MAX,
        )
        cursor = _query_value(query, "cursor").strip()
        offset = 0
        if cursor:
            decoded = decode_routing_cursor(cursor, triple)
            # A cursor that was minted for a different filter would silently
            # page a different result set; refuse the combination instead.
            if decoded.get("query") != search or decoded.get("kind") != kind:
                raise RoutingRequestRejected(
                    400, ERROR_INVALID_VALUE, "cursor",
                    "cursor does not belong to this query/kind filter",
                )
            offset = decoded["offset"]

        normalized = normalize_search_text(search)
        matches = index
        if normalized:
            matches = [
                row for row in matches
                if any(normalized in candidate for candidate in row["search"] if candidate)
            ]
        if kind:
            matches = [row for row in matches if str(row.get("kind") or "") == kind]
        page = matches[offset:offset + limit]
        next_offset = offset + len(page)
        next_cursor = None
        if next_offset < len(matches):
            next_cursor = encode_routing_cursor(
                snapshot_id=triple["snapshotId"],
                rules_version=triple["rulesVersion"],
                activation_sequence=triple["activationSequence"],
                offset=next_offset, query=search, kind=kind,
            )
        nodes = [
            {
                "nodeId": row["nodeId"],
                "label": row["label"],
                "kind": row["kind"],
                "region": row["region"],
                "layer": row["layer"],
                "mapId": row["mapId"],
                "x": row["x"],
                "y": row["y"],
                "isGrace": row["isGrace"],
                "endpointEligible": row["endpointEligible"],
            }
            for row in page
        ]
        self.send_json_payload({
            "schema": "formal-route-nodes@1",
            "query": search,
            "kind": kind or None,
            "limit": limit,
            "offset": offset,
            "total": len(matches),
            "nodes": nodes,
            "nextCursor": next_cursor,
            "order": "nodeId ascending (deterministic)",
            **triple,
        })

    # ------------------------------------------------------------------
    # GET /api/map/features  (bounded display data; never a full-graph dump)
    # ------------------------------------------------------------------

    def send_routing_map_features(self, query: dict[str, list[str]]) -> None:
        triple = _routing_version_triple()
        maximum = int(ROUTING_LIMITS["mapFeaturesLimit"])
        limit = _positive_int_query(query, "limit", default=maximum, maximum=maximum)
        layer = _query_value(query, "layer", "plane").strip()
        if layer and layer not in ROUTING_MAP_LAYERS:
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "layer",
                f"layer must be one of {sorted(ROUTING_MAP_LAYERS)!r}",
            )
        map_id = _identifier_field(_query_value(query, "mapId").strip(), "mapId")

        bounds = {}
        for name in ("minX", "minY", "maxX", "maxY"):
            bounds[name] = _finite_query(query, name, default=None)
        missing = sorted(name for name, value in bounds.items() if value is None)
        if missing:
            # No viewport means "the whole map", which development document §11.2
            # explicitly forbids: "不能把'全量路线包下载'换成'另一个名字的全量图下载'".
            raise RoutingRequestRejected(
                400, ERROR_INVALID_FIELD, missing[0],
                "an explicit viewport (minX, minY, maxX, maxY) is required; "
                f"missing {', '.join(missing)}",
            )
        if bounds["minX"] >= bounds["maxX"]:
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "maxX", "maxX must be greater than minX")
        if bounds["minY"] >= bounds["maxY"]:
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "maxY", "maxY must be greater than minY")
        span_x = bounds["maxX"] - bounds["minX"]
        span_y = bounds["maxY"] - bounds["minY"]
        if span_x > float(ROUTING_LIMITS["mapMaxSpanX"]):
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "maxX",
                f"the requested X span {span_x} exceeds the configured viewport "
                f"limit {ROUTING_LIMITS['mapMaxSpanX']}",
            )
        if span_y > float(ROUTING_LIMITS["mapMaxSpanY"]):
            raise RoutingRequestRejected(
                400, ERROR_INVALID_VALUE, "maxY",
                f"the requested Y span {span_y} exceeds the configured viewport "
                f"limit {ROUTING_LIMITS['mapMaxSpanY']}",
            )

        context = self._active_routing_context()
        manager = routing_runtime_manager()
        try:
            graph = getattr(context, "graph", None)
            if graph is None:
                raise RoutingRequestRejected(
                    503, ERROR_NO_READY_VERSION, None,
                    "the active runtime context carries no prepared formal graph",
                )
            node_features = []
            for node_id, record in (getattr(graph, "nodes", {}) or {}).items():
                if not isinstance(record, dict):
                    record = dict(record)
                x, y = record.get("x"), record.get("y")
                if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
                    continue
                if isinstance(x, bool) or isinstance(y, bool):
                    continue
                if not (bounds["minX"] <= x <= bounds["maxX"]
                        and bounds["minY"] <= y <= bounds["maxY"]):
                    continue
                if layer and str(record.get("layer") or "") != layer:
                    continue
                if map_id and str(record.get("mapId") or "") != map_id:
                    continue
                node_features.append({
                    "featureType": "node",
                    "nodeId": node_id,
                    "label": record.get("label") or node_id,
                    "kind": record.get("kind"),
                    "layer": record.get("layer"),
                    "mapId": record.get("mapId"),
                    "x": x,
                    "y": y,
                })
            node_features.sort(key=lambda row: row["nodeId"])
            # Edges are only included when both of their real endpoints fall in
            # the box - a segment is never drawn toward an unknown position
            # (development document §11.2: no straight-line substitution).
            inside = {row["nodeId"] for row in node_features}
            edge_features = []
            for edge in (getattr(graph, "edges", ()) or ()):
                source, target = edge.get("from"), edge.get("to")
                if source not in inside or target not in inside:
                    continue
                edge_features.append({
                    "featureType": "edge",
                    "edgeId": edge.get("id"),
                    "fromNodeId": source,
                    "toNodeId": target,
                    "modeLabel": edge.get("mode"),
                    "direction": edge.get("direction"),
                })
            edge_features.sort(key=lambda row: str(row["edgeId"]))
            # ONE combined budget, so this endpoint can never return more than
            # ``mapFeaturesLimit`` features in a single response.
            features = node_features + edge_features
            truncated = len(features) > limit
            features = features[:limit]
        finally:
            self._release_routing_context(manager, context)

        self.send_json_payload({
            "schema": "formal-map-features@1",            "mapId": map_id or None,
            "plane": layer or None,
            "bounds": {
                "minX": bounds["minX"], "minY": bounds["minY"],
                "maxX": bounds["maxX"], "maxY": bounds["maxY"],
            },
            "limit": limit,
            "features": features,
            "featureCount": len(features),
            "truncated": truncated,
            "basemapId": None,
            "calibrationVersion": None,
            "gaps": [
                {
                    "kind": "bounded_viewport",
                    "detail": "display features are bounded to the requested viewport "
                              "and to the configured per-request limit; this endpoint "
                              "is not a complete-graph export",
                }
            ],
            "routeable": False,
            "researchInterface": False,
            **triple,
        })

    def send_json_error(self, exc, *, status=HTTPStatus.INTERNAL_SERVER_ERROR):
        body = json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_json_payload(self, payload):
        if isinstance(payload, dict):
            schema = str(payload.get("schema", ""))
            if schema.startswith("elden-ring-reachability-map/player-entity-") and "snapshotId" not in payload:
                try:
                    _connection, snapshot_id = _read_model_connection_and_snapshot()
                    payload = {"snapshotId": snapshot_id, "snapshotVersion": snapshot_id, **payload}
                except (OSError, ValueError, sqlite3.Error):
                    # The normal handler will still report the underlying
                    # read-model error when it cannot produce a response.
                    pass
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        # Transparently gzip large dynamic JSON responses, the same way static files are
        # handled. Measured on this workspace, the API's biggest payloads are enormous and
        # highly compressible:
        #   topology       11.83 MiB -> 0.39 MiB  30.0x   (110 ms to compress)
        #   detail          1.02 MiB -> 0.06 MiB  16.5x   ( 12 ms)
        #   abstract-route  0.23 MiB -> 0.02 MiB  11.7x   (  3 ms)
        # Serialization is already 305 ms of a 547 ms topology request, and the client then
        # receives 11.83 MiB; replacing that with 0.39 MiB for ~110 ms is a clear net win on
        # any real link, and harmless on loopback.
        #
        # Gated on size so small responses gain nothing from a header they would only pay
        # for, and on the client actually accepting gzip. Vary is always sent for a body
        # that COULD be compressed, so a shared cache cannot replay the wrong encoding - the
        # same rule already applied to the static path.
        # Decide the encoding BEFORE sending any header: `send_response` resets the
        # header buffer, so a header emitted first would be silently discarded.
        compressible = len(body) >= self.JSON_GZIP_MIN_BYTES
        gzipped = False
        if compressible and self._accepts_gzip():
            compressed = gzip.compress(body, self.JSON_GZIP_LEVEL)
            if len(compressed) < len(body):
                body = compressed
                gzipped = True
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if gzipped:
            self.send_header("Content-Encoding", "gzip")
        if compressible:
            # Sent for ANY body that could have been compressed, not only the compressed
            # ones, so a shared cache cannot replay the identity body to a client that
            # accepts gzip (the same rule the static path uses).
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {fmt % args}")


class AppServer(ThreadingHTTPServer):
    # A few tabs can open several connections each before the first map request is accepted.
    # 地图首页会并发加载文件。多个窗口同时打开时，要为尚未接收的连接留出空间。
    request_queue_size = max(32, ThreadingHTTPServer.request_queue_size)

    # Windows can otherwise let two servers bind the same address.
    # Windows 默认允许多个服务复用同一地址，离线导航必须独占端口。
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def _check_portable_map():
    try:
        active = load_active_artifact_manifest(ROOT)
        if not active:
            raise FileNotFoundError("缺少当前地图版本。")
        # The offline audit checks each route. Startup checks the home page inputs.
        # 离线验收逐条核对路线，启动时只检查首页需要的文件。
        for name in player_files(ROOT, snapshot=active) | {"index.html"}:
            if not name.startswith("data/route-") and not (ROOT / name).is_file():
                raise FileNotFoundError(name)
        if not _routing_service_is_ready():
            raise ValueError("当前地图版本无法载入。")
    except (OSError, ValueError) as exc:
        raise SystemExit(f"无法载入离线地图，请检查下方提示的地图文件。\n{exc}") from exc


def _watch_launcher(server):
    # Wait on the original process handle so a reused process ID cannot keep the map alive.
    # 只等待启动窗口的进程句柄，避免进程号被复用后服务继续运行。
    import _winapi

    try:
        parent = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, os.getppid())
    except OSError as exc:
        raise SystemExit(f"无法连接启动窗口。\n{exc}") from exc
    if _winapi.WaitForSingleObject(parent, 0) == _winapi.WAIT_OBJECT_0:
        _winapi.CloseHandle(parent)
        raise SystemExit(0)

    def watch():
        try:
            _winapi.WaitForSingleObject(parent, _winapi.INFINITE)
        finally:
            _winapi.CloseHandle(parent)
            server.shutdown()

    threading.Thread(target=watch, daemon=True).start()


def main():
    parser = argparse.ArgumentParser(description="Run the Elden Ring Reachability Map WebUI")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--allow-lan", action="store_true", default=False,
                        help="Allow listening on non-loopback addresses (LAN access).")
    parser.add_argument("--portable", action="store_true",
                        help="Check the offline map and open it from the foreground launcher.")
    parser.add_argument("--no-browser", action="store_true",
                        help="Leave the browser closed when starting the offline map.")
    args = parser.parse_args()

    # Defaults come from ``data/maintenance/maintenance-config.json`` when it
    # exists, and from the frozen §14.1 limits otherwise; an explicit command
    # line flag still wins so the existing test harnesses keep working.
    host = args.host if args.host is not None else str(ROUTING_LIMITS["listenHost"])
    port = args.port if args.port is not None else int(ROUTING_LIMITS["listenPort"])
    if not _is_loopback_host(host) and not args.allow_lan:
        # Development document §7.1: "监听地址仍为回环地址，启用其他监听范围不在本
        # 次范围内."  Refusing here is deliberate: the service has no
        # authentication and no write protection for a non-local peer.
        # Local networks require an explicit opt-in.
        # 只有显式指定局域网选项后才对外监听。
        raise SystemExit(
            f"refusing to listen on {host!r}: the routing service must listen on a "
            "loopback address only (development document §7.1); pass --allow-lan to override"
        )

    if routing_service is None or routing_runtime is None:
        print(
            "formal routing is NOT available: "
            + ", ".join(
                name for name, module in (
                    ("routing.service", routing_service),
                    ("routing.runtime", routing_runtime),
                ) if module is None
            )
            + " missing; /api/routes/plan will answer 503 no_ready_version and the "
              "server will NOT fall back to the browser's old planning engine",
            file=sys.stderr, flush=True,
        )
    if ROUTING_LIMITS_ERROR:
        print(f"routing limits: {ROUTING_LIMITS_ERROR}", file=sys.stderr, flush=True)

    try:
        server = AppServer((host, port), AppHandler)
    except OSError as exc:
        raise SystemExit(f"无法监听 {host}:{port}。请检查端口是否已被占用。\n{exc}") from exc
    try:
        address, bound_port = server.server_address
        url = f"http://{address}:{bound_port}/"
        if args.portable:
            print("正在检查离线地图，请稍候。", flush=True)
            _check_portable_map()
            if os.name == "nt":
                _watch_launcher(server)
            print(f"交界地行路图已就绪  {url}\n关闭本窗口或按 Ctrl+C 停止服务。", flush=True)
            if not args.no_browser and not webbrowser.open(url):
                print("无法自动打开浏览器，请复制上方地址访问地图。", flush=True)
        else:
            print(f"Elden Ring Reachability Map running at {url}\nPress Ctrl+C to stop.", flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping...")
    finally:
        server.server_close()
        stop_local_runtime_control()


if __name__ == "__main__":
    main()

"""Formal route service orchestration (契约 §2 / 《契约 2 号》§6).

This module is the only place where the pieces of the formal routing core are
put together: request normalization, target eligibility resolution, world-state
checking, planning, independent acquisition evaluation, status mapping and
response self-check.  It owns no algorithm of its own:

* request/response contract       -> ``routing.contract``
* graph + condition semantics     -> ``routing.graph``, root ``condition_contract``
* path search and fast travel     -> ``routing.planner``          (domain B1)
* bounded blocking explanation    -> ``routing.explanation``      (domain B2)
* runtime context / versioning    -> ``routing.runtime``          (domain C2)

The two public entry points are :func:`plan` and :func:`evaluate_condition`.
Both are importable even while the parallel modules above have not landed yet:
those modules are imported defensively and a *missing* algorithm module raises
an explicit :class:`RuntimeError` at call time instead of silently fabricating
a result.  A present-but-broken module is never masked - only ``ImportError``
is absorbed.

Orchestration order (《契约 2 号》§6, and the reason the order is fixed):

1. normalize the request (contract errors bubble out untouched);
2. verify the request version triple against the context -> 409;
3. resolve the target and check its eligibility -> 404;
4. check origin/definitions;
5. plan;
6. evaluate the acquisition condition *of the relation*, independently of
   whether a route exists ("reaching a place is not the same as being able to
   take the item");
7. map the two independent states to the top-level ``status``;
8. explain, when blocked;
9. self-check the envelope via ``routing.contract.validate_response_envelope``.
"""
from __future__ import annotations

import time
from collections.abc import Mapping, Sequence
from typing import Any

import condition_contract

from routing import contract as contract_module

# ---------------------------------------------------------------------------
# Defensive imports.  Domain B1/B2/C2 land in parallel with this module; a
# module that is absent must not make ``routing.service`` unimportable, and a
# module that exists but raises while importing is a real defect that must
# surface (hence ``except ImportError`` only, never bare ``except Exception``).
# ---------------------------------------------------------------------------

try:
    from routing import planner as planner_module
except ImportError:  # pragma: no cover - only while domain B1 has not landed
    planner_module = None  # type: ignore[assignment]

try:
    from routing import explanation as explanation_module
except ImportError:  # pragma: no cover - only while domain B2 has not landed
    explanation_module = None  # type: ignore[assignment]

try:
    from routing import graph as graph_module
except ImportError:  # pragma: no cover - routing.graph is an existing asset
    graph_module = None  # type: ignore[assignment]


__all__ = ["plan", "evaluate_condition"]


# ---------------------------------------------------------------------------
# Constant fallbacks.
#
# The contract module is the authority; these literals only keep the service
# importable and self-describing if a constant is missing.  They are all
# contract values (契约 §2.1/§2.2, 《契约 2 号》§3), never local inventions.
# ---------------------------------------------------------------------------

_NAV_REACHABLE = "reachable"
_NAV_UNREACHABLE = "unreachable"
_NAV_UNKNOWN = "unknown"
_NAV_NOT_EVALUATED = "not_evaluated"

_ACQ_SATISFIED = "satisfied"
_ACQ_UNSATISFIED = "unsatisfied"
_ACQ_UNKNOWN = "unknown"
_ACQ_CONFLICT = "conflict"
_ACQ_CONSUMED = "consumed"
_ACQ_NOT_APPLICABLE = "not_applicable"

_STATUS_OK = "ok"
_STATUS_BUDGET_EXCEEDED = "budget_exceeded"

_EXPLANATION_NONE = "none"
_EXPLANATION_BUDGET_EXHAUSTED = "budget_exhausted"

_PROFILE_PHYSICAL = "physical_no_fast_travel"
_PROFILE_NORMAL_FAST_TRAVEL = "normal_fast_travel"

_DEFAULT_MAX_CANDIDATE_EDGES = 200_000
_DEFAULT_TIMEOUT_MS = 2_000

#: Mapping of a ``condition_contract`` state onto an ``acquisition.state``.
_STATE_TO_ACQUISITION: dict[str, str] = {
    condition_contract.SATISFIED: _ACQ_SATISFIED,
    condition_contract.UNSATISFIED: _ACQ_UNSATISFIED,
    condition_contract.UNKNOWN: _ACQ_UNKNOWN,
    condition_contract.MUTUALLY_EXCLUSIVE: _ACQ_CONFLICT,
}

#: Acquisition methods that are repeatable and therefore never "consumed".
_REPEATABLE_METHODS = frozenset({
    "purchase", "buy", "shop", "merchant", "trade", "barter",
    "drop", "random_drop", "probability_drop", "gather", "harvest",
    "respawn", "renewable", "craft", "exchange", "reward",
})

#: Values meaning "this relation/instance may only be obtained once".
_ONE_SHOT_FLAGS = frozenset({
    "consumable", "oneTime", "one_time", "once", "singleUse", "single_use",
    "unique", "limited",
})

#: Values meaning "this relation is repeatable / re-obtainable".
_REPEATABLE_FLAGS = frozenset({"repeatable", "respawnable", "respawns", "renewable"})

#: Field names that may carry the one-shot nature of a relation or endpoint.
_FLAG_CONTAINER_KEYS: tuple[str, ...] = (
    "flags", "rules", "acquisition", "oneShot", "one_shot", "instanceRules",
)

#: Value prefixes that express an explicit negation of a flag
#: (``consumable: "not_consumable"`` must not be read as ``consumable``).
_NEGATED_VALUE_PREFIXES = (
    "no", "not", "non", "without", "except", "disallow", "disallowed",
    "unlimited", "infinite",
)

#: Endpoint keys that identify the player fact stating the instance was taken.
_ENDPOINT_FACT_KEYS = (
    "depletedFactId", "depleted_fact_id",
    "takenFactId", "obtainedFactId", "collectedFactId",
    "consumedFactId", "pickupFactId", "claimedFactId", "acquiredFactId",
    "removedFactId", "usedFactId",
)

#: Relation keys that identify the player fact stating the relation was used up.
_RELATION_FACT_KEYS = (
    "depletedFactId", "depleted_fact_id",
    "consumedFactId", "usedFactId", "claimedFactId", "obtainedFactId",
)

#: Keys naming a legal way to re-obtain an item, which cancels "consumed".
_REOBTAIN_KEYS = (
    "alternatives", "alternativeRelationIds", "respawn", "respawns",
    "regrow", "regrows", "renewable", "repeatable",
)

#: Context attribute names that may carry the fast-travel rule condition id.
_TRAVEL_RULE_ATTRS = ("travel_rule_id", "fast_travel_rule_id", "fastTravelRuleId")

#: Context attribute names that may carry the forbidden fast-travel ends.
_FORBIDDEN_SOURCE_ATTRS = ("forbidden_source_ids", "fastTravelForbiddenSourceIds")
_FORBIDDEN_TARGET_ATTRS = ("forbidden_target_ids", "fastTravelForbiddenTargetIds")

#: Context attribute names that may carry condition definitions.
_DEFINITION_ATTRS = ("definitions", "conditions", "condition_definitions")

#: Context attribute names that may carry the acquisition relations.
_ACQUISITION_RELATION_ATTRS = ("acquisition_relations", "acquisitionRelations")

#: Mapping keys that may carry the acquisition relations.
_RELATION_CONTAINER_KEYS = ("acquisitionRelations", "acquisition_relations", "relations")


# ---------------------------------------------------------------------------
# Small structural helpers
#
# ``getattr`` is used instead of dict access because the context object is
# owned by domain C2 (``routing.runtime.RuntimeContext``) and may be a plain
# class, a dataclass or a mapping-shaped stub; ``getattr`` also reads mapping
# keys only if that class explicitly implements ``__getattr__``, so the
# explicit ``isinstance(..., Mapping)`` branch is kept too.
# ---------------------------------------------------------------------------

def _pick(source: Any, *names: str, default: Any = None) -> Any:
    """First present, non-``None`` attribute (or mapping key) among ``names``."""
    if source is None:
        return default
    for name in names:
        if isinstance(source, Mapping):
            if name in source and source[name] is not None:
                return source[name]
            continue
        value = getattr(source, name, None)
        if value is not None:
            return value
    return default


def _as_str_set(values: Any) -> frozenset[str]:
    """Coerce an iterable of ids into a ``frozenset[str]`` (order-free, deduped)."""
    if not values:
        return frozenset()
    if isinstance(values, (str, bytes)):
        return frozenset({values.decode() if isinstance(values, bytes) else values})
    if isinstance(values, Mapping):
        return frozenset(str(key) for key in values)
    try:
        items = list(values)
    except TypeError:
        return frozenset()
    return frozenset(str(item) for item in items if isinstance(item, str) and item)


def _as_str_list(values: Any) -> list[str]:
    """Coerce an iterable of ids into a deduplicated, sorted ``list[str]``."""
    return sorted(_as_str_set(values))


def _as_bool(value: Any) -> bool:
    return value is True


def _as_int(value: Any, default: int) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value == int(value):
        return int(value)
    return default


def _get_graph(context: Any) -> Any:
    """The route graph held by the context (tests replace it after construction)."""
    graph = getattr(context, "graph", None)
    if graph is None and isinstance(context, Mapping):
        graph = context.get("graph")
    return graph


def _graph_conditions(graph: Any) -> dict[str, Any]:
    """Condition definitions carried by the graph, as a plain dict."""
    conditions = getattr(graph, "conditions", None)
    if conditions is None:
        return {}
    if isinstance(conditions, Mapping):
        return dict(conditions)
    if isinstance(conditions, (list, tuple)):
        return {
            str(record.get("id")): record
            for record in conditions
            if isinstance(record, Mapping) and isinstance(record.get("id"), str)
        }
    return {}


def _node_records(graph: Any) -> dict[str, Mapping[str, Any]] | None:
    """``nodeId -> record`` when the graph holds a snapshot-shaped node list.

    ``routing.graph.RouteGraph`` always exposes a mapping view, but a context may
    legitimately hold the raw snapshot payload (``{"nodes": [...]}``); the list
    form is indexable too, so the lookups below work on either without guessing.
    """
    nodes = getattr(graph, "nodes", None)
    if nodes is None and isinstance(graph, Mapping):
        nodes = graph.get("nodes")
    if isinstance(nodes, (list, tuple)):
        return {
            str(record["id"]): record
            for record in nodes
            if isinstance(record, Mapping) and isinstance(record.get("id"), str)
        }
    return None


def _graph_has_node(graph: Any, node_id: str) -> bool:
    has_node = getattr(graph, "has_node", None)
    if callable(has_node):
        try:
            return bool(has_node(node_id))
        except Exception:  # pragma: no cover - defensive: view must not raise here
            return False
    nodes = getattr(graph, "nodes", None)
    if isinstance(nodes, Mapping):
        return node_id in nodes
    records = _node_records(graph)
    if records is not None:
        return node_id in records
    return False


def _graph_node(graph: Any, node_id: str) -> Mapping[str, Any] | None:
    get_node = getattr(graph, "get_node", None)
    if callable(get_node):
        record = get_node(node_id)
        if record is not None:
            return record
    nodes = getattr(graph, "nodes", None)
    if isinstance(nodes, Mapping):
        record = nodes.get(node_id)
        if record is not None:
            return record
    records = _node_records(graph)
    if records is not None:
        return records.get(node_id)
    return None


def _graph_edge(graph: Any, edge_id: str) -> Mapping[str, Any] | None:
    get_edge = getattr(graph, "get_edge", None)
    if callable(get_edge):
        record = get_edge(edge_id)
        if record is not None:
            return record
    edges = getattr(graph, "edges", None)
    if isinstance(edges, Sequence) and not isinstance(edges, (str, bytes)):
        for record in edges:
            if isinstance(record, Mapping) and record.get("id") == edge_id:
                return record
    return None


def _require_module(module: Any, name: str) -> Any:
    """Explicit failure when a parallel-owned module has not landed yet."""
    if module is None:
        raise RuntimeError(f"{name} not available")
    return module


# ---------------------------------------------------------------------------
# 1. Request normalization
# ---------------------------------------------------------------------------

def _normalize_request(request: Any) -> dict[str, Any]:
    """Normalize a dict/bytes/str request through ``routing.contract``.

    All four contract entry points (``parse_request``,
    ``validate_request_mapping`` and the dispatcher
    ``parse_request_mapping_or_bytes``) converge on the same normalizer inside
    ``routing.contract``, so this call cannot make the mapping path and the
    bytes path disagree.  :class:`routing.contract.RouteRequestError` is
    deliberately *not* caught anywhere in this module: callers (and T01-b)
    assert on its exact ``type`` / ``status_code`` / ``error_code``.
    """
    dispatcher = getattr(contract_module, "parse_request_mapping_or_bytes", None)
    if callable(dispatcher):
        # str/bytes -> parse_request, dict -> validate_request_mapping.
        return dispatcher(request)
    if isinstance(request, dict):
        validator = getattr(contract_module, "validate_request_mapping", None)
        if validator is None:
            raise RuntimeError(
                "routing.contract.validate_request_mapping not available")
        return validator(request)
    return contract_module.parse_request(request)


# ---------------------------------------------------------------------------
# 2. Version check (《契约 2 号》§6.2)
# ---------------------------------------------------------------------------

def _context_version(context: Any, *names: str) -> Any:
    for name in names:
        if isinstance(context, Mapping):
            if name in context:
                return context[name]
            continue
        value = getattr(context, name, None)
        if value is not None:
            return value
    return None


def _check_version(request: Mapping[str, Any], context: Any) -> None:
    """Reject a request whose expected version triple does not match the context.

    Runs *before* target resolution: an expired expectation is a 409
    "refresh your metadata" answer (开发文档 7.4), not a claim about whether the
    requested object still exists.
    """
    checks = (
        ("expectedSnapshotId", ("snapshot_id", "snapshotId"), "expectedSnapshotId"),
        ("expectedRulesVersion", ("rules_version", "rulesVersion"), "expectedRulesVersion"),
        ("expectedActivationSequence", ("activation_sequence", "activationSequence"),
         "expectedActivationSequence"),
    )
    for request_key, context_names, field in checks:
        actual = _context_version(context, *context_names)
        if actual is None:
            # A context that cannot state its version cannot confirm the
            # expectation.  Refusing is the fail-closed reading of 7.4: the
            # alternative would be silently planning against an unknown
            # version, which is exactly what the version triple exists to stop.
            _reject_version(field, "runtime context does not expose this version field")
        expected = request.get(request_key)
        if expected != actual:
            _reject_version(
                field,
                f"request expects {expected!r} but the runtime context provides {actual!r}")


def _reject_version(field: str, message: str) -> None:
    code = getattr(contract_module, "ERROR_VERSION_CONFLICT", "version_conflict")
    raise contract_module.RouteRequestError(409, code, field, message)


def _reject_not_found(field: str, message: str) -> None:
    code = getattr(contract_module, "ERROR_OBJECT_NOT_FOUND", "object_not_found")
    raise contract_module.RouteRequestError(404, code, field, message)


# ---------------------------------------------------------------------------
# 3. Target resolution (《契约 2 号》§6.1)
# ---------------------------------------------------------------------------

def _acquisition_relations(context: Any) -> list[Mapping[str, Any]]:
    """Acquisition relations of the runtime context, in source priority order.

    1. ``context.acquisition_relations`` (``RuntimeContext``, 《契约 2 号》§5);
    2. ``context.scenario`` -> ``acquisitionRelations`` / ``acquisition_relations``
       / ``relations``;
    3. ``context`` itself carrying an ``acquisitionRelations`` attribute.
    """
    collected: list[Any] = []

    direct = None
    for name in _ACQUISITION_RELATION_ATTRS:
        value = getattr(context, name, None)
        if value is None and isinstance(context, Mapping):
            value = context.get(name)
        if value is not None:
            direct = value
            break
    if direct is not None:
        collected.append(direct)

    scenario = getattr(context, "scenario", None)
    if scenario is None and isinstance(context, Mapping):
        scenario = context.get("scenario")
    for container in _relation_sources(scenario):
        collected.append(container)

    # The context moved to the front of the priority list; ``context`` itself
    # carrying the key is the last resort (same object in most implementations,
    # so the dedup below keeps this cheap).
    seen: set[int] = set()
    relations: list[Mapping[str, Any]] = []
    for container in collected:
        for record in _iter_relations(container):
            if id(record) in seen:
                continue
            seen.add(id(record))
            relations.append(record)
    return relations


def _relation_sources(source: Any) -> list[Any]:
    """All relation containers reachable from a scenario-like object."""
    if source is None:
        return []
    found: list[Any] = []
    for key in _RELATION_CONTAINER_KEYS:
        if isinstance(source, Mapping):
            value = source.get(key)
        else:
            value = getattr(source, key, None)
        if value is not None:
            found.append(value)
    return found


def _iter_relations(container: Any) -> list[Mapping[str, Any]]:
    """Normalize a relation container (list, or id-keyed mapping) to a list."""
    if not container:
        return []
    if isinstance(container, Mapping):
        rows: list[Any] = []
        for key, value in container.items():
            if isinstance(value, Mapping) and "id" not in value:
                rows.append({**value, "id": str(key)})
            else:
                rows.append(value)
        return [row for row in rows if isinstance(row, Mapping)]
    if isinstance(container, (list, tuple)):
        return [row for row in container if isinstance(row, Mapping)]
    return []


def _relation_is_revoked(relation: Mapping[str, Any]) -> bool:
    """A revoked/retired relation is gone for eligibility purposes (404)."""
    for key in ("revoked", "retired", "deleted", "isRevoked", "isRetired"):
        if relation.get(key) is True:
            return True
    status = relation.get("status") or relation.get("state") or relation.get("lifecycle")
    if isinstance(status, str) and status.strip().casefold() in {
        "revoked", "retired", "deleted", "removed", "invalid", "inactive",
    }:
        return True
    return False


def _endpoint_is_revoked(endpoint: Mapping[str, Any]) -> bool:
    for key in ("revoked", "retired", "deleted", "isRevoked", "isRetired"):
        if endpoint.get(key) is True:
            return True
    status = endpoint.get("status") or endpoint.get("state")
    if isinstance(status, str) and status.strip().casefold() in {
        "revoked", "retired", "deleted", "removed", "invalid", "inactive",
    }:
        return True
    return False


# Quarantined physical bindings are excluded for node links, acquisitions and origins.
# 只隔离史东薇尔城的错误连接，保留同一类敌人的其余掉落点。
_QUARANTINED_TARGETS = frozenset({"composable_v5_endpoint_677eb3f212214b53"})


def _resolve_target(request: Mapping[str, Any], context: Any, graph: Any) -> dict[str, Any]:
    """Resolve ``request["target"]`` into the response ``resolvedTarget``.

    Every failure here is a 404 ``object_not_found``: it describes a target the
    caller can no longer plan against, not a malformed request.  Eligibility is
    checked *before* planning, so an acquisition target is refused even when
    the origin sits on the very same physical node (T01-b).
    """
    target = request["target"]
    kind = target.get("kind")

    if kind == "node":
        node_id = target.get("nodeId")
        if not _graph_has_node(graph, node_id):
            _reject_not_found("target.nodeId", f"unknown node id: {node_id!r}")
        return {
            "kind": "node",
            "nodeId": node_id,
            "entityId": None,
            "relationId": None,
            "endpointId": None,
            "physicalInstanceId": None,
            "bindingIds": [],
            "resolution": "exact",
        }

    if kind == "acquisition":
        relation_id = target.get("relationId")
        endpoint_id = target.get("endpointId")
        entity_id = target.get("entityId")
        relations = _acquisition_relations(context)

        relation_matches = [
            candidate for candidate in relations
            if isinstance(candidate, Mapping) and candidate.get("id") == relation_id
        ]
        if not relation_matches:
            _reject_not_found(
                "target.relationId",
                f"acquisition relation {relation_id!r} does not exist in this snapshot")
        if len(relation_matches) != 1:
            _reject_not_found(
                "target.relationId",
                f"acquisition relation {relation_id!r} is ambiguous in this snapshot")
        relation = relation_matches[0]
        if _relation_is_revoked(relation):
            _reject_not_found(
                "target.relationId",
                f"acquisition relation {relation_id!r} has been revoked")

        # Exact (relationId, endpointId) resolution: the endpoint is looked up
        # inside THIS relation only, so a same-named endpoint of another
        # relation can never be substituted.
        endpoint_matches = [
            candidate for candidate in _iter_relations(relation.get("endpoints"))
            if isinstance(candidate, Mapping) and candidate.get("endpointId") == endpoint_id
        ]
        if not endpoint_matches:
            _reject_not_found(
                "target.endpointId",
                f"acquisition relation {relation_id!r} has no endpoint {endpoint_id!r}")
        if len(endpoint_matches) != 1:
            _reject_not_found(
                "target.endpointId",
                f"endpoint {endpoint_id!r} is ambiguous within relation {relation_id!r}")
        endpoint = endpoint_matches[0]
        if _endpoint_is_revoked(endpoint):
            _reject_not_found(
                "target.endpointId",
                f"endpoint {endpoint_id!r} has been revoked")

        relation_entity_ids = relation.get("entityIds")
        if not isinstance(relation_entity_ids, (list, tuple, set)):
            relation_entity_ids = [relation.get("entityId")]
        if entity_id not in relation_entity_ids:
            _reject_not_found(
                "target.entityId",
                f"acquisition relation {relation_id!r} does not provide entity "
                f"{entity_id!r} (it provides {sorted(str(value) for value in relation_entity_ids)!r})")

        node_id = endpoint.get("nodeId")
        if not isinstance(node_id, str) or not node_id:
            _reject_not_found(
                "target.endpointId",
                f"endpoint {endpoint_id!r} carries no resolvable nodeId")
        if not _graph_has_node(graph, node_id):
            _reject_not_found(
                "target.endpointId",
                f"endpoint {endpoint_id!r} points at unknown node {node_id!r}")

        physical_instance_id = endpoint.get("physicalInstanceId")
        if physical_instance_id is None:
            physical_instance_id = endpoint.get("physical_instance_id")

        # Binding isolation (T10): only the selected endpoint's own bindings,
        # deduplicated and sorted.  Sibling endpoints and other relations are
        # never consulted.
        return {
            "kind": "acquisition",
            "nodeId": node_id,
            "entityId": entity_id,
            "relationId": relation_id,
            "endpointId": endpoint_id,
            "physicalInstanceId": physical_instance_id,
            "bindingIds": _as_str_list(endpoint.get("bindingIds")),
            "resolution": "exact",
        }

    # ``routing.contract`` already refuses any other kind with 400; reaching
    # this line means the contract let an unknown kind through.
    raise RuntimeError(f"routing.contract accepted an unsupported target kind: {kind!r}")


def _resolve_origin(request: Mapping[str, Any], graph: Any) -> str:
    origin = request["originNodeId"]
    if not _graph_has_node(graph, origin):
        _reject_not_found("originNodeId", f"unknown node id: {origin!r}")
    return origin


# ---------------------------------------------------------------------------
# 4. Travel configuration (《契约 2 号》§3 / §6.3)
# ---------------------------------------------------------------------------

def _context_travel_rule_id(context: Any) -> str | None:
    """``context.travel_rule_id`` first, then the scenario's rule id."""
    direct = _pick(context, *_TRAVEL_RULE_ATTRS)
    if isinstance(direct, str) and direct:
        return direct
    scenario = _pick(context, "scenario")
    candidate = _pick(scenario, "fastTravelRuleId", "travelRuleId", "travel_rule_id")
    if isinstance(candidate, str) and candidate:
        return candidate
    if isinstance(candidate, Mapping):
        # ``{"fastTravelRuleId": {"id": ...}}`` shape: take the id.
        inner = candidate.get("id") or candidate.get("conditionId")
        if isinstance(inner, str) and inner:
            return inner
    return None


def _context_forbidden_ids(context: Any, names: tuple[str, ...]) -> frozenset[str]:
    direct = _pick(context, *names)
    if direct is not None:
        return _as_str_set(direct)
    scenario = _pick(context, "scenario")
    if scenario is not None:
        for name in names:
            value = _pick(scenario, name)
            if value is not None:
                return _as_str_set(value)
    return frozenset()


# ---------------------------------------------------------------------------
# 5. Definitions / world state
# ---------------------------------------------------------------------------

def _condition_definitions(context: Any, graph: Any) -> dict[str, Any]:
    """Condition definitions, in source priority order.

    1. the context's own definitions (``definitions`` / ``conditions`` /
       ``condition_definitions``);
    2. the graph's conditions, when the graph carries any;
    3. the scenario's ``conditions`` / ``definitions``.

    Step 3 matters because a snapshot-shaped scenario can be the only carrier:
    a caller that builds a graph from just ``nodes``/``edges`` leaves the graph
    without conditions while the scenario still holds the snapshot's condition
    table.  Each candidate must be non-empty to win, so an empty graph table
    never shadows the real definitions.
    """
    for name in _DEFINITION_ATTRS:
        value = getattr(context, name, None)
        if value is None and isinstance(context, Mapping):
            value = context.get(name)
        mapped = _as_definition_mapping(value)
        if mapped:
            return mapped

    graph_definitions = _graph_conditions(graph)
    if graph_definitions:
        return graph_definitions

    scenario = _pick(context, "scenario")
    for name in ("conditions", "definitions", "conditionDefinitions", "condition_definitions"):
        mapped = _as_definition_mapping(_pick(scenario, name))
        if mapped:
            return mapped
    return {}


def _as_definition_mapping(value: Any) -> dict[str, Any]:
    """Normalize a definitions container (mapping or list-of-records) to a dict."""
    if isinstance(value, Mapping):
        return dict(value)
    if isinstance(value, (list, tuple)):
        return {
            str(record.get("id")): record
            for record in value
            if isinstance(record, Mapping) and isinstance(record.get("id"), str)
        }
    return {}


def _world_state(request: Mapping[str, Any]) -> tuple[dict[str, Any], dict[str, Any], Any]:
    world_state = request.get("worldState") or {}
    facts = dict(world_state.get("facts") or {})
    phases = dict(world_state.get("phases") or {})
    # ``None`` is the contracted "player's owned-entity set is unknown" value
    # and is preserved as ``None`` (开发文档 7.2); it is never rewritten to [].
    known_entity_ids = world_state.get("knownEntityIds")
    return facts, phases, known_entity_ids


# ---------------------------------------------------------------------------
# 6. Planning
# ---------------------------------------------------------------------------

def _planning_budget(context: Any) -> tuple[Any, int]:
    """``(PlanningBudget, timeout_ms)``; malformed config falls back to defaults.

    A missing budget because the planner module has not landed is reported by
    :func:`_require_module`, not swallowed here.
    """
    planner = _require_module(planner_module, "routing.planner")
    budget_type = getattr(planner, "PlanningBudget", None)
    config = _pick(context, "config")

    max_candidate_edges = _DEFAULT_MAX_CANDIDATE_EDGES
    timeout_ms = _DEFAULT_TIMEOUT_MS
    if config is not None:
        max_candidate_edges = _as_int(
            _pick(config, "maxCandidateEdges", "max_candidate_edges", default=max_candidate_edges),
            max_candidate_edges)
        timeout_ms = _as_int(
            _pick(config, "planTimeoutMs", "plan_timeout_ms", default=timeout_ms),
            timeout_ms)
    if max_candidate_edges < 1:
        max_candidate_edges = _DEFAULT_MAX_CANDIDATE_EDGES
    if timeout_ms < 1:
        timeout_ms = _DEFAULT_TIMEOUT_MS

    if budget_type is None:
        raise RuntimeError("routing.planner.PlanningBudget not available")
    try:
        return budget_type(max_candidate_edges=max_candidate_edges, timeout_ms=timeout_ms), timeout_ms
    except TypeError as exc:
        raise RuntimeError(
            f"routing.planner.PlanningBudget does not accept the contracted "
            f"keywords: {exc}") from exc


def _travel_config(context: Any, travel: Mapping[str, Any]) -> Any:
    """Build ``TravelConfig``; the rule gate only applies to fast travel.

    ``physical_no_fast_travel`` must pass ``rule_id=None``: a physical profile
    disables the whole travel-edge family, so leaving a rule id in place would
    make the planner evaluate a gate that governs edges this profile cannot use.
    """
    planner = _require_module(planner_module, "routing.planner")
    travel_type = getattr(planner, "TravelConfig", None)
    if travel_type is None:
        raise RuntimeError("routing.planner.TravelConfig not available")

    profile_id = travel.get("profileId")
    if profile_id == _PROFILE_NORMAL_FAST_TRAVEL:
        rule_id = _context_travel_rule_id(context)
    elif profile_id == _PROFILE_PHYSICAL:
        # The physical profile has no travel-edge family at all, so there is no
        # travel rule to gate: passing one would make the planner evaluate a
        # condition that governs edges this profile cannot use.
        rule_id = None
    else:
        rule_id = None
    forbidden_source = _context_forbidden_ids(context, _FORBIDDEN_SOURCE_ATTRS)
    forbidden_target = _context_forbidden_ids(context, _FORBIDDEN_TARGET_ATTRS)

    try:
        return travel_type(
            rule_id=rule_id,
            forbidden_source_ids=forbidden_source,
            forbidden_target_ids=forbidden_target,
        )
    except TypeError as exc:
        raise RuntimeError(
            f"routing.planner.TravelConfig does not accept the contracted "
            f"keywords: {exc}") from exc


def _call_planner(
    context: Any,
    graph: Any,
    *,
    origin: str,
    target_node: str,
    active_condition_ids: frozenset[str],
    facts: Mapping[str, Any],
    phases: Mapping[str, Any],
    definitions: Mapping[str, Any],
    exclusive_groups: Any,
    preference_id: str,
    travel: Mapping[str, Any],
    budget: Any,
    timeout_ms: int,
) -> dict[str, Any]:
    planner = _require_module(planner_module, "routing.planner")
    plan_route = getattr(planner, "plan_route", None)
    if not callable(plan_route):
        raise RuntimeError("routing.planner.plan_route not available")

    travel_config = _travel_config(context, travel)
    deadline = time.monotonic() + (timeout_ms / 1000.0)

    return plan_route(
        graph,
        origin=origin,
        target_node=target_node,
        active_condition_ids=active_condition_ids,
        facts=dict(facts),
        phases=dict(phases),
        exclusive_groups=exclusive_groups,
        definitions=dict(definitions),
        preference_id=preference_id,
        activated_grace_ids=_as_str_set(travel.get("activatedGraceIds")),
        simulate_all_graces=_as_bool(travel.get("simulateAllGraces")),
        travel=travel_config,
        budget=budget,
        deadline_monotonic=deadline,
    )


def _navigation_state_from_planner(state: Any) -> str:
    """Planner state -> ``navigation.state``.

    ``budget_exceeded`` becomes ``unknown``: the search was cut short, so the
    only honest navigation answer is "not established".  Turning it into
    ``unreachable`` would cache a temporary resource limit as a permanent fact
    about the world (开发文档 7.4 明令禁止).
    """
    if state == _NAV_REACHABLE:
        return _NAV_REACHABLE
    if state == _NAV_UNREACHABLE:
        return _NAV_UNREACHABLE
    if state == "budget_exceeded":
        return _NAV_UNKNOWN
    if state in {_NAV_UNKNOWN, _NAV_NOT_EVALUATED}:
        return str(state)
    if state is None:
        return _NAV_UNKNOWN
    return _NAV_UNKNOWN


# ---------------------------------------------------------------------------
# 7. Navigation payload
# ---------------------------------------------------------------------------

def _edge_display_record(
    graph: Any,
    edge_id: str,
    *,
    from_node_id: Any,
    to_node_id: Any,
    order: int,
) -> dict[str, Any]:
    """One ``navigation.edges`` entry.

    The record carries everything the page needs to draw and describe the step
    (契约 §2.2: a bare edge id would force the browser to download the whole
    legacy graph), and nothing that is not backed by the graph - missing fields
    stay ``None`` instead of being invented.
    """
    edge = _graph_edge(graph, edge_id) or {}
    source = edge.get("from") or from_node_id
    target = edge.get("to") or to_node_id
    if source is None and isinstance(from_node_id, str):
        source = from_node_id
    if target is None and isinstance(to_node_id, str):
        target = to_node_id

    direction = edge.get("direction")
    if not isinstance(direction, str) or not direction:
        direction = "forward"

    mode_label = edge.get("mode") or edge.get("modeLabel") or edge.get("label")
    if not isinstance(mode_label, str) or not mode_label:
        mode_label = ""

    refs = edge.get("requires")
    condition_refs = [str(ref) for ref in refs] if isinstance(refs, (list, tuple)) else []

    step_order = edge.get("step")
    if not isinstance(step_order, int) or isinstance(step_order, bool):
        step_order = order

    return {
        "edgeId": edge.get("id") or edge_id,
        "fromNodeId": source,
        "toNodeId": target,
        "modeLabel": mode_label,
        "direction": direction,
        "conditionRefs": condition_refs,
        "cost": edge.get("cost"),
        "risk": edge.get("risk"),
        "step": step_order,
    }


def _node_display_record(graph: Any, node_id: str) -> dict[str, Any]:
    record = _graph_node(graph, node_id) or {}
    return {
        "nodeId": node_id,
        "label": record.get("label"),
        "kind": record.get("kind"),
        "region": record.get("region"),
    }


def _build_navigation(
    graph: Any,
    planner_result: Mapping[str, Any] | None,
    *,
    origin: str,
    navigation_unknown: bool,
) -> dict[str, Any]:
    """Assemble the ``navigation`` object from the planner result.

    ``navigation.nodes`` is a **list of node ids** and ``navigation.edges`` is a
    **list of edge objects** (契约 §2.2).  Node labels/kinds for display travel
    alongside in ``navigation.nodeDetails`` so the contracted shape is not
    overloaded.
    """
    if planner_result is None:
        state = _NAV_UNKNOWN if navigation_unknown else _NAV_UNREACHABLE
        return {
            "state": state,
            "nodes": [],
            "edges": [],
            "score": 0.0,
            "cost": 0.0,
            "risk": 0.0,
            "steps": 0,
            "evaluated": False,
            "nodeDetails": [],
        }

    raw_nodes = planner_result.get("nodes")
    nodes = [str(node_id) for node_id in raw_nodes] if isinstance(raw_nodes, (list, tuple)) else []
    if not nodes:
        # The zero-step route is the one case a path node list can be empty
        # while the navigation still succeeded (T01).
        nodes = [origin]

    raw_edges = planner_result.get("edges")
    edges: list[dict[str, Any]] = []
    if isinstance(raw_edges, (list, tuple)):
        for order, entry in enumerate(raw_edges):
            if isinstance(entry, Mapping):
                edges.append(_edge_display_record(
                    graph,
                    str(entry.get("edgeId") or entry.get("id") or ""),
                    from_node_id=entry.get("fromNodeId") or entry.get("from"),
                    to_node_id=entry.get("toNodeId") or entry.get("to"),
                    order=order))
            else:
                edges.append(_edge_display_record(
                    graph,
                    str(entry),
                    from_node_id=nodes[order] if order < len(nodes) else None,
                    to_node_id=nodes[order + 1] if order + 1 < len(nodes) else None,
                    order=order))

    steps = planner_result.get("steps")
    if not isinstance(steps, int) or isinstance(steps, bool):
        steps = len(edges)

    return {
        "state": _navigation_state_from_planner(planner_result.get("state")),
        "nodes": nodes,
        "edges": edges,
        "score": _as_float(planner_result.get("score")),
        "cost": _as_float(planner_result.get("cost")),
        "risk": _as_float(planner_result.get("risk")),
        "steps": steps,
        "evaluated": True,
        "nodeDetails": [_node_display_record(graph, node_id) for node_id in nodes],
    }


def _as_float(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    try:
        return float(value)
    except (TypeError, ValueError):  # pragma: no cover - defensive
        return 0.0


# ---------------------------------------------------------------------------
# 8. Independent acquisition evaluation (《契约 2 号》§6.4)
# ---------------------------------------------------------------------------

def _condition_state_to_acquisition(state: Any) -> str:
    return _STATE_TO_ACQUISITION.get(str(state), _ACQ_UNKNOWN)


def _iter_flag_entries(source: Any) -> list[tuple[str, Any]]:
    """``(key, value)`` pairs describing one-shot/repeatable nature."""
    entries: list[tuple[str, Any]] = []
    if isinstance(source, Mapping):
        for key, value in source.items():
            entries.append((str(key), value))
        for container_key in _FLAG_CONTAINER_KEYS:
            nested = source.get(container_key)
            if isinstance(nested, Mapping):
                for key, value in nested.items():
                    entries.append((str(key), value))
            elif isinstance(nested, (list, tuple)):
                for item in nested:
                    if isinstance(item, str):
                        entries.append((item, True))
    elif isinstance(source, (list, tuple)):
        for item in source:
            if isinstance(item, str):
                entries.append((item, True))
            elif isinstance(item, Mapping):
                for key, value in item.items():
                    entries.append((str(key), value))
    return entries


def _flag_is_on(key: str, value: Any) -> bool:
    """True only for an *affirmative* flag.

    ``consumable: false``, ``"not_consumable"``, ``"unlimited"`` and similar
    negations must not be read as the flag being present - otherwise an
    unlimited purchase would look like a one-shot instance.
    """
    if value is False or value is None:
        return False
    if isinstance(value, str):
        lowered = value.strip().casefold().replace("-", "_")
        if not lowered or lowered in {"false", "no", "none", "null"}:
            return False
        if any(lowered.startswith(prefix) for prefix in _NEGATED_VALUE_PREFIXES):
            return False
        return True
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value > 0
    return bool(value)


def _flag_is_off(value: Any) -> bool:
    if value is False:
        return True
    if isinstance(value, str):
        lowered = value.strip().casefold().replace("-", "_")
        return bool(lowered) and any(
            lowered.startswith(prefix) for prefix in _NEGATED_VALUE_PREFIXES)
    return False


def _relation_facts(relation: Mapping[str, Any], endpoint: Mapping[str, Any]) -> list[str]:
    """Explicit player-fact keys that mark this instance as already taken."""
    keys: list[str] = []
    for source in (endpoint, relation):
        for name in _ENDPOINT_FACT_KEYS + _RELATION_FACT_KEYS:
            value = source.get(name)
            if isinstance(value, str) and value and value not in keys:
                keys.append(value)
        facts_map = source.get("facts")
        if isinstance(facts_map, Mapping):
            for name, value in facts_map.items():
                if isinstance(name, str) and name and name not in keys:
                    keys.append(name)
    return keys


def _has_alternative_way(relation: Mapping[str, Any], endpoint: Mapping[str, Any]) -> bool:
    """True when a legal way to obtain the item again is declared.

    "Owning the same item does not prove the other pickups are gone"
    (开发文档 7.3): any alternative relation/endpoint or an explicit repeatable
    marker means the instance cannot be reported as ``consumed``.
    """
    for source in (relation, endpoint):
        for key in _REOBTAIN_KEYS:
            value = source.get(key)
            if isinstance(value, bool) and value:
                return True
            if isinstance(value, (list, tuple, Mapping)) and len(value) > 0:
                return True
            if isinstance(value, str) and value.strip():
                return True
    method = str(relation.get("method") or "").strip().casefold().replace("-", "_")
    if method in _REPEATABLE_METHODS:
        return True
    for key, value in _iter_flag_entries(relation):
        if key in _REPEATABLE_FLAGS and _flag_is_on(key, value):
            return True
    return False


def _endpoint_fact_state(
    relation: Mapping[str, Any],
    endpoint: Mapping[str, Any],
    facts: Mapping[str, Any],
) -> tuple[str | None, str]:
    """``(acquisition state, reason)`` when an explicit player fact speaks.

    Returns ``(None, "")`` when the facts say nothing about this instance, so
    the caller falls back to evaluating the relation's acquisition conditions.
    """
    repeatable = _has_alternative_way(relation, endpoint)

    flag_entries = _iter_flag_entries(relation) + _iter_flag_entries(endpoint)
    one_shot = False
    for key, value in flag_entries:
        if key in _ONE_SHOT_FLAGS and _flag_is_on(key, value):
            one_shot = True
        if key in _REPEATABLE_FLAGS and _flag_is_on(key, value):
            repeatable = True
        if key in _ONE_SHOT_FLAGS and _flag_is_off(value):
            one_shot = False

    # Method decides repeatability on its own (probability drops, repeat
    # purchases and harvests are renewable), but an explicit one-shot flag on
    # the concrete instance wins over the method default.
    method = str(relation.get("method") or "").strip().casefold().replace("-", "_")
    if method in _REPEATABLE_METHODS and not one_shot:
        return None, ""

    fact_keys = _relation_facts(relation, endpoint)
    if not fact_keys:
        return None, ""

    for key in fact_keys:
        value = facts.get(key)
        if value is not True:
            continue
        if repeatable and not one_shot:
            # The player took this instance, but another route to the item is
            # on record: this instance is not meaningful as "consumed".
            return None, ""
        if one_shot:
            return _ACQ_CONSUMED, f"instance_consumed:{key}"
        # Instance-level rule missing: do not invent one.
        return None, ""
    return None, ""


def _evaluate_acquisition(
    *,
    relation: Mapping[str, Any],
    endpoint: Mapping[str, Any],
    facts: Mapping[str, Any],
    phases: Mapping[str, Any],
    known_entity_ids: Any,
    definitions: Mapping[str, Any],
    active_condition_ids: frozenset[str],
    exclusive_groups: Any,
) -> dict[str, Any]:
    """Acquisition state of *this relation*, evaluated independently of routing.

    The result never borrows from the navigation outcome: ``reachable`` plus
    ``unsatisfied`` is a legitimate, useful combination (开发文档 7.3).
    """
    # The instance-level check comes FIRST, before the "no conditions" shortcut:
    # an explicit player fact plus a one-shot rule makes the instance consumed
    # whether or not the relation declares any further prerequisite (开发文档 7.3
    # lists ``consumed`` as its own state, not as a flavour of ``satisfied``).
    state_reason, fact_reason = _endpoint_fact_state(relation, endpoint, facts)
    if state_reason is not None:
        return {"state": state_reason, "reason": fact_reason, "conditions": []}

    conditions = _relation_conditions(relation)
    if not conditions:
        # An empty expression means "no prerequisite" (契约 §3), not "unknown".
        return {"state": _ACQ_SATISFIED, "reason": "no_prerequisite", "conditions": []}

    rows: list[dict[str, Any]] = []
    results: list[dict[str, Any]] = []
    for index, condition in enumerate(conditions):
        result = condition_contract.evaluate_condition(
            condition,
            known_entity_ids=known_entity_ids,
            facts=dict(facts),
            phases=dict(phases),
            definitions=dict(definitions),
            active_condition_ids=set(active_condition_ids),
            exclusive_groups=exclusive_groups,
        )
        results.append(result)
        condition_id = condition.get("id") if isinstance(condition, Mapping) else None
        rows.append({
            "id": str(condition_id) if condition_id else f"condition[{index}]",
            "state": _condition_state_to_acquisition(result.get("state")),
            "reason": str(result.get("reason") or ""),
        })

    return {
        "state": _combine_acquisition_states(results),
        "reason": _acquisition_reason(results),
        "conditions": rows,
    }


def _relation_conditions(relation: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    """Acquisition conditions declared by one relation (empty = no gate)."""
    conditions: list[Mapping[str, Any]] = []
    for key in ("conditions", "requires", "requiredConditions", "acquisitionConditions"):
        value = relation.get(key)
        if isinstance(value, Mapping):
            conditions.append(value)
        elif isinstance(value, (list, tuple)):
            conditions.extend(
                record if isinstance(record, Mapping) else {"id": str(record)}
                for record in value)
    return conditions


def _combine_acquisition_states(results: Sequence[Mapping[str, Any]]) -> str:
    """Fold several condition results into one acquisition state.

    Precedence: a contradiction wins, then a definite "no", then "unknown" -
    the fail-closed order.  ``unknown`` never silently becomes ``satisfied``.
    """
    states = {str(result.get("state")) for result in results}
    if condition_contract.MUTUALLY_EXCLUSIVE in states:
        return _ACQ_CONFLICT
    if condition_contract.UNSATISFIED in states:
        return _ACQ_UNSATISFIED
    if condition_contract.UNKNOWN in states:
        return _ACQ_UNKNOWN
    if condition_contract.SATISFIED in states:
        return _ACQ_SATISFIED
    return _ACQ_UNKNOWN


def _acquisition_reason(results: Sequence[Mapping[str, Any]]) -> str:
    state = _combine_acquisition_states(results)
    for result in results:
        if _condition_state_to_acquisition(result.get("state")) == state:
            reason = result.get("reason")
            if isinstance(reason, str) and reason:
                return reason
    return "condition_state_undetermined"


# ---------------------------------------------------------------------------
# 9. Status mapping and explanation (《契约 2 号》§6.5-§6.7)
# ---------------------------------------------------------------------------

def _status_mapping() -> Mapping[Any, Any]:
    mapping = getattr(contract_module, "STATUS_MAPPING", None)
    return mapping if isinstance(mapping, Mapping) else {}


def _map_status(navigation_state: str, acquisition_state: str) -> str:
    """Top-level ``status`` from the two independent sub-states.

    ``routing.contract.STATUS_MAPPING`` is the authority.  Two cells need an
    explicit decision because the contract table defines them only for
    acquisition targets:

    * ``("reachable", "not_applicable")`` - a node target that was reached is a
      plain success, so it maps to ``ok``;
    * ``("reachable", "conflict")`` - reaching a place whose acquisition state
      is contradictory must not read as success; it maps to
      ``acquisition_blocked``, and the conflict itself is reported in
      ``acquisition.state``/``explanation.category``.
    """
    mapping = _status_mapping()
    direct = mapping.get((navigation_state, acquisition_state))
    if direct is not None:
        return str(direct)

    if navigation_state == _NAV_REACHABLE:
        if acquisition_state == _ACQ_NOT_APPLICABLE:
            return _STATUS_OK
        if acquisition_state == _ACQ_CONFLICT:
            return "acquisition_blocked"

    loose = mapping.get((navigation_state, None))
    if loose is not None:
        return str(loose)

    if navigation_state == _NAV_REACHABLE:
        return _STATUS_OK
    if navigation_state == _NAV_UNREACHABLE:
        return _NAV_UNREACHABLE
    return str(navigation_state)


def _empty_explanation() -> dict[str, Any]:
    return {"category": _EXPLANATION_NONE, "items": [], "complete": True}


def _build_explanation(
    context: Any,
    graph: Any,
    *,
    origin: str,
    target_node: str,
    navigation_state: str,
    preference_id: str,
    deadline_monotonic: float,
    acquisition: Mapping[str, Any],
    planner_result: Mapping[str, Any] | None,
    active_condition_ids: frozenset[str],
    facts: Mapping[str, Any],
    phases: Mapping[str, Any],
    definitions: Mapping[str, Any],
    exclusive_groups: Any,
    travel: Mapping[str, Any],
    budget_exceeded: bool,
) -> dict[str, Any]:
    """Fill ``explanation``; successful, satisfied plans stay ``none``.

    ``explanation_module`` is loaded at call time so domain B2 can land after
    this module: the import itself never fails, and a genuinely blocked plan
    without an explainer reports a truthful, degraded payload (``data_gap`` /
    ``complete=False``) rather than an empty "no problem" answer.
    """
    needed = (
        budget_exceeded
        or navigation_state in {_NAV_UNREACHABLE, _NAV_UNKNOWN, _NAV_NOT_EVALUATED}
        or acquisition.get("state") in {_ACQ_UNSATISFIED, _ACQ_UNKNOWN, _ACQ_CONFLICT, _ACQ_CONSUMED}
    )
    if not needed:
        return _empty_explanation()

    if explanation_module is None:
        return {
            "category": "budget_exhausted" if budget_exceeded else "data_gap",
            "items": [],
            "complete": False,
        }

    explain_blocked = getattr(explanation_module, "explain_blocked", None)
    if not callable(explain_blocked):
        return {
            "category": "budget_exhausted" if budget_exceeded else "data_gap",
            "items": [],
            "complete": False,
        }

    blocked_edges = ()
    if isinstance(planner_result, Mapping):
        raw_blocked = planner_result.get("blockedEdges")
        if isinstance(raw_blocked, (list, tuple)):
            blocked_edges = tuple(str(edge_id) for edge_id in raw_blocked)

    result = explain_blocked(
        graph,
        origin=origin,
        target_node=target_node,
        preference_id=preference_id,
        deadline_monotonic=deadline_monotonic,
        active_condition_ids=active_condition_ids,
        facts=dict(facts),
        phases=dict(phases),
        exclusive_groups=exclusive_groups,
        definitions=dict(definitions),
        travel=_travel_config(context, travel),
        activated_grace_ids=_as_str_set(travel.get("activatedGraceIds")),
        simulate_all_graces=_as_bool(travel.get("simulateAllGraces")),
        blocked_edges=blocked_edges,
        budget_exhausted=budget_exceeded,
    )
    return _sanitize_explanation(result, budget_exceeded=budget_exceeded)


def _sanitize_explanation(result: Any, *, budget_exceeded: bool) -> dict[str, Any]:
    """Normalize an explainer payload into the contracted three-field shape.

    The category is validated against ``routing.contract.EXPLANATION_CATEGORIES``
    because the envelope self-check would otherwise reject the whole response;
    an unrecognized category is reported as ``data_gap`` with ``complete=False``
    instead of inventing a new category the page cannot handle.
    """
    allowed = getattr(contract_module, "EXPLANATION_CATEGORIES", frozenset())
    if not isinstance(result, Mapping):
        return {
            "category": "budget_exhausted" if budget_exceeded else "data_gap",
            "items": [],
            "complete": False,
        }

    category = result.get("category")
    if not isinstance(category, str) or (allowed and category not in allowed):
        category = "budget_exhausted" if budget_exceeded else "data_gap"
        complete = False
    else:
        complete = result.get("complete")
        if not isinstance(complete, bool):
            complete = True

    items = result.get("items")
    clean_items = [dict(item) for item in items if isinstance(item, Mapping)] \
        if isinstance(items, (list, tuple)) else []

    if budget_exceeded:
        category = _EXPLANATION_BUDGET_EXHAUSTED
        complete = False

    return {"category": category, "items": clean_items, "complete": complete}


# ---------------------------------------------------------------------------
# 10. mapDisplay / metrics / provenance (《契约 2 号》§6.8-§6.10)
# ---------------------------------------------------------------------------

def _map_display(context: Any, origin: str, target_node: str, graph: Any,
                 route_node_ids: Any = None) -> dict[str, Any]:
    """``mapDisplay`` - display side of the answer, independent of reachability.

    Only exact point anchors from the same runtime context are returned.  Missing
    nodes and unverified movement geometry remain explicit gaps; point anchors are
    never joined with an invented straight line (开发文档 11 / 7.3).
    """
    raw_anchors = _pick(context, "mapAnchors", "anchors", "map_anchors", "mapDisplay")
    records: list[dict[str, Any]] = []
    if isinstance(raw_anchors, (list, tuple)):
        for entry in raw_anchors:
            if isinstance(entry, Mapping):
                records.append(dict(entry))
    elif isinstance(raw_anchors, Mapping):
        inner = raw_anchors.get("records") or raw_anchors.get("anchors")
        if isinstance(inner, (list, tuple)):
            records = [dict(entry) for entry in inner if isinstance(entry, Mapping)]

    if isinstance(route_node_ids, (list, tuple)):
        path_nodes = [node_id for node_id in route_node_ids
                      if isinstance(node_id, str) and node_id]
    else:
        path_nodes = []
    if not path_nodes:
        path_nodes = list(dict.fromkeys(
            node_id for node_id in (origin, target_node) if isinstance(node_id, str) and node_id))

    by_node = {
        str(record.get("routeNodeId") or record.get("nodeId") or record.get("formalNodeId")): record
        for record in records
        if record.get("routeNodeId") or record.get("nodeId") or record.get("formalNodeId")
    }
    anchors: list[dict[str, Any]] = []
    gaps: list[Any] = []
    masters: set[str] = set()
    for node_id in path_nodes:
        record = by_node.get(node_id)
        point = ((record or {}).get("marker") or (record or {}).get("anchor"))
        pixel = point.get("pixel") if isinstance(point, Mapping) else None
        master = point.get("master") if isinstance(point, Mapping) else None
        if ((record or {}).get("bindingStatus") != "exact"
                or not isinstance(pixel, Mapping)
                or not isinstance(pixel.get("x"), (int, float))
                or not isinstance(pixel.get("y"), (int, float))
                or not isinstance(master, str) or not master):
            gaps.append({
                "kind": "map_anchor",
                "id": node_id,
                "reason": "no_exact_map_anchor_for_route_node",
                "nodeIds": [node_id],
            })
            continue
        masters.add(master)
        anchors.append({
            "routeNodeId": node_id,
            "bindingStatus": "exact",
            "anchorId": point.get("id"),
            "name": point.get("name"),
            "master": master,
            "pixel": dict(pixel),
            "projectionId": point.get("projectionId"),
            "gameWorld": record.get("gameWorld"),
        })

    basemap_id = _pick(context, "basemapId", "basemap_id")
    calibration_version = _pick(context, "calibrationVersion", "calibration_version")
    declared_gaps = _pick(context, "gaps", "mapGaps")
    if isinstance(declared_gaps, (list, tuple)):
        gaps.extend(declared_gaps)

    if basemap_id is None and len(masters) == 1:
        # Anchor records name their native master tile (for example M00).  The
        # browser checks that identity against the selected image catalog entry.
        basemap_id = next(iter(masters))
    if not anchors:
        applicable = False
        gaps.append({
            "kind": "map_anchor",
            "id": None,
            "reason": ("no_map_anchor_data_in_runtime_context" if not records
                       else "no_exact_map_anchor_for_route_path"),
            "nodeIds": path_nodes,
        })
    elif len(masters) != 1:
        applicable = False
        gaps.append({
            "kind": "map_plane",
            "id": None,
            "reason": "route_path_has_no_single_map_master",
            "masters": sorted(masters),
            "nodeIds": path_nodes,
        })
    else:
        applicable = True
    if basemap_id is None:
        applicable = False
    if not _graph_has_node(graph, target_node):  # pragma: no cover - defensive
        applicable = False

    # A pair of exact points does not establish how a player moves between them, so a
    # missing line is reported as a gap.  When the SAME version publishes a simplified
    # display line for that movement (``route-display-geometry-v1.json``, built only from
    # evidence-backed roads whose two endpoints are exact anchors), the line is returned
    # as a SIMPLIFIED display segment: it is drawable, it names its road identity and
    # mechanism, and it is explicitly NOT verified per-metre walking geometry.  Verified
    # geometry keeps its own count so the two can never be conflated.
    road_index = _display_road_index(context)
    link_index = _display_link_index(context)
    segments: list[dict[str, Any]] = []
    cross_plane_links: list[dict[str, Any]] = []
    unresolved_edges: list[tuple[str, str]] = []
    for from_node, to_node in zip(path_nodes, path_nodes[1:]):
        road = road_index.get((from_node, to_node)) or road_index.get((to_node, from_node))
        if road is None or not _segment_master_usable(road, masters, basemap_id):
            # No line for this movement: either the same version published a cross-plane
            # link (two exact ends on different master tiles - both located, never joined
            # by a line), or the movement stays an explicit gap.
            link = link_index.get((from_node, to_node)) or link_index.get((to_node, from_node))
            if link is not None:
                # Orientation: keep the ends in the movement's own direction.
                ends = (link.get("fromAnchor"), link.get("toAnchor"))
                if link.get("fromNodeId") != from_node:
                    ends = (ends[1], ends[0])
                cross_plane_links.append({
                    "roadId": link.get("roadId"),
                    "fromNodeId": from_node,
                    "toNodeId": to_node,
                    "mechanism": link.get("mechanism"),
                    "renderKind": link.get("renderKind") or "teleport_link",
                    "direction": link.get("direction"),
                    "conditionStatus": link.get("conditionStatus"),
                    "requires": list(link.get("requires") or []),
                    "crossPlaneExpression": link.get("crossPlaneExpression")
                    or "two_located_ends_no_walking_line",
                    "fromAnchor": dict(ends[0] or {}),
                    "toAnchor": dict(ends[1] or {}),
                    "oneWay": bool(link.get("oneWay")),
                    "sharedRoadUseCount": link.get("usedByRouteCount"),
                    "verifiedWalkingGeometry": False,
                    "simplified": True,
                })
                continue
            unresolved_edges.append((from_node, to_node))
            gaps.append({
                "kind": "route_geometry",
                "fromNodeId": from_node,
                "toNodeId": to_node,
                "reason": "no_verified_route_geometry",
            })
            continue
        points = [dict(road["fromPixel"]), dict(road["toPixel"])]
        if road.get("fromNodeId") != from_node:
            points.reverse()
        segments.append({
            "roadId": road.get("roadId"),
            "fromNodeId": from_node,
            "toNodeId": to_node,
            "mechanism": road.get("mechanism"),
            "renderKind": road.get("renderKind"),
            "direction": road.get("direction"),
            "conditionStatus": road.get("conditionStatus"),
            "requires": list(road.get("requires") or []),
            "master": road.get("master"),
            "points": points,
            "pixelDistance": road.get("pixelDistance"),
            "crossMapInstance": bool(road.get("crossMapInstance")),
            "oneWay": bool(road.get("oneWay")),
            "sharedRoadUseCount": road.get("usedByRouteCount"),
            # Plane/world-epoch facts the graph actually carries for the two ends.  A
            # disagreement is reported as an explicit transition (for example surface ->
            # legacy when a route leaves the overworld into a dungeon), never flattened.
            "layer": road.get("layer"),
            "worldEpoch": road.get("worldEpoch"),
            "planeTransition": road.get("planeTransition"),
            "geometryClass": road.get("geometryClass") or "simplified_anchor_pair",
            "verifiedWalkingGeometry": False,
            "simplified": True,
        })

    return {
        "applicable": applicable,
        "anchors": anchors,
        "segments": segments,
        "crossPlaneLinks": cross_plane_links,
        # ``geometryApplicable`` keeps its original, strict meaning: verified line
        # geometry exists for every movement edge.  A simplified display line is
        # drawable but NOT verified, so it never turns this flag true - the two facts
        # are reported separately instead of being merged.
        "geometryApplicable": not unresolved_edges and not segments and not cross_plane_links,
        "displayGeometryApplicable": not unresolved_edges,
        "displaySegmentCount": len(segments),
        "crossPlaneLinkCount": len(cross_plane_links),
        "verifiedGeometrySegmentCount": 0,
        "unresolvedMovementEdgeCount": len(unresolved_edges),
        "routeNodeIds": path_nodes,
        "basemapId": basemap_id,
        "calibrationVersion": calibration_version,
        "gaps": gaps,
        "nodeDetails": [_node_display_record(graph, node_id)
                        for node_id in (origin, target_node) if node_id],
    }


def _display_road_index(context: Any) -> dict[tuple[str, str], dict[str, Any]]:
    """Index the version's simplified display roads by their directed node pair.

    Absent data yields an empty index, so a version without published display lines
    keeps the previous, honest behaviour (no segments, one gap per movement edge).
    A malformed road is skipped rather than guessed, so one bad record cannot move an
    unrelated route's line.
    """
    raw = _pick(context, "routeDisplayRoads", "route_display_roads", "displayRoads")
    roads: Any = raw
    if isinstance(raw, Mapping):
        roads = raw.get("roads")
    if not isinstance(roads, (list, tuple)):
        return {}
    index: dict[tuple[str, str], dict[str, Any]] = {}
    for road in roads:
        if not isinstance(road, Mapping):
            continue
        from_node, to_node = road.get("fromNodeId"), road.get("toNodeId")
        master = road.get("master")
        from_pixel, to_pixel = road.get("fromPixel"), road.get("toPixel")
        if (not isinstance(from_node, str) or not from_node
                or not isinstance(to_node, str) or not to_node
                or not isinstance(master, str) or not master
                or not _display_pixel_ok(from_pixel) or not _display_pixel_ok(to_pixel)):
            continue
        index.setdefault((from_node, to_node), dict(road))
    return index


def _display_pixel_ok(pixel: Any) -> bool:
    return (isinstance(pixel, Mapping)
            and isinstance(pixel.get("x"), (int, float))
            and isinstance(pixel.get("y"), (int, float)))


def _display_link_index(context: Any) -> dict[tuple[str, str], dict[str, Any]]:
    """Index the version's cross-plane links by their directed node pair.

    A cross-plane link joins two exact anchors that sit on DIFFERENT master tiles, so it
    can never be drawn as a line on one basemap.  It is kept in its own index (never mixed
    into the road index) so a caller cannot accidentally treat it as walkable geometry.
    Malformed links are skipped rather than guessed.
    """
    raw = _pick(context, "routeDisplayRoads", "route_display_roads", "displayRoads")
    links: Any = None
    if isinstance(raw, Mapping):
        links = raw.get("crossPlaneLinks")
    if not isinstance(links, (list, tuple)):
        return {}
    index: dict[tuple[str, str], dict[str, Any]] = {}
    for link in links:
        if not isinstance(link, Mapping):
            continue
        from_node, to_node = link.get("fromNodeId"), link.get("toNodeId")
        from_anchor, to_anchor = link.get("fromAnchor"), link.get("toAnchor")
        if (not isinstance(from_node, str) or not from_node
                or not isinstance(to_node, str) or not to_node
                or not _display_master_anchor_ok(from_anchor)
                or not _display_master_anchor_ok(to_anchor)
                or from_anchor.get("master") == to_anchor.get("master")):
            continue
        index.setdefault((from_node, to_node), dict(link))
    return index


def _display_master_anchor_ok(anchor: Any) -> bool:
    return (isinstance(anchor, Mapping)
            and isinstance(anchor.get("master"), str) and bool(anchor["master"])
            and _display_pixel_ok(anchor.get("pixel")))


def _segment_master_usable(road: Mapping[str, Any], masters: set[str],
                           basemap_id: Any) -> bool:
    """A display line is only drawn on the master the anchors and basemap agree on."""
    road_master = road.get("master")
    if not isinstance(road_master, str) or not road_master:
        return False
    if masters and road_master not in masters:
        return False
    if isinstance(basemap_id, str) and basemap_id and road_master != basemap_id:
        return False
    return True


def _provenance_refs(context: Any, details: Mapping[str, Any]) -> list[str]:
    """Return stable identifiers for offline lookup. 仅返回可供离线追溯的稳定编号。"""
    refs: list[str] = []
    snapshot_id = _context_version(context, "snapshot_id", "snapshotId")
    rules_version = _context_version(context, "rules_version", "rulesVersion")
    activation_sequence = _context_version(context, "activation_sequence", "activationSequence")
    if snapshot_id:
        refs.append(f"snapshot:{snapshot_id}")
    if rules_version:
        refs.append(f"rules:{rules_version}")
    if activation_sequence is not None:
        refs.append(f"activation:{activation_sequence}")
    relation_id = details.get("relationId")
    if relation_id:
        refs.append(f"relation:{relation_id}")
    endpoint_id = details.get("endpointId")
    if endpoint_id:
        refs.append(f"endpoint:{endpoint_id}")
    for binding_id in details.get("bindingIds") or ():
        refs.append(f"binding:{binding_id}")
    return refs


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def evaluate_condition(
    condition: Any,
    *,
    known_entity_ids: Any = None,
    facts: Any = None,
    phases: Any = None,
    definitions: Any = None,
    active_condition_ids: Any = None,
    exclusive_groups: Any = None,
    **extra: Any,
) -> dict[str, Any]:
    """Pass only declared inputs to the shared evaluator. Missing ownership differs from an empty set.
    仅向公共条件求值器传入已声明的字段。持有情况未知时须保留空值。
    """
    return condition_contract.evaluate_condition(
        condition,
        known_entity_ids=known_entity_ids,
        facts=facts,
        phases=phases,
        definitions=definitions,
        active_condition_ids=active_condition_ids,
        exclusive_groups=exclusive_groups,
    )


def plan(request: Any, context: Any, *, exclusive_groups: Any = None) -> dict[str, Any]:
    """Plan one formal route request against a pinned runtime context.

    ``request`` may be a ``dict`` (in-process callers and tests) or
    ``bytes``/``str`` (the HTTP server).  Validation failures raise
    :class:`routing.contract.RouteRequestError` unchanged; target eligibility
    failures raise it with ``404 object_not_found``; version mismatches raise it
    with ``409 version_conflict``.

    Returns the 契约 §2.2 response envelope, after self-checking it with
    ``routing.contract.validate_response_envelope``.
    """
    started = time.monotonic()

    # -- 1. request normalization -------------------------------------------
    normalized = _normalize_request(request)

    # -- 2. version check: before target resolution (开发文档 7.4) ------------
    _check_version(normalized, context)

    # -- 3. graph, target eligibility, origin --------------------------------
    graph = _get_graph(context)
    if graph is None:
        raise RuntimeError("runtime context does not expose a route graph")

    resolved_target = _resolve_target(normalized, context, graph)
    origin = _resolve_origin(normalized, graph)
    target_node = resolved_target["nodeId"]
    if target_node in _QUARANTINED_TARGETS or origin in _QUARANTINED_TARGETS:
        _reject_not_found(
            "target.nodeId" if target_node in _QUARANTINED_TARGETS else "originNodeId",
            "史东薇尔城的旧掉落点指向城外，已停用。请在流刑士兵套装页面查看城内候选。")

    # -- 4. world state, definitions, active conditions ----------------------
    facts, phases, known_entity_ids = _world_state(normalized)
    definitions = _condition_definitions(context, graph)
    world_state = normalized.get("worldState") or {}
    active_condition_ids = _as_str_set(world_state.get("legacyBaseConditionIds"))
    travel = normalized.get("travel") or {}
    preference_id = str(normalized.get("preferenceId") or "balanced")

    # -- 5. plan -------------------------------------------------------------
    # Target resolution above is deliberately finished first: a request whose
    # target does not exist is a 404 regardless of whether the planner has
    # landed.  Only once the target is known good does a missing algorithm
    # module become an explicit RuntimeError instead of a fabricated answer.
    _require_module(planner_module, "routing.planner")
    budget, timeout_ms = _planning_budget(context)
    planner_result = _call_planner(
        context,
        graph,
        origin=origin,
        target_node=target_node,
        active_condition_ids=active_condition_ids,
        facts=facts,
        phases=phases,
        definitions=definitions,
        exclusive_groups=exclusive_groups,
        preference_id=preference_id,
        travel=travel,
        budget=budget,
        timeout_ms=timeout_ms,
    ) or {}
    planner_state = planner_result.get("state")
    budget_exceeded = planner_state == "budget_exceeded"

    # -- 6. acquisition state, evaluated on the relation itself --------------
    relation: Mapping[str, Any] | None = None
    endpoint: Mapping[str, Any] | None = None
    if resolved_target["kind"] == "acquisition":
        relation, endpoint = _find_relation_endpoint(
            context, resolved_target["relationId"], resolved_target["endpointId"])
        acquisition = _evaluate_acquisition(
            relation=relation or {},
            endpoint=endpoint or {},
            facts=facts,
            phases=phases,
            known_entity_ids=known_entity_ids,
            definitions=definitions,
            active_condition_ids=active_condition_ids,
            exclusive_groups=exclusive_groups,
        )
    else:
        # A place target has no acquisition semantics at all - and that is a
        # definite statement, not a missing one (契约 §2.2).
        acquisition = {
            "state": _ACQ_NOT_APPLICABLE,
            "reason": "target_is_a_node_not_an_acquisition",
            "conditions": [],
        }

    # -- 7. navigation and status -------------------------------------------
    navigation = _build_navigation(
        graph, planner_result, origin=origin, navigation_unknown=budget_exceeded)

    if budget_exceeded:
        status = _STATUS_BUDGET_EXCEEDED
    else:
        status = _map_status(navigation["state"], acquisition["state"])

    # -- 8. explanation ------------------------------------------------------
    explanation = _build_explanation(
        context,
        graph,
        origin=origin,
        target_node=target_node,
        navigation_state=navigation["state"],
        preference_id=preference_id,
        deadline_monotonic=started + timeout_ms / 1000.0,
        acquisition=acquisition,
        planner_result=planner_result,
        active_condition_ids=active_condition_ids,
        facts=facts,
        phases=phases,
        definitions=definitions,
        exclusive_groups=exclusive_groups,
        travel=travel,
        budget_exceeded=budget_exceeded,
    )

    # -- 9. envelope ---------------------------------------------------------
    # ``simulated`` is the planner's own flag (《契约 2 号》§3: a simulated run
    # must be marked as such and must not write back state).  The request's
    # ``simulateAllGraces`` is only a fallback for a planner that omits the
    # field entirely.
    if "simulated" in planner_result:
        simulated = _as_bool(planner_result.get("simulated"))
    else:
        simulated = _as_bool(travel.get("simulateAllGraces"))

    response: dict[str, Any] = {
        "schema": getattr(contract_module, "RESPONSE_SCHEMA", "formal-route-response@1"),
        "requestId": normalized.get("requestId"),
        "snapshotId": _context_version(context, "snapshot_id", "snapshotId"),
        "activationSequence": _context_version(
            context, "activation_sequence", "activationSequence"),
        "rulesVersion": _context_version(context, "rules_version", "rulesVersion"),
        "status": status,
        "resolvedTarget": resolved_target,
        "navigation": navigation,
        "acquisition": acquisition,
        "mapDisplay": _map_display(
            context, origin, target_node, graph, route_node_ids=navigation.get("nodes")),
        "explanation": explanation,
        "provenanceRefs": _provenance_refs(context, resolved_target),
        "simulated": simulated,
        "metrics": {
            "elapsedMs": int((time.monotonic() - started) * 1000),
            "expandedNodes": _metric(planner_result, "expandedNodes"),
            "expandedEdges": _metric(planner_result, "expandedEdges"),
        },
    }

    _self_check(response)
    return response


def _find_relation_endpoint(
    context: Any,
    relation_id: Any,
    endpoint_id: Any,
) -> tuple[Mapping[str, Any] | None, Mapping[str, Any] | None]:
    """Re-read the resolved relation/endpoint for the acquisition evaluation.

    Resolution already succeeded (otherwise a 404 was raised before planning),
    so a miss here would mean the context mutated mid-request: the caller keeps
    the definite 404 from resolution rather than masking it.
    """
    for relation in _acquisition_relations(context):
        if relation.get("id") != relation_id:
            continue
        for endpoint in _iter_relations(relation.get("endpoints")):
            if endpoint.get("endpointId") == endpoint_id:
                return relation, endpoint
        return relation, None
    return None, None


def _metric(planner_result: Mapping[str, Any] | None, name: str) -> int:
    if not isinstance(planner_result, Mapping):
        return 0
    value = planner_result.get(name)
    if isinstance(value, bool) or not isinstance(value, int):
        if isinstance(value, float) and value == int(value):
            return int(value)
        return 0
    return value


def _self_check(response: Mapping[str, Any]) -> None:
    """Run the contracted envelope self-check.

    A violation means this orchestration produced something the contract
    forbids - i.e. a defect in *this* module, not a planner defect.  It is
    raised instead of being ignored (《契约 2 号》§6.5), and the raw problems are
    attached so the defect is actionable.
    """
    validator = getattr(contract_module, "validate_response_envelope", None)
    if not callable(validator):
        return
    problems = validator(dict(response))
    if problems:
        error = RuntimeError(
            "routing.service produced a response that violates the envelope "
            f"contract: {'; '.join(problems)}")
        error.problems = problems  # type: ignore[attr-defined]
        raise error

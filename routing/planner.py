"""Directed route planner with a stable, load-order-independent tie-break (契约 §4).

Design notes that the acceptance suite pins down:

* **Out-edges only.**  ``graph.outgoing_edges`` is the sole traversal surface; a
  one-way ``jump_down`` edge is therefore usable forwards and never backwards
  (T02).  The graph module owns that index, so no reversal can be introduced
  here by accident.
* **Fixed tie-break.**  Equal-score paths are decided by fewer edges, then by
  the lexicographic node-id sequence, then by the lexicographic edge-id
  sequence.  The heap key is a plain tuple, so Python's own tuple comparison
  implements exactly that order and nothing depends on the order edges were
  loaded (T04, 《开发文档》6.2).
* **Fast travel is a virtual hub.**  The hub is *not* a graph node and never
  appears in the returned path: the transition through it is collapsed into one
  real ``grace -> grace`` step so the caller only ever sees real places
  (《开发文档》6.3).
* **Unknown is not permitted.**  The travel rule must evaluate to ``satisfied``;
  ``unknown`` / ``unsatisfied`` / ``mutually_exclusive`` all disable the whole
  travel family.
* **Budget exhaustion is its own answer.**  Hitting the edge or time budget
  returns ``budget_exceeded``; it is never downgraded to ``unreachable``
  (《开发文档》7.4).
"""
from __future__ import annotations

import heapq
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

import condition_contract

try:  # pragma: no cover - routing.contract is part of the same package
    from routing.contract import PREFERENCE_WEIGHTS
except ImportError:  # pragma: no cover - defensive for standalone imports
    PREFERENCE_WEIGHTS = {"balanced": 2.0, "fast": 0.35, "safe": 5.5}

#: Fixed hub identifier.  It is a planner-internal waypoint only; the collapsed
#: path never exposes it (《开发文档》6.3: 虚拟枢纽不进入正式图、不显示为玩家地点).
FAST_TRAVEL_HUB_ID = "__route_virtual_fast_travel_hub__"

#: Prefix for the synthesised edge id of one collapsed travel hop.
DYNAMIC_TRAVEL_EDGE_PREFIX = "dynamic-fast-travel:"

_STATE_REACHABLE = "reachable"
_STATE_UNREACHABLE = "unreachable"
_STATE_BUDGET_EXCEEDED = "budget_exceeded"

_DEFAULT_RISK_WEIGHT = 2.0          # balanced
_TIME_CHECK_INTERVAL = 256          # node expansions between clock reads
_MAX_BLOCKED_EDGES = 2_000          # bound on the explanation payload


@dataclass(frozen=True)
class TravelConfig:
    """Fast-travel configuration for one planning run.

    ``rule_id`` is the condition that gates the whole travel family.  When it is
    ``None`` the planner generates **no** travel edges at all, which is how
    ``physical_no_fast_travel`` is expressed.
    """

    rule_id: str | None = None
    forbidden_source_ids: frozenset[str] = frozenset()
    forbidden_target_ids: frozenset[str] = frozenset()


@dataclass(frozen=True)
class PlanningBudget:
    """Hard work limits for one planning run (《开发文档》14.1)."""

    max_candidate_edges: int = 200_000
    timeout_ms: int = 2_000
    max_expanded_nodes: int | None = None


def _risk_weight(preference_id: Any) -> float:
    """Scoring weight for one preference; unknown ids fall back to ``balanced``.

    The weights are the existing scoring weights, not measured travel seconds
    (《开发文档》6.2).
    """
    try:
        return float(PREFERENCE_WEIGHTS[str(preference_id)])
    except (KeyError, TypeError, ValueError):
        return _DEFAULT_RISK_WEIGHT


def _is_grace(graph: Any, node_id: str) -> bool:
    node = None
    getter = getattr(graph, "get_node", None)
    if callable(getter):
        try:
            node = getter(node_id)
        except Exception:  # pragma: no cover - defensive
            node = None
    if not isinstance(node, Mapping):
        return False
    return node.get("kind") == "grace" or node.get("isGraceAnchor") is True


def _grace_ids(graph: Any) -> frozenset[str]:
    ids = getattr(graph, "grace_ids", None)
    if ids is not None:
        try:
            return frozenset(ids)
        except TypeError:  # pragma: no cover - defensive
            pass
    nodes = getattr(graph, "nodes", None)
    if isinstance(nodes, Mapping):
        return frozenset(
            node_id for node_id, node in nodes.items()
            if isinstance(node, Mapping)
            and (node.get("kind") == "grace" or node.get("isGraceAnchor") is True)
        )
    return frozenset()


def _travel_rule_satisfied(
    graph: Any,
    travel: "TravelConfig | None",
    *,
    active_condition_ids: Any,
    facts: Any,
    phases: Any,
    exclusive_groups: Any,
    definitions: Any,
) -> bool:
    """Whether the travel family is usable at all.

    Only ``satisfied`` opens it: an unknown rule is *not* permission
    (《开发文档》6.3「未知限制不能默认为允许」).
    """
    if travel is None or not getattr(travel, "rule_id", None):
        return False
    evaluator = getattr(graph, "condition_state", None)
    if not callable(evaluator):
        return False
    try:
        state = evaluator(
            str(travel.rule_id),
            active_condition_ids=frozenset(active_condition_ids or ()),
            facts=dict(facts or {}),
            phases=dict(phases or {}),
            exclusive_groups=exclusive_groups,
            definitions=definitions,
        )
    except TypeError:
        # Older graph revision without the `definitions` parameter.
        state = evaluator(
            str(travel.rule_id),
            active_condition_ids=frozenset(active_condition_ids or ()),
            facts=dict(facts or {}),
            phases=dict(phases or {}),
            exclusive_groups=exclusive_groups,
        )
    return isinstance(state, Mapping) and state.get("state") == condition_contract.SATISFIED


def _edge_available(
    graph: Any,
    edge: Mapping[str, Any],
    *,
    active_condition_ids: Any,
    facts: Any,
    phases: Any,
    exclusive_groups: Any,
    definitions: Any,
) -> bool:
    checker = getattr(graph, "edge_is_available", None)
    if not callable(checker):
        return False
    try:
        return bool(checker(
            edge,
            active_condition_ids=frozenset(active_condition_ids or ()),
            facts=facts,
            phases=phases,
            exclusive_groups=exclusive_groups,
            definitions=definitions,
        ))
    except TypeError:
        # Older graph revision without the `definitions` parameter.
        return bool(checker(
            edge,
            active_condition_ids=frozenset(active_condition_ids or ()),
            facts=facts,
            phases=phases,
            exclusive_groups=exclusive_groups,
        ))


def _edge_weight(edge: Mapping[str, Any], weight: float) -> float:
    try:
        cost = float(edge.get("cost") or 0.0)
    except (TypeError, ValueError):
        cost = 0.0
    try:
        risk = float(edge.get("risk") or 0.0)
    except (TypeError, ValueError):
        risk = 0.0
    return cost + risk * weight


def plan_route(
    graph: Any,
    *,
    origin: str,
    target_node: str,
    active_condition_ids: Any = frozenset(),
    facts: Any = None,
    phases: Any = None,
    exclusive_groups: Any = None,
    definitions: Any = None,
    preference_id: Any = "balanced",
    activated_grace_ids: Any = frozenset(),
    simulate_all_graces: bool = False,
    travel: "TravelConfig | None" = None,
    budget: "PlanningBudget | None" = None,
    deadline_monotonic: float | None = None,
    _blockers: Callable[[Mapping[str, Any]], frozenset[str]] | None = None,
) -> dict[str, Any]:
    """Plan one directed route and return the contracted result mapping.

    Returns a dict with ``state`` (``reachable`` / ``unreachable`` /
    ``budget_exceeded``), the ordered ``nodes`` and ``edges`` id lists, the
    accumulated ``cost`` / ``risk`` / ``score``, ``steps``, real
    ``expandedNodes`` / ``expandedEdges`` counters, the deduplicated
    ``blockedEdges`` candidates for the explainer, and ``simulated``.

    The planner is pure: no argument is mutated and no global state is read or
    written, so ``simulate_all_graces`` can never leak into a later request.
    """
    active = frozenset(active_condition_ids or ())
    fact_map = dict(facts or {})
    phase_map = dict(phases or {})
    budget = budget if isinstance(budget, PlanningBudget) else PlanningBudget()
    max_edges = max(0, int(getattr(budget, "max_candidate_edges", 200_000) or 0))
    timeout_ms = max(1, int(getattr(budget, "timeout_ms", 2_000) or 1))
    if deadline_monotonic is None:
        deadline_monotonic = time.monotonic() + timeout_ms / 1000.0
    weight = _risk_weight(preference_id)

    simulated = bool(simulate_all_graces)

    def result(state: str, nodes: list, edges: list, cost: float, risk: float,
               score: float, expanded_nodes: int, expanded_edges: int,
               blocked: list) -> dict[str, Any]:
        return {
            "state": state,
            "nodes": nodes,
            "edges": edges,
            "cost": float(cost),
            "risk": float(risk),
            "score": float(score),
            "steps": max(0, len(edges)),
            "expandedNodes": int(expanded_nodes),
            "expandedEdges": int(expanded_edges),
            "blockedEdges": blocked,
            "simulated": simulated,
        }

    has_node = getattr(graph, "has_node", None)
    if not callable(has_node) or not has_node(origin) or not has_node(target_node):
        return result(_STATE_UNREACHABLE, [], [], 0.0, 0.0, 0.0, 0, 0, [])

    # Same origin and target: a legal zero-step route.  Eligibility and request
    # validity are checked by routing.service before/after this call
    # (《开发文档》6.2 / T01).
    if origin == target_node:
        return result(_STATE_REACHABLE, [origin], [], 0.0, 0.0, 0.0, 1, 0, [])

    travel_enabled = _travel_rule_satisfied(
        graph, travel,
        active_condition_ids=active, facts=fact_map, phases=phase_map,
        exclusive_groups=exclusive_groups, definitions=definitions,
    )
    travel_cfg = travel if isinstance(travel, TravelConfig) else TravelConfig()
    forbidden_sources = frozenset(travel_cfg.forbidden_source_ids or ())
    forbidden_targets = frozenset(travel_cfg.forbidden_target_ids or ())
    activated = frozenset(activated_grace_ids or ())
    graces = _grace_ids(graph) if travel_enabled else frozenset()

    # Both ends must be lit in this playthrough, even when the origin was picked manually.
    # 两端赐福都须在本周目点亮，手选起点也要接受相同检查。
    if not simulated:
        graces = graces.intersection(activated)

    outgoing = getattr(graph, "outgoing_edges", None)
    if not callable(outgoing):
        return result(_STATE_UNREACHABLE, [], [], 0.0, 0.0, 0.0, 0, 0, [])

    # Only the explainer can inspect closed gates. Every legal path ranks ahead of them.
    # 只有解释器会检查尚未满足的条件。所有可通行路径都优先于受阻路径。
    # At a merge, a later gate can reuse a condition from only one approach.
    # 两条路径汇合后，下一道门可能复用其中一条路径的条件。
    start_key = (0, 0.0, 0, (origin,), ())
    best: dict[str, dict[frozenset[str], tuple]] = {origin: {frozenset(): start_key}}
    heap: list[tuple] = [(start_key, origin, 0.0, 0.0, frozenset())]
    expanded_nodes = 0
    expanded_edges = 0
    budget_hit = False
    blocked: set[str] = set()

    def relax(node_id: str, rank: tuple, cost: float, risk: float, missing: frozenset[str]) -> None:
        key = (len(missing), *rank)
        arrivals = best.setdefault(node_id, {})
        if missing:
            # A cheaper prefix requiring a subset of gates also wins on every common suffix.
            # 如果到这里的另一条路更短且所需条件是子集，接上同一段后续路线也不会更差。
            if any(gates <= missing and prior[1:] <= rank for gates, prior in arrivals.items()):
                return
        elif missing in arrivals and arrivals[missing] <= key:
            return
        arrivals[missing] = key
        heapq.heappush(heap, (key, node_id, cost, risk, missing))

    while heap:
        key, current, cost, risk, missing = heapq.heappop(heap)
        if best[current][missing] != key:
            continue  # stale heap entry superseded by a better path
        _, score, edge_count, node_seq, edge_seq = key
        if ((budget.max_expanded_nodes is not None and expanded_nodes >= budget.max_expanded_nodes)
                or (expanded_nodes % _TIME_CHECK_INTERVAL == 0 and time.monotonic() >= deadline_monotonic)):
            budget_hit = True
            break
        expanded_nodes += 1
        if current == target_node:
            if missing:
                # A diagnostic trace may identify gates but must never expose an itinerary.
                # 受阻路径只用于定位条件，绝不能作为玩家可走的行程返回。
                return result(_STATE_UNREACHABLE, [], [], 0.0, 0.0, 0.0,
                              expanded_nodes, expanded_edges, [e for e in edge_seq if e in blocked])
            return result(_STATE_REACHABLE, list(node_seq), list(edge_seq),
                          cost, risk, score, expanded_nodes, expanded_edges,
                          sorted(blocked))

        # ---- physical out-edges (never reversed: T02) ----------------------
        for edge in outgoing(current):
            if expanded_edges >= max_edges:
                budget_hit = True
                break
            expanded_edges += 1
            target_id = edge.get("to")
            if not isinstance(target_id, str) or not has_node(target_id):
                continue
            required = missing
            if not _edge_available(graph, edge,
                                   active_condition_ids=active, facts=fact_map,
                                   phases=phase_map, exclusive_groups=exclusive_groups,
                                   definitions=definitions):
                edge_id = edge.get("id")
                if isinstance(edge_id, str):
                    blocked.add(edge_id)
                if _blockers is None or edge.get("routeable") is False:
                    continue
                reasons = _blockers(edge)
                if not reasons:
                    continue
                required = missing | reasons
            step = _edge_weight(edge, weight)
            relax(target_id,
                  (score + step, edge_count + 1, node_seq + (target_id,),
                   edge_seq + (str(edge.get("id")),)),
                  cost + float(edge.get("cost") or 0.0),
                  risk + float(edge.get("risk") or 0.0), required)

        # ---- virtual fast-travel hub --------------------------------------
        # The hub is an internal waypoint only.  It is appended to the search
        # key so the search can hop onto it at zero cost, but it is **stripped
        # again** when the hop is collapsed, so the returned `nodes` never name
        # it (《开发文档》6.3: 虚拟枢纽不进入正式图、不显示为玩家地点).
        if travel_enabled:
            if current == FAST_TRAVEL_HUB_ID:
                # `node_seq` ends with the hub; the grace we actually left from
                # is the entry just before it.
                base_seq = node_seq[:-1]
                if base_seq:
                    origin_grace = base_seq[-1]
                    for landing in sorted(graces):
                        if landing in forbidden_targets or landing in base_seq:
                            continue
                        relax(landing,
                              (score + 1.0, edge_count + 1,
                               base_seq + (landing,),
                               edge_seq + (f"{DYNAMIC_TRAVEL_EDGE_PREFIX}"
                                           f"{origin_grace}:{landing}",)),
                              cost + 1.0, risk, missing)
            elif current in graces and current not in forbidden_sources:
                # Hop onto the hub at zero cost and with no edge-count change;
                # the cost of the hop is charged when the hub is left.
                relax(FAST_TRAVEL_HUB_ID,
                      (score, edge_count, node_seq + (FAST_TRAVEL_HUB_ID,), edge_seq),
                      cost, risk, missing)
        if budget_hit:
            break

    if budget_hit:
        # Never downgrade a budget stop to "unreachable" (《开发文档》7.4).
        return result(_STATE_BUDGET_EXCEEDED, [], [], 0.0, 0.0, 0.0,
                      expanded_nodes, expanded_edges, sorted(blocked))

    return result(_STATE_UNREACHABLE, [], [], 0.0, 0.0, 0.0,
                  expanded_nodes, expanded_edges,
                  [] if _blockers else sorted(blocked)[:_MAX_BLOCKED_EDGES])


__all__ = [
    "DYNAMIC_TRAVEL_EDGE_PREFIX",
    "FAST_TRAVEL_HUB_ID",
    "PlanningBudget",
    "TravelConfig",
    "plan_route",
]

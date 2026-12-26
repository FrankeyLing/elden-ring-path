"""Explain closed gates on a directed path toward the requested destination.
说明通往指定目的地的有向路径上有哪些条件未满足。
"""
from __future__ import annotations

import json
from typing import Any, Iterable, Mapping

import condition_contract

from routing import contract as contract_module

from routing.planner import PlanningBudget, plan_route


# ---------------------------------------------------------------------------
# Enumeration surface
# ---------------------------------------------------------------------------

_CATEGORIES_FALLBACK = frozenset({
    "none",
    "condition_unsatisfied",
    "condition_unknown",
    "mutually_exclusive_conflict",
    "data_gap",
    "no_directed_path",
    "budget_exhausted",
})

#: The seven contracted explanation categories (contract §2.2 literal).
EXPLANATION_CATEGORIES: frozenset[str] = frozenset(
    getattr(contract_module, "EXPLANATION_CATEGORIES", None) or _CATEGORIES_FALLBACK
)

CATEGORY_NONE = "none"
CATEGORY_UNSATISFIED = "condition_unsatisfied"
CATEGORY_UNKNOWN = "condition_unknown"
CATEGORY_EXCLUSIVE = "mutually_exclusive_conflict"
CATEGORY_DATA_GAP = "data_gap"
CATEGORY_NO_PATH = "no_directed_path"
CATEGORY_BUDGET = "budget_exhausted"

#: Ordered decision table - the FIRST row whose predicate holds wins.
#: ``(category, predicate key, human-readable justification)``.  The predicate
#: keys are resolved against the signal bundle built in :func:`explain_blocked`,
#: so the priority order is reviewable data rather than control flow buried in
#: nested ``if`` statements.
CATEGORY_PRIORITY: tuple[tuple[str, str, str], ...] = (
    (CATEGORY_BUDGET, "budget_exhausted",
     "the caller's planner ran out of budget; this is NOT a missing road"),
    (CATEGORY_NONE, "reachable_target",
     "a usable directed path to the target exists, so there is nothing to explain"),
    (CATEGORY_EXCLUSIVE, "has_mutually_exclusive",
     "a required condition is mutually exclusive"),
    (CATEGORY_UNSATISFIED, "has_unsatisfied",
     "a required condition is refuted by the supplied world state"),
    (CATEGORY_UNKNOWN, "has_unknown",
     "a required condition cannot be decided from the supplied world state"),
    (CATEGORY_DATA_GAP, "has_data_gap",
     "a definition, edge or endpoint referenced by the request is absent"),
    (CATEGORY_NO_PATH, "has_no_path",
     "the bounded search completed and no directed path leaves the origin"),
    (CATEGORY_NONE, "always",
     "nothing to report; the scenario is treated as already reachable"),
)

#: Bounded work - never an unbounded expansion.
MAX_EDGES_SCANNED = 2000
MAX_NODES_SCANNED = 1000
MAX_ITEMS = 400

_STATE_SATISFIED = condition_contract.SATISFIED
_STATE_UNSATISFIED = condition_contract.UNSATISFIED
_STATE_UNKNOWN = condition_contract.UNKNOWN
_STATE_EXCLUSIVE = condition_contract.MUTUALLY_EXCLUSIVE

#: States of a ``condition``/``rule`` row that constitute blocking evidence.
_BLOCKING_STATES = frozenset({_STATE_UNSATISFIED, _STATE_UNKNOWN, _STATE_EXCLUSIVE})

REASON_EDGE_NOT_FOUND = "edge_not_found"
REASON_BUDGET_EXHAUSTED_INTERNAL = "explanation_budget_exhausted"
REASON_ORIGIN_NOT_FOUND = "origin_node_not_found"
REASON_TARGET_NOT_FOUND = "target_node_not_found"
REASON_TRAVEL_RULE_MISSING = "travel_rule_definition_missing"
REASON_TRAVEL_FAMILY_UNAVAILABLE = "fast_travel_edge_family_unavailable_no_activated_grace"

#: Reasons that mean "the DATA is defective" - a referenced definition, edge or
#: endpoint is missing - as opposed to "the world state is merely undecided".
#: A row whose reason is one of these (exactly, or as the head of a
#: ``prefix:*`` reason) is data-gap evidence.
#:
#: Deliberately NOT listed: ``condition_definition_missing_expression``, where
#: the record EXISTS but carries no decidable expression.  That is genuinely
#: ``unknown`` world state, not missing data, and the two must stay distinct.
_GAP_REASONS: frozenset[str] = frozenset({
    REASON_EDGE_NOT_FOUND,
    REASON_TRAVEL_RULE_MISSING,
    REASON_ORIGIN_NOT_FOUND,               # an endpoint absent from the graph
    REASON_TARGET_NOT_FOUND,
    "condition_definition_missing",        # graph.condition_state: record absent
    "condition_bad_reference",             # condition_contract: dangling reference
    "condition_evaluation_invalid",
    "graph_condition_state_unavailable",
    "condition_required_ids_malformed",
})

#: Reason prefixes that likewise mean malformed/missing input data.
_GAP_REASON_PREFIXES: tuple[str, ...] = (
    "condition_evaluation_failed:",
    "unsupported_mode:",
    "unsupported_expression:",
)

#: Synthetic id for the "the whole travel edge family is unusable" rule note.
TRAVEL_FAMILY_RULE_ID = "__fast_travel_edge_family__"


# ---------------------------------------------------------------------------
# Small, total helpers (never mutate an input)
# ---------------------------------------------------------------------------

def _as_tuple(value: Any) -> tuple[Any, ...]:
    """Coerce a list/tuple/set/frozenset (or a scalar) into a tuple."""
    if value is None:
        return ()
    if isinstance(value, (list, tuple, set, frozenset)):
        return tuple(value)
    if isinstance(value, (str, bytes)):
        return (value,)
    if isinstance(value, Iterable):
        try:
            return tuple(value)
        except TypeError:  # pragma: no cover - defensive
            return ()
    return (value,)


def _text(value: Any) -> str:
    """A JSON-safe string for a field that must carry one."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        rendered = str(value)
    except Exception:  # pragma: no cover - defensive
        return ""
    return "" if rendered == "None" else rendered


def _state_of(result: Any) -> str:
    if isinstance(result, Mapping):
        return _text(result.get("state")) or _STATE_UNKNOWN
    return _STATE_UNKNOWN


def _reason_of(result: Any) -> str:
    if isinstance(result, Mapping):
        return _text(result.get("reason")) or "condition_state_unknown"
    return "condition_state_unknown"


def _dependency_keys(result: Any) -> tuple[str, ...]:
    """Fact keys / dependency ids worth naming alongside an evaluation reason.

    Used for ``rule`` rows only (spec §3: "when the result carries a dependency
    fact key, write the fact key into the reason too").  A ``condition`` row's
    reason stays verbatim - see :meth:`_Aggregator.add_condition`.
    """
    if not isinstance(result, Mapping):
        return ()
    keys: list[str] = []
    for field in ("fact", "factId", "conditionId", "phase"):
        if field not in result:
            continue
        text = _text(result[field])
        if text and text not in keys:
            keys.append(text)
    return tuple(keys)


def _decorate(reason: str, result: Any) -> str:
    """Append the dependency identifiers of one result to its reason text."""
    keys = _dependency_keys(result)
    if not keys or all(key in reason for key in keys):
        return reason
    return f"{reason} ({', '.join(keys)})"


def _is_gap_reason(reason: str) -> bool:
    """True when one row's own reason text marks it as missing-input evidence."""
    if not reason:
        return False
    if reason in _GAP_REASONS:
        return True
    return any(reason.startswith(prefix) for prefix in _GAP_REASON_PREFIXES)


# ---------------------------------------------------------------------------
# Condition aggregation (the de-duplication core)
# ---------------------------------------------------------------------------

class _Aggregator:
    """One row per ``(condition id, state)`` plus one row per blocked resource.

    ``edgeIds`` aggregates across *all* edges requiring the condition, so a
    condition demanded by two parallel edges yields exactly one row naming both.
    Insertion order is preserved so the payload is deterministic.

    A row's ``reason`` is stored exactly as it was produced - a condition row
    carries the verbatim ``condition_contract`` reason (contract §6.7).  Whether
    a row is *data-gap evidence* is tracked out of band in :attr:`gaps`, because
    the item shape is frozen to five keys and must not grow a status field.
    """

    __slots__ = ("_rows", "_order", "_gaps", "_overflow")

    def __init__(self) -> None:
        self._rows: dict[tuple[str, Any], dict[str, Any]] = {}
        self._order: list[tuple[str, Any]] = []
        self._gaps: set[tuple[str, Any]] = set()
        self._overflow = False

    @property
    def overflowed(self) -> bool:
        return self._overflow

    @property
    def has_gaps(self) -> bool:
        """True when any collected row is missing-definition / missing-data evidence."""
        return bool(self._gaps)

    def _row(self, bucket: str, key: Any, *, kind: str, item_id: str,
             state: str, reason: str, gap: bool | None = None) -> dict[str, Any] | None:
        marker = (bucket, key)
        row = self._rows.get(marker)
        if row is not None:
            return row
        if len(self._order) >= MAX_ITEMS:
            self._overflow = True
            return None
        if gap is None:
            gap = _is_gap_reason(reason)
        if gap:
            self._gaps.add(marker)
        row = {"kind": kind, "id": item_id, "state": state,
               "reason": reason, "edgeIds": []}
        self._rows[marker] = row
        self._order.append(marker)
        return row

    # -- conditions --------------------------------------------------------

    def add_condition(self, condition_id: str, result: Any, edge_id: str | None = None) -> None:
        """Aggregate one condition evaluation; ``edge_id`` joins its edgeIds.

        The stored ``reason`` is EXACTLY the string ``condition_contract``
        returned (spec §1) - never decorated, prefixed or rewritten - so a
        caller can match it against the contract's own reason vocabulary.
        """
        state = _state_of(result)
        reason = _reason_of(result)
        row = self._row("condition", (condition_id, state), kind="condition",
                        item_id=condition_id, state=state, reason=reason,
                        gap=_is_gap_reason(reason))
        if row is not None and edge_id and edge_id not in row["edgeIds"]:
            row["edgeIds"].append(edge_id)

    # -- resources ---------------------------------------------------------

    def add_edge(self, edge_id: str, reason: str, state: str = "blocked",
                 *, gap: bool | None = None) -> None:
        """An edge row; ``gap=None`` infers gap evidence from the reason text."""
        self._row("edge", edge_id, kind="edge", item_id=edge_id,
                  state=state, reason=reason, gap=gap)

    def add_node(self, node_id: str, reason: str, state: str = "missing",
                 *, gap: bool | None = None) -> None:
        """A node row; ``gap=None`` infers gap evidence from the reason text."""
        self._row("node", node_id, kind="node", item_id=node_id,
                  state=state, reason=reason, gap=gap)

    # -- rules -------------------------------------------------------------

    def add_rule(self, rule_id: str, result: Any) -> None:
        self._row("rule", (rule_id, _state_of(result)), kind="rule", item_id=rule_id,
                  state=_state_of(result), reason=_decorate(_reason_of(result), result))

    def add_rule_note(self, rule_id: str, state: str, reason: str) -> None:
        """A rule row that is not a condition evaluation (a family-level fact)."""
        self._row("rule", (rule_id, state), kind="rule", item_id=rule_id,
                  state=state, reason=reason)

    # -- projection --------------------------------------------------------

    def items(self) -> list[dict[str, Any]]:
        """Frozen, deterministic rows with fresh dicts and sorted ``edgeIds``."""
        out: list[dict[str, Any]] = []
        for marker in self._order:
            row = self._rows.get(marker)
            if row is None:
                continue
            out.append({
                "kind": row["kind"],
                "id": row["id"],
                "state": row["state"],
                "reason": row["reason"],
                "edgeIds": sorted(set(row["edgeIds"])),
            })
        return out

    def blocking_states(self) -> set[str]:
        """States of the ``condition``/``rule`` rows that actually BLOCK.

        Gap rows are excluded: a condition whose definition is missing is
        reported as the ``data_gap`` it is, and must not additionally be counted
        as ordinary ``unknown`` world state, or the stronger, more actionable
        finding would be masked by the weaker one.
        """
        states: set[str] = set()
        for marker in self._order:
            if marker in self._gaps:
                continue
            row = self._rows.get(marker)
            if row is None or row["kind"] not in ("condition", "rule"):
                continue
            if row["state"] in _BLOCKING_STATES:
                states.add(row["state"])
        return states


# ---------------------------------------------------------------------------
# Travel configuration access (duck-typed: TravelConfig may not exist yet)
# ---------------------------------------------------------------------------

def _travel_get(travel: Any, *names: str) -> Any:
    """Read one field from a ``TravelConfig`` (attribute or mapping key)."""
    if travel is None:
        return None
    if isinstance(travel, Mapping):
        for name in names:
            if name in travel:
                return travel[name]
        return None
    for name in names:
        try:
            value = getattr(travel, name)
        except Exception:  # pragma: no cover - defensive
            continue
        if value is not None:
            return value
    return None


# ---------------------------------------------------------------------------
# Category selection
# ---------------------------------------------------------------------------

def _select_category(signals: Mapping[str, bool]) -> tuple[str, str]:
    """First matching row of :data:`CATEGORY_PRIORITY` -> (category, rationale)."""
    for category, predicate, rationale in CATEGORY_PRIORITY:
        if predicate == "always" or signals.get(predicate):
            return category, rationale
    return CATEGORY_NONE, "fallback"


# ---------------------------------------------------------------------------
# No-minimality self check (T09-4)
# ---------------------------------------------------------------------------

def _assert_no_minimal(explanation: Any) -> None:
    """Refuse to emit any key containing ``minimal`` (case-insensitive).

    This module reports the blocking evidence it observed; it never claims that
    evidence is the globally minimal set of conditions to satisfy.  The scan is
    iterative (no recursion-depth risk) and covers nested mappings, lists,
    tuples, sets and frozensets.
    """
    seen: set[int] = set()
    stack: list[Any] = [explanation]
    while stack:
        node = stack.pop()
        if isinstance(node, Mapping):
            if id(node) in seen:
                continue
            seen.add(id(node))
            for key, value in node.items():
                if "minimal" in str(key).casefold():
                    raise AssertionError(
                        f"explanation must not claim minimality, found field {key!r}")
                stack.append(value)
        elif isinstance(node, (list, tuple, set, frozenset)):
            if id(node) in seen:
                continue
            seen.add(id(node))
            stack.extend(node)


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------

def explain_blocked(
    graph: Any,
    *,
    origin: str,
    target_node: str,
    active_condition_ids: Any = (),
    facts: Any = None,
    phases: Any = None,
    exclusive_groups: Any = None,
    definitions: Any = None,
    travel: Any = None,
    activated_grace_ids: Any = (),
    simulate_all_graces: bool = False,
    blocked_edges: Any = (),
    budget_exhausted: bool = False,
    preference_id: str = "balanced",
    deadline_monotonic: float | None = None,
) -> dict[str, Any]:
    """Report target-specific blocking evidence within the remaining time.
    在剩余时限内返回与目标有关的阻断证据。
    """
    active = frozenset(_text(value) for value in _as_tuple(active_condition_ids))
    fact_map = dict(facts) if isinstance(facts, Mapping) else {}
    phase_map = dict(phases) if isinstance(phases, Mapping) else {}
    # An EMPTY definitions table means "nothing supplied": pass None so the
    # graph's own condition table stays available for nested references.
    definition_map = dict(definitions) if isinstance(definitions, Mapping) and definitions \
        else None
    blocked = tuple(_text(value) for value in _as_tuple(blocked_edges))
    graces = frozenset(_text(value) for value in _as_tuple(activated_grace_ids))

    aggregator = _Aggregator()
    overflow = False
    travel_rule_id = _text(_travel_get(travel, "rule_id", "ruleId"))

    def condition_state(condition_id: str) -> Mapping[str, Any]:
        """One condition evaluation through the graph's shared contract core."""
        evaluator = getattr(graph, "condition_state", None)
        if not callable(evaluator):
            return {"state": _STATE_UNKNOWN,
                    "reason": "graph_condition_state_unavailable",
                    "conditionId": condition_id}
        try:
            result = evaluator(
                condition_id,
                active_condition_ids=active,
                facts=fact_map,
                phases=phase_map,
                exclusive_groups=exclusive_groups,
                definitions=definition_map,
            )
        except Exception as exc:  # a broken evaluator is a gap, not a crash
            return {"state": _STATE_UNKNOWN,
                    "reason": f"condition_evaluation_failed:{type(exc).__name__}",
                    "conditionId": condition_id}
        if isinstance(result, Mapping):
            return result
        return {"state": _STATE_UNKNOWN, "reason": "condition_evaluation_invalid",
                "conditionId": condition_id}

    # Keep parallel evidence for the same gate, without disclosing unrelated branches.
    # 同一路段上要求相同条件的平行边可合并举证，旁支上的条件不进入结果。
    evidence: dict[str, tuple[str, str, dict[str, Mapping]]] = {}

    def blockers(edge: Mapping[str, Any]) -> frozenset[str]:
        reasons = {}
        for raw in _as_tuple(edge.get("requires")):
            key = _text(raw)
            state = condition_state(key)
            if key and _state_of(state) != _STATE_SATISFIED:
                reasons[key] = state
        for raw in _as_tuple(edge.get("conditionUnknown")):
            key = _text(raw)
            if key:
                reasons.setdefault(key, {"state": _STATE_UNKNOWN, "reason": "condition_marked_unknown"})
        evidence[edge["id"]] = (edge["from"], edge["to"], reasons)
        return frozenset(reasons)

    target_reached = origin == target_node
    if not budget_exhausted:
        # Use the same directed search, preference and travel restrictions as navigation.
        # 诊断复用正式寻路的有向搜索、偏好和传送限制。
        trace = plan_route(
            graph,
            origin=origin,
            target_node=target_node,
            active_condition_ids=active,
            facts=fact_map,
            phases=phase_map,
            exclusive_groups=exclusive_groups,
            definitions=definition_map,
            preference_id=preference_id,
            travel=travel,
            activated_grace_ids=graces,
            simulate_all_graces=simulate_all_graces,
            budget=PlanningBudget(max_candidate_edges=MAX_EDGES_SCANNED, max_expanded_nodes=MAX_NODES_SCANNED),
            deadline_monotonic=deadline_monotonic,
            _blockers=blockers,
        )
        overflow = trace["state"] == "budget_exceeded"
        target_reached = trace["state"] == "reachable"
        if trace["state"] == "unreachable":
            relevant = set()
            for edge_id in trace["blockedEdges"]:
                source, target, reasons = evidence[edge_id]
                for key, state in reasons.items():
                    aggregator.add_condition(key, state, edge_id)
                    relevant.add((source, target, key))
            for edge_id, (source, target, reasons) in evidence.items():
                for key, state in reasons.items():
                    if (source, target, key) in relevant:
                        aggregator.add_condition(key, state, edge_id)

    # A missing edge in the planner's input is a data gap.
    # 规划器引用的边缺失时须报告数据缺口。
    get_edge = getattr(graph, "get_edge", None)
    if callable(get_edge):
        for edge_id in blocked[:MAX_EDGES_SCANNED]:
            if get_edge(edge_id) is None:
                aggregator.add_edge(edge_id, REASON_EDGE_NOT_FOUND, state="missing")

    # -- endpoint existence (a missing endpoint is a data gap, not a road) ---
    has_node = getattr(graph, "has_node", None)
    nodes_view = getattr(graph, "nodes", None)
    origin_known: bool | None = None
    target_known: bool | None = None
    if callable(has_node):
        try:
            origin_known = bool(has_node(origin))
            target_known = bool(has_node(target_node))
        except Exception:  # pragma: no cover - defensive
            origin_known = None
            target_known = None
    elif isinstance(nodes_view, Mapping):
        origin_known = origin in nodes_view
        target_known = target_node in nodes_view
    if origin_known is False:
        aggregator.add_node(origin, REASON_ORIGIN_NOT_FOUND)
    if target_known is False:
        aggregator.add_node(target_node, REASON_TARGET_NOT_FOUND)

    # Travel can be unavailable even when no physical edge has a condition.
    # 即使步行路段没有条件限制，传送规则也可能阻止行程。
    if travel_rule_id:
        travel_rule_result = condition_state(travel_rule_id)
        aggregator.add_rule(travel_rule_id, travel_rule_result)
        if _reason_of(travel_rule_result) in ("condition_definition_missing",
                                              "condition_bad_reference"):
            aggregator.add_rule_note(travel_rule_id, "undefined",
                                     REASON_TRAVEL_RULE_MISSING)

    if travel_rule_id and not simulate_all_graces:
        endpoints = getattr(graph, "grace_ids", ())
        if not graces:
            aggregator.add_rule_note(TRAVEL_FAMILY_RULE_ID, _STATE_UNKNOWN,
                                     REASON_TRAVEL_FAMILY_UNAVAILABLE)
        elif origin in endpoints and target_node in endpoints:
            for key, endpoint in (("source", origin), ("target", target_node)):
                if endpoint not in graces:
                    aggregator.add_rule_note(endpoint, _STATE_UNKNOWN, f"fast_travel_{key}_not_activated")

    blocked_states = aggregator.blocking_states()

    has_data_gap = aggregator.has_gaps
    has_no_path = not (target_reached or overflow or budget_exhausted or blocked_states or has_data_gap)

    scan_budget_stop = bool(overflow or aggregator.overflowed)
    budget_signal = bool(budget_exhausted) or scan_budget_stop

    category, _rationale = _select_category({
        "budget_exhausted": budget_signal,
        "reachable_target": bool(target_reached),
        "has_mutually_exclusive": _STATE_EXCLUSIVE in blocked_states,
        "has_unsatisfied": _STATE_UNSATISFIED in blocked_states,
        "has_unknown": _STATE_UNKNOWN in blocked_states,
        "has_data_gap": has_data_gap,
        "has_no_path": has_no_path,
    })

    # -- 6. boundedness bookkeeping and completeness -------------------------
    if scan_budget_stop or budget_exhausted:
        # Contract §6.7: a budget stop is never reported as a missing road; the
        # category above already reflects it, and this item names the fact.  It
        # is NOT gap evidence: nothing is missing, the search simply stopped.
        aggregator.add_node(target_node, REASON_BUDGET_EXHAUSTED_INTERNAL,
                            state="budget_exhausted", gap=False)

    incomplete = bool(budget_exhausted) or scan_budget_stop

    items = aggregator.items()
    if category == CATEGORY_NONE:
        # ``none`` is the already-reachable case: it carries no blocking evidence.
        items = []

    explanation = {"category": category, "items": items, "complete": not incomplete}
    _assert_no_minimal(explanation)
    # The payload must be JSON-serializable by construction, not by luck.
    json.dumps(explanation, ensure_ascii=False)
    return explanation


__all__ = [
    "EXPLANATION_CATEGORIES",
    "CATEGORY_PRIORITY",
    "MAX_EDGES_SCANNED",
    "MAX_NODES_SCANNED",
    "explain_blocked",
]

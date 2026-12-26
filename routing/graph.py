"""Immutable route graph (契约 §4).

Built once from a snapshot ``graph-v1`` payload; validated fail-fast at build
time (invalid weights, dangling endpoints, duplicate ids are refused instead
of silently repaired).  The instance exposes read-only views only - there is
no mutation interface, so a planner can never corrupt shared graph state.
"""
from __future__ import annotations

import math
from collections.abc import Iterator, Mapping, Sequence
from typing import Any

import condition_contract


class RouteGraphError(Exception):
    """One refused graph input (contract §4 fail-fast validation)."""

    def __init__(self, field: str, message: str):
        self.field = str(field)
        self.message = str(message)
        super().__init__(f"field={self.field!r}: {self.message}")


def _is_finite_weight(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


class _NodeView(Mapping[str, Mapping[str, Any]]):
    """Read-only ``nodeId -> record`` view (no mutation surface)."""

    __slots__ = ("_data",)

    def __init__(self, data: dict[str, dict[str, Any]]):
        self._data = data

    def __getitem__(self, key: str) -> Mapping[str, Any]:
        return self._data[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._data)

    def __len__(self) -> int:
        return len(self._data)

    def __contains__(self, key: object) -> bool:
        return key in self._data


class RouteGraph:
    """Validated, immutable snapshot graph with an out-edge index."""

    __slots__ = (
        "_nodes", "_edges", "_by_id", "_conditions", "_outgoing", "_grace_ids",
        "excluded_unrouteable",
    )

    def __init__(
        self,
        nodes: Sequence[Mapping[str, Any]],
        edges: Sequence[Mapping[str, Any]],
        conditions: Mapping[str, Mapping[str, Any]] | None = None,
    ):
        # -- nodes ------------------------------------------------------------
        node_map: dict[str, dict[str, Any]] = {}
        for index, record in enumerate(nodes):
            if not isinstance(record, Mapping):
                raise RouteGraphError(f"nodes[{index}]", "node record must be a JSON object")
            node_id = record.get("id")
            if not isinstance(node_id, str) or not node_id:
                raise RouteGraphError(f"nodes[{index}].id", "node id must be a non-empty string")
            if node_id in node_map:
                raise RouteGraphError("nodes", f"duplicate node id: {node_id!r}")
            node_map[node_id] = dict(record)

        # -- edges: fail-fast input checks, routeable:false excluded ----------
        by_id: dict[str, dict[str, Any]] = {}
        excluded_unrouteable = 0
        for index, record in enumerate(edges):
            if not isinstance(record, Mapping):
                raise RouteGraphError(f"edges[{index}]", "edge record must be a JSON object")
            if record.get("routeable") is False:
                # Contract §4: a non-routeable edge never enters the formal
                # graph; it is counted, not silently repaired.
                excluded_unrouteable += 1
                continue
            edge_id = record.get("id")
            if not isinstance(edge_id, str) or not edge_id:
                raise RouteGraphError(f"edges[{index}].id", "edge id must be a non-empty string")
            if edge_id in by_id:
                raise RouteGraphError("edges", f"duplicate edge id: {edge_id!r}")
            source = record.get("from")
            target = record.get("to")
            if not isinstance(source, str) or not source:
                raise RouteGraphError(f"edges[{index}].from", "edge 'from' must be a non-empty string")
            if not isinstance(target, str) or not target:
                raise RouteGraphError(f"edges[{index}].to", "edge 'to' must be a non-empty string")
            if source not in node_map:
                raise RouteGraphError(f"edges[{index}].from",
                                      f"edge {edge_id!r} references unknown node: {source!r}")
            if target not in node_map:
                raise RouteGraphError(f"edges[{index}].to",
                                      f"edge {edge_id!r} references unknown node: {target!r}")
            for field in ("requires", "conditionUnknown"):
                values = record.get(field, [])
                if not isinstance(values, (list, tuple)) or any(
                    not isinstance(key, str) or not key.strip() for key in values
                ):
                    raise RouteGraphError(f"edges[{index}].{field}", "expected an array of condition identifiers")
            if "cost" not in record:
                raise RouteGraphError(f"edges[{index}].cost",
                                      f"edge {edge_id!r} is missing a cost; refusing to default it")
            if "risk" not in record:
                raise RouteGraphError(f"edges[{index}].risk",
                                      f"edge {edge_id!r} is missing a risk; refusing to default it")
            cost = record["cost"]
            if not _is_finite_weight(cost) or cost < 0:
                raise RouteGraphError(f"edges[{index}].cost",
                                      f"edge {edge_id!r} cost must be a finite non-negative number, got {cost!r}")
            risk = record["risk"]
            if not _is_finite_weight(risk) or risk < 0:
                raise RouteGraphError(f"edges[{index}].risk",
                                      f"edge {edge_id!r} risk must be a finite non-negative number, got {risk!r}")
            by_id[edge_id] = dict(record)

        # -- conditions --------------------------------------------------------
        condition_map: dict[str, dict[str, Any]] = {}
        if conditions:
            for condition_id, record in conditions.items():
                if not isinstance(condition_id, str) or not condition_id:
                    raise RouteGraphError("conditions", "condition ids must be non-empty strings")
                if not isinstance(record, Mapping):
                    raise RouteGraphError(f"conditions[{condition_id!r}]",
                                          "condition record must be a JSON object")
                condition_map[condition_id] = dict(record)

        # -- out-edge index, in file order (contract §4: no reversal) ----------
        outgoing: dict[str, tuple[dict[str, Any], ...]] = {
            node_id: () for node_id in node_map
        }
        for edge in by_id.values():
            outgoing[edge["from"]] = (*outgoing[edge["from"]], edge)

        self._nodes: dict[str, dict[str, Any]] = node_map
        self._by_id = by_id
        self._edges: tuple[dict[str, Any], ...] = tuple(by_id.values())
        self._conditions: dict[str, dict[str, Any]] = condition_map
        self._outgoing: dict[str, tuple[dict[str, Any], ...]] = outgoing
        self._grace_ids: frozenset[str] = frozenset(
            node_id for node_id, node in node_map.items()
            if node.get("kind") == "grace" or node.get("isGraceAnchor") is True
        )
        object.__setattr__(self, "excluded_unrouteable", excluded_unrouteable)

    # ------------------------------------------------------------------
    # Construction
    # ------------------------------------------------------------------

    @classmethod
    def from_mapping(cls, payload: Mapping[str, Any]) -> "RouteGraph":
        """Build from a ``graph-v1`` shaped mapping (nodes/edges/conditions)."""
        if not isinstance(payload, Mapping):
            raise RouteGraphError("payload", "graph payload must be a JSON object")
        nodes = payload.get("nodes")
        edges = payload.get("edges")
        if not isinstance(nodes, list):
            raise RouteGraphError("nodes", "graph payload must carry a 'nodes' list")
        if not isinstance(edges, list):
            raise RouteGraphError("edges", "graph payload must carry an 'edges' list")
        conditions = payload.get("conditions")
        if conditions is None:
            conditions = {}
        if isinstance(conditions, list):
            # list-of-records form: index by id
            conditions = {
                record.get("id"): record
                for record in conditions
                if isinstance(record, Mapping) and isinstance(record.get("id"), str)
            }
        if not isinstance(conditions, Mapping):
            raise RouteGraphError("conditions", "conditions must be an object or a list")
        return cls(nodes, edges, conditions)

    # ------------------------------------------------------------------
    # Read-only access
    # ------------------------------------------------------------------

    @property
    def nodes(self) -> Mapping[str, Mapping[str, Any]]:
        """Read-only ``nodeId -> node record`` view."""
        return _NodeView(self._nodes)

    @property
    def edges(self) -> tuple[Mapping[str, Any], ...]:
        """All routeable edges, in file order."""
        return self._edges

    @property
    def conditions(self) -> Mapping[str, Mapping[str, Any]]:
        """Read-only ``conditionId -> condition record`` view."""
        return _NodeView(self._conditions)

    @property
    def grace_ids(self) -> frozenset[str]:
        """Ids of grace nodes (``kind == 'grace'`` or ``isGraceAnchor``)."""
        return self._grace_ids

    @property
    def outgoing(self) -> Mapping[str, tuple[Mapping[str, Any], ...]]:
        """Read-only ``nodeId -> out-edges in file order`` view."""
        return _NodeView(self._outgoing)  # type: ignore[arg-type]

    def has_node(self, node_id: str) -> bool:
        return node_id in self._nodes

    def node(self, node_id: str) -> Mapping[str, Any]:
        """One node record; raises RouteGraphError for an unknown id."""
        try:
            return self._nodes[node_id]
        except KeyError:
            raise RouteGraphError("nodeId", f"unknown node id: {node_id!r}") from None

    def get_node(self, node_id: str) -> Mapping[str, Any] | None:
        """One node record or None."""
        return self._nodes.get(node_id)

    def get_edge(self, edge_id: str) -> Mapping[str, Any] | None:
        """One edge record by id, or None."""
        return self._by_id.get(edge_id)

    def outgoing_edges(self, node_id: str) -> tuple[Mapping[str, Any], ...]:
        """Out-edges of one node, in file order; empty tuple for an unknown id."""
        return self._outgoing.get(node_id, ())

    # ------------------------------------------------------------------
    # Condition evaluation (delegates to the shared condition core)
    # ------------------------------------------------------------------

    def _definition_and_table(
        self,
        condition_id: str,
        definitions: Mapping[str, Mapping[str, Any]] | None,
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        """Resolve one condition record plus the table used for nested references.

        Fail-CLOSED: when the id is defined in neither the graph's own condition
        table nor the supplied ``definitions`` table the record is ``None`` and
        the caller reports UNKNOWN.  The previous code passed
        ``self._conditions.get(condition_id)`` -- i.e. ``None`` -- straight into
        ``evaluate_condition`` whenever a ``definitions`` table was supplied,
        and ``evaluate_condition(None)`` answers SATISFIED/no_prerequisite.  That
        turned "the definition is missing" into "there is no prerequisite", i.e.
        a refuted gate could be walked through, which 《开发文档》6.1 forbids
        ("缺失定义不能被跳过后变成可通行").
        """
        if definitions is None:
            return self._conditions.get(condition_id), dict(self._conditions)
        table = {str(key): dict(value) for key, value in dict(definitions).items()
                 if isinstance(value, Mapping)}
        if condition_id in table:
            # A supplied table wins for this id, but keep the graph's own
            # conditions available for nested references.
            merged = dict(self._conditions)
            merged.update(table)
            return table[condition_id], merged
        if condition_id in self._conditions:
            merged = dict(self._conditions)
            merged.update(table)
            return self._conditions[condition_id], merged
        merged = dict(self._conditions)
        merged.update(table)
        return None, merged

    def condition_state(
        self,
        condition_id: str,
        *,
        active_condition_ids: frozenset[str],
        facts: Mapping[str, bool],
        phases: Mapping[str, str],
        exclusive_groups: Sequence[Mapping[str, Any]] | None = None,
        definitions: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Evaluate one condition via the root ``condition_contract`` core.

        Exclusive groups take precedence. Only legacy base facts can be asserted by identifier.
        先检查互斥组。只有旧版基础事实可凭编号直接确认。
        """
        record, table = self._definition_and_table(condition_id, definitions)

        if record is None:
            if condition_id in active_condition_ids:
                # Older saves name base facts without an expression.
                # 旧存档会直接记录没有表达式的基础事实编号。
                return condition_contract._result(
                    condition_contract.SATISFIED,
                    "explicit_active_condition", conditionId=condition_id)
            return condition_contract._result(
                condition_contract.UNKNOWN, "condition_definition_missing",
                conditionId=condition_id)

        return condition_contract.evaluate_condition(
            record,
            known_entity_ids=None,
            facts=dict(facts),
            phases=dict(phases),
            definitions=table,
            active_condition_ids=set(active_condition_ids),
            exclusive_groups=exclusive_groups,
        )

    # ------------------------------------------------------------------
    # Directed edge availability. 有向边的通行条件。
    # ------------------------------------------------------------------

    def edge_is_available(
        self,
        edge: Mapping[str, Any],
        *,
        active_condition_ids: frozenset[str],
        facts: Mapping[str, bool],
        phases: Mapping[str, str],
        exclusive_groups: Sequence[Mapping[str, Any]] | None = None,
        definitions: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> bool:
        """Check weights and every required condition. 校验权重和全部必要条件。

        An edge is available only when it is routeable, its weights are finite
        non-negative numbers, it carries no pre-marked unknown conditions, and
        every required condition evaluates to ``satisfied``.

        ``definitions`` is accepted so a graph assembled from nodes/edges alone
        can still be gated by the snapshot's condition table (T09).  Omitting it
        is fail-CLOSED: an undefined required condition is UNKNOWN, and UNKNOWN
        is not ``satisfied``, so the edge stays blocked.
        """
        if edge.get("routeable") is False:
            return False
        if not _is_finite_weight(edge.get("cost")) or not _is_finite_weight(edge.get("risk")):
            return False
        if edge.get("cost", 0) < 0 or edge.get("risk", 0) < 0:
            return False
        unknown = edge.get("conditionUnknown")
        if unknown:
            return False
        for required in edge.get("requires") or ():
            state = self.condition_state(
                str(required),
                active_condition_ids=active_condition_ids,
                facts=facts,
                phases=phases,
                exclusive_groups=exclusive_groups,
                definitions=definitions,
            )
            if state.get("state") != condition_contract.SATISFIED:
                return False
        return True

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return (
            f"RouteGraph(nodes={len(self._nodes)}, edges={len(self._edges)}, "
            f"conditions={len(self._conditions)}, "
            f"excluded_unrouteable={getattr(self, 'excluded_unrouteable', 0)})"
        )

"""Validate a directed graph at load time and retain its original edge order.
载入时校验有向路网，并保留原始边顺序。
"""
from __future__ import annotations

import math
from collections.abc import Iterator, Mapping, Sequence
from typing import Any

import condition_contract


class RouteGraphError(Exception):
    """A graph input failed validation.
    路网输入未通过校验。
    """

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
    """Read-only node lookup by identifier.
    按编号只读查询节点。
    """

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
    """A validated snapshot indexed by outgoing edge.
    已校验的路网快照包含出边索引。
    """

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

        by_id: dict[str, dict[str, Any]] = {}
        excluded_unrouteable = 0
        for index, record in enumerate(edges):
            if not isinstance(record, Mapping):
                raise RouteGraphError(f"edges[{index}]", "edge record must be a JSON object")
            if record.get("routeable") is False:
                # Count excluded edges without making them traversable.
                # 不可通行的边只计入排除统计。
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

        condition_map: dict[str, dict[str, Any]] = {}
        if conditions:
            for condition_id, record in conditions.items():
                if not isinstance(condition_id, str) or not condition_id:
                    raise RouteGraphError("conditions", "condition ids must be non-empty strings")
                if not isinstance(record, Mapping):
                    raise RouteGraphError(f"conditions[{condition_id!r}]",
                                          "condition record must be a JSON object")
                condition_map[condition_id] = dict(record)

        # Keep the original order and direction of outgoing edges.
        # 保留出边的原始顺序与方向。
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


    @classmethod
    def from_mapping(cls, payload: Mapping[str, Any]) -> "RouteGraph":
        """Build a graph from the snapshot records.
        根据快照记录构建路网。
        """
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
            conditions = {
                record.get("id"): record
                for record in conditions
                if isinstance(record, Mapping) and isinstance(record.get("id"), str)
            }
        if not isinstance(conditions, Mapping):
            raise RouteGraphError("conditions", "conditions must be an object or a list")
        return cls(nodes, edges, conditions)


    @property
    def nodes(self) -> Mapping[str, Mapping[str, Any]]:
        """Read-only node records by identifier.
        按编号索引的只读节点记录。
        """
        return _NodeView(self._nodes)

    @property
    def edges(self) -> tuple[Mapping[str, Any], ...]:
        """Traversable edges in file order.
        按原始顺序排列的可通行边。
        """
        return self._edges

    @property
    def conditions(self) -> Mapping[str, Mapping[str, Any]]:
        """Read-only condition records by identifier.
        按编号索引的只读条件记录。
        """
        return _NodeView(self._conditions)

    @property
    def grace_ids(self) -> frozenset[str]:
        """Nodes that serve as graces or grace anchors.
        列出赐福及其锚点的编号。
        """
        return self._grace_ids

    @property
    def outgoing(self) -> Mapping[str, tuple[Mapping[str, Any], ...]]:
        """Outgoing edges indexed by node in file order.
        按节点查询出边，保留原始顺序。
        """
        return _NodeView(self._outgoing)  # type: ignore[arg-type]

    def has_node(self, node_id: str) -> bool:
        return node_id in self._nodes

    def node(self, node_id: str) -> Mapping[str, Any]:
        """Require the node to exist.
        节点不存在时抛出路网错误。
        """
        try:
            return self._nodes[node_id]
        except KeyError:
            raise RouteGraphError("nodeId", f"unknown node id: {node_id!r}") from None

    def get_node(self, node_id: str) -> Mapping[str, Any] | None:
        """Look up a node or return None.
        查找节点，缺失时返回空值。
        """
        return self._nodes.get(node_id)

    def get_edge(self, edge_id: str) -> Mapping[str, Any] | None:
        """Look up an edge or return None.
        查找边，缺失时返回空值。
        """
        return self._by_id.get(edge_id)

    def outgoing_edges(self, node_id: str) -> tuple[Mapping[str, Any], ...]:
        """Return no edges for an unknown node.
        节点未知时返回空元组。
        """
        return self._outgoing.get(node_id, ())


    def _definition_and_table(
        self,
        condition_id: str,
        definitions: Mapping[str, Mapping[str, Any]] | None,
    ) -> tuple[Mapping[str, Any] | None, dict[str, Any]]:
        """Resolve nested references without treating an undefined condition as active.
        解析嵌套引用时，未定义的条件不能视为已激活。
        """
        if definitions is None:
            return self._conditions.get(condition_id), dict(self._conditions)
        table = {str(key): dict(value) for key, value in dict(definitions).items()
                 if isinstance(value, Mapping)}
        if condition_id in table:
            # Override just the requested condition and retain nested graph definitions.
            # 仅覆盖指定条件，保留嵌套引用需要的路网定义。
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

    # Directed edge availability. 有向边的通行条件。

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
        """Require a traversable edge with finite nonnegative weights and satisfied conditions.
        只有边可通行、各项权重有限且非负、所有条件都满足时才允许通过。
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

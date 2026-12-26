"""Bounded tri-state condition contract shared by server-side projections.

The contract deliberately distinguishes a false fact from an unavailable
fact.  It also reports mutually-exclusive phase input as its own state so a
caller cannot turn contradictory world state into a satisfied route.
"""
from __future__ import annotations

from typing import Any


SATISFIED = "satisfied"
UNSATISFIED = "unsatisfied"
UNKNOWN = "unknown"
MUTUALLY_EXCLUSIVE = "mutually_exclusive"


def _result(state: str, reason: str, **extra: Any) -> dict[str, Any]:
    return {"state": state, "reason": reason, **extra}


def _is_derived_definition(condition: dict[str, Any]) -> bool:
    """Only an old id-only record is an explicitly activatable base fact."""
    return bool(
        condition.get("derived") is True
        or condition.get("conditionType") == "derived"
        or "expression" in condition
        or condition.get("mode") in {
            "fact", "phase", "mutually_exclusive", "all_of", "any_of", "not", "unknown",
        }
    )


def _combine_all(results: list[dict[str, Any]]) -> dict[str, Any]:
    if any(row["state"] == MUTUALLY_EXCLUSIVE for row in results):
        return _result(MUTUALLY_EXCLUSIVE, "mutually_exclusive_operand")
    if any(row["state"] == UNSATISFIED for row in results):
        return _result(UNSATISFIED, "all_required_operands_not_satisfied")
    if any(row["state"] == UNKNOWN for row in results):
        return _result(UNKNOWN, "all_of_has_unknown_operand")
    return _result(SATISFIED, "all_operands_satisfied")


def _combine_any(results: list[dict[str, Any]]) -> dict[str, Any]:
    if any(row["state"] == SATISFIED for row in results):
        return _result(SATISFIED, "one_operand_satisfied")
    if any(row["state"] == MUTUALLY_EXCLUSIVE for row in results):
        return _result(MUTUALLY_EXCLUSIVE, "mutually_exclusive_operand")
    if any(row["state"] == UNKNOWN for row in results):
        return _result(UNKNOWN, "any_of_has_unknown_operand")
    return _result(UNSATISFIED, "no_operand_satisfied")


def _normalise_exclusive_groups(exclusive_groups: Any) -> list[tuple[str, tuple[str, ...]]]:
    """Read an indexed mapping or rows with ids, conditionIds or values. Skip unusable rows.
    支持按组编号索引的映射和含 ids、conditionIds 或 values 的记录。无法读取的记录会被跳过。
    """
    groups: list[tuple[str, tuple[str, ...]]] = []
    if isinstance(exclusive_groups, dict):
        for group_id, ids in exclusive_groups.items():
            if isinstance(ids, list) and ids:
                groups.append((str(group_id), tuple(str(value) for value in ids)))
        return groups
    if isinstance(exclusive_groups, list):
        for row in exclusive_groups:
            if not isinstance(row, dict):
                continue
            ids = None
            for key in ("ids", "conditionIds", "values"):
                if isinstance(row.get(key), list):
                    ids = row[key]
                    break
            if ids:
                groups.append((str(row.get("id") or "group"),
                               tuple(str(value) for value in ids)))
    return groups


def _active_exclusive_conflict(
    condition_id: str,
    active_condition_ids: set[str],
    exclusive_groups: Any,
) -> dict[str, Any] | None:
    """Only report conflicting groups that contain the requested active condition.
    只报告包含当前激活条件的互斥冲突。
    """
    if not exclusive_groups:
        return None
    for group_id, ids in _normalise_exclusive_groups(exclusive_groups):
        overlap = sorted(value for value in ids if value in active_condition_ids)
        if len(overlap) > 1 and (not condition_id or condition_id in overlap):
            return _result(MUTUALLY_EXCLUSIVE, "multiple_exclusive_conditions_active",
                           conditionId=condition_id, group=group_id,
                           activeConditionIds=overlap)
    return None


def evaluate_condition(
    condition: dict[str, Any] | None,
    *,
    known_entity_ids: set[str] | None = None,
    facts: dict[str, bool] | None = None,
    phases: dict[str, str | list[str]] | list[str] | None = None,
    definitions: dict[str, dict[str, Any]] | None = None,
    active_condition_ids: set[str] | None = None,
    exclusive_groups: Any = None,
    _stack: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Evaluate explicit facts, phases and expressions. Multiple active members of one
    exclusive group conflict when the evaluated condition belongs to that overlap.
    根据已声明的事实、阶段和表达式求值。若同一互斥组中有多个已激活成员，
    且待查条件也在其中，就返回互斥冲突。
    """
    if condition is None:
        return _result(SATISFIED, "no_prerequisite", mode="none")
    if not isinstance(condition, dict):
        return _result(UNKNOWN, "condition_object_invalid")
    condition_id = str(condition.get("id") or "")
    active = active_condition_ids or set()
    conflict = _active_exclusive_conflict(condition_id, active, exclusive_groups)
    if conflict is not None:
        return conflict
    if (
        condition_id
        and condition_id in active
        and not _is_derived_definition(condition)
    ):
        return _result(SATISFIED, "explicit_active_condition", conditionId=condition_id)
    mode = condition.get("mode")
    if condition.get("expression") is not None:
        expression = condition["expression"]
        # An EMPTY expression object carries no requirement at all: it is the
        # declared "no prerequisite" case (契约 §3 空表达式 → satisfied/
        # no_prerequisite), not an unknown operator.  Reporting
        # ``unsupported_expression:None`` here contradicted the contract and
        # made a record with an empty expression look like a data gap.
        # NOTE this is distinct from an empty ``all_of`` OPERAND LIST, which
        # stays UNKNOWN (no vacuous truth) - see the all_of branch below.
        if isinstance(expression, (dict, list)) and not expression:
            return _result(SATISFIED, "no_prerequisite", mode=mode or "none")
        return _evaluate_expression(
            expression, known_entity_ids, facts or {}, phases,
            definitions or {}, active_condition_ids or set(), exclusive_groups, _stack,
        )
    if mode in (None, "unknown"):
        return _result(UNKNOWN, "condition_definition_missing_expression", mode=mode)
    if mode == "none":
        return _result(SATISFIED, "no_prerequisite", mode=mode)
    if mode == "fact":
        return _fact_result(str(condition.get("fact") or condition.get("factId") or ""), facts or {})
    if mode == "phase":
        return _phase_result(
            str(condition.get("phase") or condition.get("value") or ""),
            str(condition.get("phaseGroup") or condition.get("group") or "default"),
            phases,
        )
    if mode == "not":
        operand = condition.get("condition", condition.get("operand", condition.get("expression")))
        value = _evaluate_expression(
            operand, known_entity_ids, facts or {}, phases, definitions or {},
            active_condition_ids or set(), exclusive_groups, _stack,
        )
        if value["state"] == SATISFIED:
            return _result(UNSATISFIED, "negated_operand_satisfied")
        if value["state"] == UNSATISFIED:
            return _result(SATISFIED, "negated_operand_unsatisfied")
        return value
    if mode in {"all_of", "any_of"}:
        raw_required = condition.get("requiredEntityIds", [])
        if not isinstance(raw_required, list):
            return _result(UNKNOWN, "condition_required_ids_invalid", mode=mode,
                           requiredEntityIds=raw_required)
        # A non-string or empty entry is MALFORMED input, not an entry to skip.  Dropping
        # it silently turned "satisfy [a, 5]" into "satisfy [a]", so a malformed record
        # could report SATISFIED - the same fail-open family as the empty `all_of`.  Refuse
        # the whole list as UNKNOWN instead, and name the offending entries.
        invalid = [value for value in raw_required
                   if not (isinstance(value, str) and value)]
        if invalid:
            return _result(UNKNOWN, "condition_required_ids_malformed", mode=mode,
                           invalidRequiredIds=invalid,
                           requiredEntityIds=[value for value in raw_required
                                              if isinstance(value, str) and value])
        required = list(raw_required)
        if required:
            if known_entity_ids is None:
                return _result(UNKNOWN, "world_state_unknown", mode=mode, requiredEntityIds=required)
            present = [value for value in required if value in known_entity_ids]
            rows = [_result(SATISFIED if value in present else UNSATISFIED, "entity_fact") for value in required]
        else:
            operands = condition.get("conditions", condition.get("conditionIds", []))
            if not isinstance(operands, list):
                return _result(UNKNOWN, "condition_operands_invalid", mode=mode)
            rows = [
                _evaluate_expression(value, known_entity_ids, facts or {}, phases, definitions or {}, active_condition_ids or set(), exclusive_groups, _stack)
                for value in operands
            ]
        # An EMPTY `all_of` operand list must NOT be vacuous truth.  `all_of` over no
        # operands is the identity for conjunction, so the old code answered SATISFIED -
        # i.e. a gate that requires nothing, reachable from a malformed record (a missing
        # or renamed operand key) rather than from real input.  UNKNOWN is the safe
        # answer: it neither satisfies nor refutes, so it cannot be mistaken for
        # "all requirements met".
        # `any_of` deliberately keeps UNSATISFIED for an empty list, which is both the
        # logically correct answer (a disjunction over no operands is false) and
        # fail-closed, so it is left unchanged.
        if mode == "all_of" and not rows:
            empty = _result(UNKNOWN, "all_of_has_no_operands")
            empty["mode"] = mode
            return empty
        result = _combine_all(rows) if mode == "all_of" else _combine_any(rows)
        result["mode"] = mode
        if required:
            result["requiredEntityIds"] = required
            result["missingEntityIds"] = sorted(set(required) - (set(known_entity_ids or set()) if known_entity_ids is not None else set())) if known_entity_ids is not None else []
            if mode == "any_of":
                result["alternativeEntityIds"] = required
        return result
    if mode == "mutually_exclusive":
        candidates = condition.get("phases", condition.get("values", []))
        active = _active_phases(phases, str(condition.get("phaseGroup") or condition.get("group") or "default"))
        overlap = sorted(set(str(value) for value in candidates) & set(active)) if isinstance(candidates, list) else []
        if len(overlap) > 1:
            return _result(MUTUALLY_EXCLUSIVE, "multiple_exclusive_phases_active", phases=overlap)
        if len(overlap) == 1:
            return _result(SATISFIED, "one_exclusive_phase_active", phase=overlap[0])
        return _result(UNKNOWN, "exclusive_phase_state_unknown")
    return _result(UNKNOWN, f"unsupported_mode:{mode!r}", mode=mode)


def _fact_result(key: str, facts: dict[str, bool]) -> dict[str, Any]:
    if not key or key not in facts or not isinstance(facts[key], bool):
        return _result(UNKNOWN, "fact_not_provided", fact=key)
    return _result(SATISFIED if facts[key] else UNSATISFIED, "fact_true" if facts[key] else "fact_false", fact=key)


def _active_phases(phases: dict[str, str | list[str]] | list[str] | None, group: str) -> list[str]:
    if isinstance(phases, dict):
        value = phases.get(group)
        if isinstance(value, list):
            return [str(item) for item in value]
        if isinstance(value, str) and value:
            return [value]
        return []
    if isinstance(phases, list):
        return [str(item) for item in phases]
    return []


def _phase_result(phase: str, group: str, phases: dict[str, str | list[str]] | list[str] | None) -> dict[str, Any]:
    active = _active_phases(phases, group)
    if len(active) > 1:
        return _result(MUTUALLY_EXCLUSIVE, "multiple_exclusive_phases_active", phases=active)
    if not active:
        return _result(UNKNOWN, "phase_state_unknown", phase=phase, phaseGroup=group)
    return _result(SATISFIED if active[0] == phase else UNSATISFIED, "phase_matches" if active[0] == phase else "phase_differs", phase=phase, phaseGroup=group)


def _evaluate_expression(
    expression: Any,
    known_entity_ids: set[str] | None,
    facts: dict[str, bool],
    phases: dict[str, str | list[str]] | list[str] | None,
    definitions: dict[str, dict[str, Any]],
    active_condition_ids: set[str],
    exclusive_groups: Any,
    stack: tuple[str, ...],
) -> dict[str, Any]:
    if isinstance(expression, str):
        if expression in definitions:
            if expression in stack:
                # A definition id repeated on the evaluation stack is a cycle.
                # Answer UNKNOWN with an explicit reason instead of recursing
                # forever; the caller decides whether UNKNOWN blocks a route.
                return _result(UNKNOWN, "condition_cycle", conditionId=expression)
            return evaluate_condition(
                definitions[expression], known_entity_ids=known_entity_ids, facts=facts,
                phases=phases, definitions=definitions, active_condition_ids=active_condition_ids,
                exclusive_groups=exclusive_groups, _stack=(*stack, expression),
            )
        if expression in active_condition_ids:
            return _result(SATISFIED, "explicit_active_base_fact", conditionId=expression)
        # A bare string may legitimately name a fact key the caller supplied.
        if expression in facts and isinstance(facts[expression], bool):
            return _fact_result(expression, facts)
        # A reference that is neither a definition, nor an active condition,
        # nor a supplied fact is malformed INPUT, not a missing world state.
        # It must not be confused with "fact_not_provided", so it reports its
        # own reason instead of inviting a satisfied-by-omission reading.
        return _result(UNKNOWN, "condition_bad_reference", conditionId=expression)
    if not isinstance(expression, dict):
        return _result(UNKNOWN, "expression_invalid")
    if not expression:
        # Same no-prerequisite rule as the `expression` branch of
        # evaluate_condition, so both entry paths agree on emptiness.
        return _result(SATISFIED, "no_prerequisite")
    op = expression.get("op", expression.get("mode"))
    if op == "fact":
        # A record that carries BOTH ``id`` and an explicit ``fact``/``factId``
        # names its fact through the explicit field; ``id`` is only the
        # condition's own identity.  The old order (``id`` first) made
        # ``{"id": "t-cond-good", "mode": "fact", "fact": "t-fact-open"}``
        # look up the fact key "t-cond-good", so a satisfied sibling operand
        # reported fact_not_provided/UNKNOWN.  This mirrors the ``mode ==
        # "fact"`` branch of evaluate_condition, so the two entry paths agree.
        fact_key = expression.get("fact") or expression.get("factId") \
            or expression.get("id") or ""
        return _fact_result(str(fact_key), facts)
    if op == "phase":
        return _phase_result(str(expression.get("phase") or expression.get("value") or ""), str(expression.get("phaseGroup") or expression.get("group") or "default"), phases)
    if op == "not":
        return evaluate_condition({"mode": "not", "operand": expression.get("item", expression.get("operand"))}, known_entity_ids=known_entity_ids, facts=facts, phases=phases, definitions=definitions, active_condition_ids=active_condition_ids, exclusive_groups=exclusive_groups, _stack=stack)
    items = expression.get("items", expression.get("conditions", []))
    if op in {"all", "all_of", "any", "any_of"} and isinstance(items, list):
        rows = [_evaluate_expression(item, known_entity_ids, facts, phases, definitions, active_condition_ids, exclusive_groups, stack) for item in items]
        # The SAME vacuous-truth hazard as `mode: all_of` exists on the EXPRESSION path:
        # `{"op": "all"}` over an empty item list is the identity of conjunction and used to
        # return SATISFIED, i.e. an empty gate that is always met.  Refuse it here too, so
        # the two paths of the contract cannot disagree about emptiness.
        # `any`/`any_of` keeps UNSATISFIED (correct and fail-closed), mirroring `mode`.
        if not rows and op in {"all", "all_of"}:
            empty = _result(UNKNOWN, "all_expression_has_no_operands")
            empty["op"] = op
            return empty
        return _combine_all(rows) if op in {"all", "all_of"} else _combine_any(rows)
    return _result(UNKNOWN, f"unsupported_expression:{op!r}")

"""Validate historical routing requests and response envelopes.
校验历史寻路请求和响应格式。
"""
from __future__ import annotations

import json
import math
from typing import Any


REQUEST_SCHEMA = "formal-route-request@1"
RESPONSE_SCHEMA = "formal-route-response@1"

# Preserve transport and request error codes for historical records.
# 历史记录沿用传输和请求错误编号。

ERROR_INVALID_SCHEMA = "invalid_schema"
ERROR_INVALID_FIELD = "invalid_field"
ERROR_INVALID_VALUE = "invalid_value"
ERROR_OVERSIZED_REQUEST = "oversized_request"
ERROR_DUPLICATE_FIELD = "duplicate_field"
ERROR_MALFORMED_JSON = "malformed_json"
ERROR_OBJECT_NOT_FOUND = "object_not_found"
ERROR_VERSION_CONFLICT = "version_conflict"
ERROR_STATE_CONFLICT = "state_conflict"
ERROR_QUEUE_FULL = "queue_full"
ERROR_NO_READY_VERSION = "no_ready_version"

ERROR_CODES: frozenset[str] = frozenset({
    ERROR_INVALID_SCHEMA,
    ERROR_INVALID_FIELD,
    ERROR_INVALID_VALUE,
    ERROR_OVERSIZED_REQUEST,
    ERROR_DUPLICATE_FIELD,
    ERROR_MALFORMED_JSON,
    ERROR_OBJECT_NOT_FOUND,
    ERROR_VERSION_CONFLICT,
    ERROR_STATE_CONFLICT,
    ERROR_QUEUE_FULL,
    ERROR_NO_READY_VERSION,
})


NAVIGATION_STATES: frozenset[str] = frozenset({"reachable", "unreachable", "unknown", "not_evaluated"})
ACQUISITION_STATES: frozenset[str] = frozenset({
    "satisfied", "unsatisfied", "unknown", "conflict", "consumed", "not_applicable",
})
EXPLANATION_CATEGORIES: frozenset[str] = frozenset({
    "none",
    "condition_unsatisfied",
    "condition_unknown",
    "mutually_exclusive_conflict",
    "data_gap",
    "no_directed_path",
    "budget_exhausted",
})

TOP_LEVEL_STATUS: frozenset[str] = frozenset({
    "ok",
    "acquisition_blocked",
    "acquisition_unknown",
    "acquisition_consumed",
    "unreachable",
    "unknown",
    "not_evaluated",
    "budget_exceeded",
    "revoked",
})

# A missing acquisition state lets navigation alone determine the result.
# 无需判断获取状态时，直接采用导航结果。
STATUS_MAPPING: dict[tuple[str, str | None], str] = {
    ("reachable", "satisfied"): "ok",
    ("reachable", "unsatisfied"): "acquisition_blocked",
    ("reachable", "unknown"): "acquisition_unknown",
    ("reachable", "consumed"): "acquisition_consumed",
    ("unreachable", None): "unreachable",
    ("unknown", None): "unknown",
    ("not_evaluated", None): "not_evaluated",
}


PREFERENCE_WEIGHTS: dict[str, float] = {
    "balanced": 2.0,
    "fast": 0.35,
    "safe": 5.5,
}

PROFILE_IDS: frozenset[str] = frozenset({"physical_no_fast_travel", "normal_fast_travel"})


DEFAULT_MAX_BYTES = 1_048_576
DEFAULT_MAX_LIST_ITEMS = 10_000

_REQUIRED_TOP_LEVEL_FIELDS: tuple[str, ...] = (
    "requestId",
    "expectedSnapshotId",
    "expectedRulesVersion",
    "expectedActivationSequence",
    "originNodeId",
    "target",
    "worldState",
    "travel",
    "preferenceId",
)

_ACQUISITION_TARGET_FIELDS: tuple[str, ...] = ("entityId", "relationId", "endpointId")


class RouteRequestError(Exception):
    """Carry the rejection code and description together for historical clients.
    一并保留历史客户端所用的拒绝编号与说明。
    """

    def __init__(self, status_code: int, error_code: str, field: str | None = None, message: str = ""):
        self.status_code = int(status_code)
        self.error_code = str(error_code)
        self.field = field
        self.message = str(message)
        super().__init__(
            f"[{self.status_code}/{self.error_code}] field={field!r} {message}".rstrip()
        )


def _reject(status_code: int, error_code: str, field: str | None, message: str) -> None:
    raise RouteRequestError(status_code, error_code, field, message)


def _reject_invalid_field(field: str | None, message: str) -> None:
    _reject(400, ERROR_INVALID_FIELD, field, message)


def _reject_invalid_value(field: str | None, message: str) -> None:
    _reject(400, ERROR_INVALID_VALUE, field, message)


def _is_finite_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


class _DuplicateKey(Exception):
    def __init__(self, key: str):
        super().__init__(key)
        self.key = key


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject duplicate fields before one value can overwrite another.
    解码时拒绝重复字段，避免后写入的值覆盖原值。
    """
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateKey(key)
        result[key] = value
    return result


def _check_string_list(value: Any, field: str, max_list_items: int) -> None:
    if not isinstance(value, list) or len(value) > max_list_items:
        _reject(413 if isinstance(value, list) else 400, ERROR_OVERSIZED_REQUEST if isinstance(value, list) else ERROR_INVALID_VALUE,
                field, f"must be a list of at most {max_list_items} strings")
    for index, item in enumerate(value):
        if not isinstance(item, str):
            _reject_invalid_value(f"{field}[{index}]", "list items must be strings")


def parse_request(
    raw_bytes: bytes,
    *,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_list_items: int = DEFAULT_MAX_LIST_ITEMS,
) -> dict[str, Any]:
    """Check byte limits and duplicate fields before validating the decoded request.
    先检查字节数和重复字段，再校验解码后的请求。
    """
    if not isinstance(raw_bytes, (bytes, bytearray)):
        _reject_invalid_field(None, "request body must be bytes")
    if len(raw_bytes) > max_bytes:
        _reject(413, ERROR_OVERSIZED_REQUEST, None,
                f"request body exceeds {max_bytes} bytes")
    if not raw_bytes:
        _reject(400, ERROR_MALFORMED_JSON, None, "request body is empty")

    try:
        request = json.loads(
            bytes(raw_bytes),
            object_pairs_hook=_no_duplicate_keys,
        )
    except _DuplicateKey as exc:
        _reject(400, ERROR_DUPLICATE_FIELD, None,
                f"duplicate JSON object key: {exc.key!r}")
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        _reject(400, ERROR_MALFORMED_JSON, None, f"request body is not valid JSON: {exc}")
    if not isinstance(request, dict):
        _reject_invalid_field(None, "request must be a JSON object")

    return _normalise_request_object(request, max_list_items)


def _normalise_request_object(request: dict[str, Any], max_list_items: int) -> dict[str, Any]:
    """Apply one set of field rules to both request entry points.
    两种请求入口共用字段校验规则。
    """
    if request.get("schema") != REQUEST_SCHEMA:
        _reject(400, ERROR_INVALID_SCHEMA, "schema",
                f"must be {REQUEST_SCHEMA!r}, got {request.get('schema')!r}")

    known_fields = {"schema", *_REQUIRED_TOP_LEVEL_FIELDS}
    for key in request:
        if key not in known_fields:
            _reject_invalid_field(str(key), "unknown top-level field")

    for name in _REQUIRED_TOP_LEVEL_FIELDS:
        if name not in request:
            _reject_invalid_field(name, "required field is missing")

    request_id = request["requestId"]
    if not isinstance(request_id, str) or not request_id:
        _reject_invalid_value("requestId", "must be a non-empty string")
    for name in ("expectedSnapshotId", "expectedRulesVersion"):
        if not isinstance(request[name], str) or not request[name]:
            _reject_invalid_value(name, "must be a non-empty string")
    sequence = request["expectedActivationSequence"]
    if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence < 1:
        _reject_invalid_value("expectedActivationSequence", "must be an integer >= 1")
    origin = request["originNodeId"]
    if not isinstance(origin, str) or not origin:
        _reject_invalid_value("originNodeId", "must be a non-empty string")
    if request["preferenceId"] not in PREFERENCE_WEIGHTS:
        _reject_invalid_value("preferenceId",
                              f"must be one of {sorted(PREFERENCE_WEIGHTS)!r}")

    target = request["target"]
    if not isinstance(target, dict):
        _reject_invalid_field("target", "must be a JSON object")
    target_kind = target.get("kind")
    if target_kind == "node":
        if not isinstance(target.get("nodeId"), str) or not target["nodeId"]:
            _reject_invalid_value("target.nodeId", "must be a non-empty string")
        for name in _ACQUISITION_TARGET_FIELDS:
            if name in target:
                _reject_invalid_field(f"target.{name}",
                                      f"target kind=node must not carry acquisition field {name!r}")
    elif target_kind == "acquisition":
        for name in _ACQUISITION_TARGET_FIELDS:
            value = target.get(name)
            if not isinstance(value, str) or not value:
                _reject_invalid_value(f"target.{name}",
                                      "target kind=acquisition requires a non-empty string")
    else:
        _reject_invalid_value("target.kind",
                              'must be "node" or "acquisition"')

    world_state = request["worldState"]
    if not isinstance(world_state, dict):
        _reject_invalid_field("worldState", "must be a JSON object")
    facts = world_state.get("facts")
    if facts is None:
        world_state["facts"] = facts = {}
    if not isinstance(facts, dict):
        _reject_invalid_field("worldState.facts", "must be a JSON object")
    if len(facts) > max_list_items:
        _reject(413, ERROR_OVERSIZED_REQUEST, "worldState.facts",
                f"more than {max_list_items} entries")
    for key, value in facts.items():
        if not isinstance(key, str) or not key:
            _reject_invalid_value("worldState.facts", "keys must be non-empty strings")
        if not isinstance(value, bool):
            _reject_invalid_value("worldState.facts", f"fact {key!r} must be a boolean")
    phases = world_state.get("phases")
    if phases is None:
        world_state["phases"] = phases = {}
    if not isinstance(phases, dict):
        _reject_invalid_field("worldState.phases", "must be a JSON object")
    if len(phases) > max_list_items:
        _reject(413, ERROR_OVERSIZED_REQUEST, "worldState.phases",
                f"more than {max_list_items} entries")
    for key, value in phases.items():
        if not isinstance(key, str) or not key:
            _reject_invalid_value("worldState.phases", "keys must be non-empty strings")
        if not isinstance(value, str) or not value:
            _reject_invalid_value("worldState.phases",
                                  f"phase group {key!r} must be a non-empty string")
    # Missing or null ownership data means unknown. Only an empty list confirms no possessions.
    # 缺少持有记录或值为空时，持有情况未知。只有空列表表示已确认什么都没有。
    if "knownEntityIds" in world_state:
        known_ids = world_state["knownEntityIds"]
        if known_ids is not None:
            _check_string_list(known_ids, "worldState.knownEntityIds", max_list_items)
    # Missing legacy conditions normalize to an empty list.
    # 旧版基础条件缺失时按空列表处理。
    legacy_ids = world_state.get("legacyBaseConditionIds")
    if legacy_ids is None:
        world_state["legacyBaseConditionIds"] = []
    else:
        _check_string_list(legacy_ids, "worldState.legacyBaseConditionIds",
                           max_list_items)
    for key in world_state:
        if key not in {"facts", "phases", "knownEntityIds", "legacyBaseConditionIds"}:
            _reject_invalid_field(f"worldState.{key}", "unknown worldState field")

    travel = request["travel"]
    if not isinstance(travel, dict):
        _reject_invalid_field("travel", "must be a JSON object")
    if travel.get("profileId") not in PROFILE_IDS:
        _reject_invalid_value("travel.profileId",
                              f"must be one of {sorted(PROFILE_IDS)!r}")
    activated = travel.get("activatedGraceIds")
    if activated is None:
        travel["activatedGraceIds"] = activated = []
    _check_string_list(activated, "travel.activatedGraceIds", max_list_items)
    simulate = travel.get("simulateAllGraces")
    if simulate is None:
        travel["simulateAllGraces"] = simulate = False
    if not isinstance(simulate, bool):
        _reject_invalid_value("travel.simulateAllGraces", "must be a boolean")
    for key in travel:
        if key not in {"profileId", "activatedGraceIds", "simulateAllGraces"}:
            _reject_invalid_field(f"travel.{key}", "unknown travel field")

    return request


def validate_request_mapping(
    request: dict[str, Any],
    *,
    max_list_items: int = DEFAULT_MAX_LIST_ITEMS,
) -> dict[str, Any]:
    """Validate a decoded mapping using the same field rules as serialized requests.
    已解码的映射沿用原始请求的字段校验规则。
    """
    if not isinstance(request, dict):
        _reject_invalid_field(None, "request must be a JSON object")
    return _normalise_request_object(request, max_list_items)


def parse_request_mapping_or_bytes(
    body: Any,
    *,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_list_items: int = DEFAULT_MAX_LIST_ITEMS,
) -> dict[str, Any]:
    """Dispatch mappings, text and bytes to one request normalizer.
    映射、文本和字节输入共用同一套请求规范化规则。
    """
    if isinstance(body, dict):
        return validate_request_mapping(body, max_list_items=max_list_items)
    if isinstance(body, str):
        try:
            raw = body.encode("utf-8")
        except UnicodeEncodeError as exc:
            _reject(400, ERROR_MALFORMED_JSON, None,
                    f"request body is not encodable as UTF-8: {exc}")
    elif isinstance(body, (bytes, bytearray)):
        raw = body
    else:
        _reject_invalid_field(
            None,
            f"request body must be a dict, bytes or str, got {type(body).__name__}")
    return parse_request(raw, max_bytes=max_bytes, max_list_items=max_list_items)


def validate_response_envelope(response: dict[str, Any]) -> list[str]:
    """Return all violations found in a planned response.
    列出路线响应中违反格式约定的各处问题。
    """
    problems: list[str] = []
    if not isinstance(response, dict):
        return ["response must be a JSON object"]

    status = response.get("status")
    if status not in TOP_LEVEL_STATUS:
        problems.append(f"unknown top-level status: {status!r}")

    navigation = response.get("navigation")
    acquisition = response.get("acquisition")

    nav_state: str | None = None
    if not isinstance(navigation, dict):
        problems.append("navigation must be a JSON object")
    else:
        nav_state = navigation.get("state")
        if nav_state not in NAVIGATION_STATES:
            problems.append(f"unknown navigation.state: {nav_state!r}")
    acq_state: str | None = None
    if not isinstance(acquisition, dict):
        problems.append("acquisition must be a JSON object")
    else:
        acq_state = acquisition.get("state")
        if acq_state not in ACQUISITION_STATES:
            problems.append(f"unknown acquisition.state: {acq_state!r}")

    explanation = response.get("explanation")
    if not isinstance(explanation, dict):
        problems.append("explanation must be a JSON object")
    else:
        category = explanation.get("category")
        if category not in EXPLANATION_CATEGORIES:
            problems.append(f"unknown explanation.category: {category!r}")
        if not isinstance(explanation.get("items"), list):
            problems.append("explanation.items must be a list")

    # Terminal errors bypass the navigation and acquisition status table.
    # 终止错误有独立状态，跳过导航和获取状态的映射表。
    if status in {"budget_exceeded", "revoked"}:
        return problems
    if nav_state == "reachable" and isinstance(acquisition, dict) and acq_state is not None:
        expected = STATUS_MAPPING.get(("reachable", acq_state))
        if expected is not None and status != expected:
            problems.append(
                f"status mapping violation: navigation=reachable + "
                f"acquisition={acq_state!r} must map to {expected!r}, got {status!r}")
    elif nav_state in {"unreachable", "unknown", "not_evaluated"}:
        expected = STATUS_MAPPING.get((nav_state, None))
        if expected is not None and status != expected:
            problems.append(
                f"status mapping violation: navigation={nav_state!r} must map to "
                f"{expected!r}, got {status!r}")

    return problems

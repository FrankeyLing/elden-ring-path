"""Request/response contract for the formal routing service (契约 §2).

Pure standard library.  Every rejection is expressed by raising
:class:`RouteRequestError` at the earliest possible point (fail-fast, no
silently defaulted input), so a malformed request can never reach the
planner as a half-validated object.
"""
from __future__ import annotations

import json
import math
from typing import Any

# ---------------------------------------------------------------------------
# Versioned schemas
# ---------------------------------------------------------------------------

REQUEST_SCHEMA = "formal-route-request@1"
RESPONSE_SCHEMA = "formal-route-response@1"

# ---------------------------------------------------------------------------
# Error codes.  Transport/format-level codes (400 class) plus the
# request-level codes retained for historical records.
# 历史请求保留原有错误编号。
# ---------------------------------------------------------------------------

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

# ---------------------------------------------------------------------------
# Enumerated states of the response envelope (契约 §2.2).
# ---------------------------------------------------------------------------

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

# Top-level ``status`` of a successful (HTTP 200) response.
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

# (navigation.state, acquisition.state) -> top-level status (契约 §2.2 映射).
# ``None`` on the acquisition side means the mapping ignores that state
# (node targets and not-evaluated navigation).
STATUS_MAPPING: dict[tuple[str, str | None], str] = {
    ("reachable", "satisfied"): "ok",
    ("reachable", "unsatisfied"): "acquisition_blocked",
    ("reachable", "unknown"): "acquisition_unknown",
    ("reachable", "consumed"): "acquisition_consumed",
    ("unreachable", None): "unreachable",
    ("unknown", None): "unknown",
    ("not_evaluated", None): "not_evaluated",
}

# ---------------------------------------------------------------------------
# Preference weights and travel profiles (契约 §2.1 / §4).
# ---------------------------------------------------------------------------

PREFERENCE_WEIGHTS: dict[str, float] = {
    "balanced": 2.0,
    "fast": 0.35,
    "safe": 5.5,
}

PROFILE_IDS: frozenset[str] = frozenset({"physical_no_fast_travel", "normal_fast_travel"})

# ---------------------------------------------------------------------------
# Hard transport limits (契约 §2.1).
# ---------------------------------------------------------------------------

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
    """One rejected formal-route request.

    ``status_code`` is the HTTP status the server must answer with,
    ``error_code`` is one of the contract error codes and ``field`` names the
    offending request field (dot path) when one exists.
    """

    def __init__(self, status_code: int, error_code: str, field: str | None = None, message: str = ""):
        self.status_code = int(status_code)
        self.error_code = str(error_code)
        self.field = field
        self.message = str(message)
        super().__init__(
            f"[{self.status_code}/{self.error_code}] field={field!r} {message}".rstrip()
        )


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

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
    """object_pairs_hook that refuses repeated keys instead of last-write-wins."""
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


# ---------------------------------------------------------------------------
# Request parsing (契约 §2.1)
# ---------------------------------------------------------------------------

def parse_request(
    raw_bytes: bytes,
    *,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_list_items: int = DEFAULT_MAX_LIST_ITEMS,
) -> dict[str, Any]:
    """Validate and normalize one ``formal-route-request@1`` body.

    Transport concerns (size, encoding, JSON syntax, repeated object keys)
    are handled here; everything after decoding is delegated to
    :func:`_normalise_request_object`, which :func:`validate_request_mapping`
    shares, so the bytes path and the mapping path cannot drift apart.

    Returns the normalized request dict (missing optional world-state keys
    filled with their contracted defaults).  Raises :class:`RouteRequestError`
    on every contract violation.
    """
    # -- transport layer: size ------------------------------------------------
    if not isinstance(raw_bytes, (bytes, bytearray)):
        _reject_invalid_field(None, "request body must be bytes")
    if len(raw_bytes) > max_bytes:
        _reject(413, ERROR_OVERSIZED_REQUEST, None,
                f"request body exceeds {max_bytes} bytes")
    if not raw_bytes:
        _reject(400, ERROR_MALFORMED_JSON, None, "request body is empty")

    # -- transport layer: JSON + duplicate keys ------------------------------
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
    """Validate and normalize one already-decoded request object.

    Shared by :func:`parse_request` (after decoding bytes) and
    :func:`validate_request_mapping` (given a mapping directly), so both
    entry points accept, reject and normalize identically.

    Normalization is applied in place to ``request`` -- and to the nested
    ``worldState`` / ``travel`` objects -- and the same dict is returned.
    """
    # -- schema ---------------------------------------------------------------
    if request.get("schema") != REQUEST_SCHEMA:
        _reject(400, ERROR_INVALID_SCHEMA, "schema",
                f"must be {REQUEST_SCHEMA!r}, got {request.get('schema')!r}")

    # -- unknown top-level fields ---------------------------------------------
    known_fields = {"schema", *_REQUIRED_TOP_LEVEL_FIELDS}
    for key in request:
        if key not in known_fields:
            _reject_invalid_field(str(key), "unknown top-level field")

    # -- required top-level fields ---------------------------------------------
    for name in _REQUIRED_TOP_LEVEL_FIELDS:
        if name not in request:
            _reject_invalid_field(name, "required field is missing")

    # -- scalar required fields -------------------------------------------------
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

    # -- target shape ------------------------------------------------------------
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

    # -- worldState ----------------------------------------------------------------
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
    # knownEntityIds (开发文档 7.2): an absent key and an explicit ``null`` both
    # mean "the set of entities the player owns is unknown", while ``[]`` is a
    # confirmed empty set.  The two must never be conflated, so:
    #   * absent key  -> left unwritten (callers read ``.get(...)`` -> None);
    #   * explicit null -> accepted and preserved verbatim as ``None``, never
    #     rewritten to ``[]``;
    #   * ``[]`` -> preserved as a confirmed empty list;
    #   * ``list[str]`` -> every item a string, at most ``max_list_items``;
    #   * anything else (number, string, bool, object) -> 400 invalid_value.
    if "knownEntityIds" in world_state:
        known_ids = world_state["knownEntityIds"]
        if known_ids is not None:
            _check_string_list(known_ids, "worldState.knownEntityIds", max_list_items)
    # legacyBaseConditionIds: absence and explicit ``null`` both mean "no legacy
    # base conditions" and normalize to an empty list (unchanged behaviour).
    legacy_ids = world_state.get("legacyBaseConditionIds")
    if legacy_ids is None:
        world_state["legacyBaseConditionIds"] = []
    else:
        _check_string_list(legacy_ids, "worldState.legacyBaseConditionIds",
                           max_list_items)
    for key in world_state:
        if key not in {"facts", "phases", "knownEntityIds", "legacyBaseConditionIds"}:
            _reject_invalid_field(f"worldState.{key}", "unknown worldState field")

    # -- travel -----------------------------------------------------------------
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
    """Validate and normalize an already-decoded request mapping.

    Same contract as :func:`parse_request` minus the transport layer: the
    caller has already decoded the body (typical for in-process callers and
    tests that build the request dict directly), so there is nothing to check
    for size, JSON syntax or repeated keys.  Everything else -- schema,
    unknown/required top-level fields, target shape, ``worldState`` and
    ``travel`` normalization -- runs through the very same
    :func:`_normalise_request_object`, so this function and
    :func:`parse_request` accept, reject and normalize identically.

    Normalization happens in place: ``request`` itself (and its nested
    ``worldState`` / ``travel`` objects) is completed with the contracted
    defaults, and the same object is returned.  Raises
    :class:`RouteRequestError` on every contract violation, with the same
    ``status_code`` / ``error_code`` / ``field`` as the bytes path.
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
    """Validate and normalize a request supplied as mapping, bytes or text.

    Convenience dispatcher for callers that may hold either form (notably the
    routing service, which receives dicts from tests and bytes from the HTTP
    server):

    * ``dict`` -> :func:`validate_request_mapping`;
    * ``bytes`` / ``bytearray`` -> :func:`parse_request`;
    * ``str`` -> encoded as UTF-8, then :func:`parse_request`;
    * anything else -> ``400 invalid_field``.

    All four routes converge on :func:`_normalise_request_object`, so a request
    expressed as a dict, as its JSON bytes or as its JSON text yields the very
    same normalized result.  Raises :class:`RouteRequestError` on every
    contract violation.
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


# ---------------------------------------------------------------------------
# Response envelope check (契约 §2.2)
# ---------------------------------------------------------------------------

def validate_response_envelope(response: dict[str, Any]) -> list[str]:
    """Check one planned response against the §2.2 envelope.

    Returns a list of contract-violation descriptions; an empty list means the
    envelope is consistent.  Never raises.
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

    # status-mapping consistency.  The explicit terminal statuses that are not
    # derived from navigation/acquisition (budget_exceeded, revoked) skip this
    # check; every other status must equal the mapping of its own sub-states.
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

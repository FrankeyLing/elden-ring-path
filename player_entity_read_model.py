"""Build and inspect historical acquisition records.
生成和核对历史获取记录。
"""
from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from typing import Any

SCHEMA = "elden-ring-player-entity-read-model@8"
DEFAULT_PATH = Path(__file__).resolve().parent / ".local-work" / "read-model" / "player-entity-read-model.sqlite3"
NGRAM_WIDTH = 2

# Bound the per-connection cache when reading wide endpoint records.
# 读取含多处领取点的记录时，限制每个连接的缓存大小。
SQLITE_PAGE_CACHE_KIB = -4000
RELATION_PAGE_DEFAULT = 50
ENDPOINT_PAGE_DEFAULT = 100

SCHEMA_SQL = """
PRAGMA foreign_keys=ON;
CREATE TABLE metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE entities (
    entity_id TEXT PRIMARY KEY,
    kind TEXT,
    category TEXT,
    name_json TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    sources_json TEXT NOT NULL,
    properties_json TEXT NOT NULL,
    topology_json TEXT NOT NULL,
    counts_json TEXT NOT NULL,
    reinforcement_outgoing_json TEXT NOT NULL,
    reinforcement_incoming_json TEXT NOT NULL,
    set_membership_json TEXT NOT NULL,
    occurrences_json TEXT NOT NULL,
    verification_states_json TEXT NOT NULL,
    acquisition_targets_json TEXT NOT NULL,
    members_json TEXT NOT NULL,
    shop_sales_json TEXT NOT NULL,
    source_json TEXT NOT NULL,
    -- Materialised at build time from properties_json.$.technicalNode.
    --
    -- The default (non-technical) entity search filters on
    -- `coalesce(json_extract(properties_json,'$.technicalNode'),0) != 1`, and that
    -- expression is evaluated for every row TWICE per page request - once for the
    -- COUNT and once for the ordered id walk. Both statements SCAN the wide 18-column
    -- table, so a fresh unfiltered page (the `?limit=1` coverage call the UI makes on
    -- page load) cost ~1.6-2.2 s. As a REAL column it can be indexed:
    --   COUNT(*)   837 ms -> 2.6 ms  (covering index)
    --   ordered ids 762 ms -> 2.1 ms  (partial index on the ORDER BY)
    --   page total 1599 ms -> 4.6 ms  (344x), deep offsets 5000 also ~2 ms.
    technical_node INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE entity_terms (
    entity_id TEXT NOT NULL REFERENCES entities(entity_id),
    term_norm TEXT NOT NULL,
    term_type TEXT NOT NULL,
    PRIMARY KEY(entity_id, term_norm, term_type)
);
CREATE TABLE entity_terms_ngram2 (
    ngram TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (ngram, entity_id)
);
CREATE TABLE entity_terms_char1 (
    char1 TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (char1, entity_id)
);
-- Preserve the installed generation's index layout.
-- 保留已安装版本的索引结构。
CREATE INDEX entities_category_lower_idx ON entities(lower(coalesce(category, '')));
CREATE INDEX entities_kind_lower_idx ON entities(lower(coalesce(kind, '')));
-- The family filter (`$.weaponFamily`) had the same defect and the same fix:
-- measured 963-1943 ms scanning versus 3.6 ms seeking, for identical rows.
CREATE INDEX entities_weapon_family_idx
    ON entities(lower(json_extract(properties_json, '$.weaponFamily')));
-- The COUNT for a default (non-technical) search is answered entirely by this index.
CREATE INDEX entities_technical_idx ON entities(technical_node);
CREATE INDEX entities_technical_name_idx
    ON entities(json_extract(name_json, '$.zh') COLLATE NOCASE, entity_id)
    WHERE technical_node != 1;
CREATE TABLE entity_aliases (
    alias_norm TEXT PRIMARY KEY,
    entity_id TEXT NOT NULL REFERENCES entities(entity_id),
    alias TEXT NOT NULL
);
CREATE TABLE relations (
    relation_id TEXT PRIMARY KEY,
    method TEXT,
    from_id TEXT,
    relation_json TEXT NOT NULL,
    condition_json TEXT
);
CREATE TABLE relation_variants (
    relation_id TEXT NOT NULL REFERENCES relations(relation_id),
    variant_index INTEGER NOT NULL,
    variant_hash TEXT NOT NULL,
    variant_json TEXT NOT NULL,
    merge_status TEXT NOT NULL,
    PRIMARY KEY(relation_id, variant_index)
);
CREATE TABLE relation_items (
    relation_id TEXT NOT NULL REFERENCES relations(relation_id),
    entity_id TEXT NOT NULL,
    item_index INTEGER NOT NULL,
    item_json TEXT NOT NULL,
    PRIMARY KEY(relation_id, item_index)
);
CREATE TABLE entity_relations (
    entity_id TEXT NOT NULL REFERENCES entities(entity_id),
    relation_id TEXT NOT NULL REFERENCES relations(relation_id),
    first_item_index INTEGER NOT NULL,
    PRIMARY KEY(entity_id, relation_id)
);
CREATE TABLE physical_instances (
    physical_instance_id TEXT PRIMARY KEY,
    physical_key_json TEXT NOT NULL,
    endpoint_json TEXT NOT NULL,
    map_id TEXT,
    position_json TEXT
);
CREATE TABLE relation_endpoints (
    relation_id TEXT NOT NULL REFERENCES relations(relation_id),
    endpoint_index INTEGER NOT NULL,
    physical_instance_id TEXT REFERENCES physical_instances(physical_instance_id),
    endpoint_json TEXT NOT NULL,
    PRIMARY KEY(relation_id, endpoint_index)
);
CREATE TABLE topology_bindings (
    relation_id TEXT NOT NULL,
    endpoint_index INTEGER NOT NULL,
    binding_json TEXT NOT NULL,
    PRIMARY KEY(relation_id, endpoint_index)
);
CREATE TABLE relation_evidence (
    relation_id TEXT NOT NULL REFERENCES relations(relation_id),
    evidence_index INTEGER NOT NULL,
    evidence_json TEXT NOT NULL,
    PRIMARY KEY(relation_id, evidence_index)
);
CREATE TABLE migration_audit (
    source_name TEXT NOT NULL,
    source_key TEXT NOT NULL,
    target_table TEXT NOT NULL,
    target_key TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT NOT NULL,
    PRIMARY KEY(source_name, source_key, target_table, target_key)
);
CREATE TABLE quarantine_records (
    source_name TEXT NOT NULL,
    source_key TEXT NOT NULL,
    scope TEXT NOT NULL,
    reason TEXT NOT NULL,
    detail TEXT NOT NULL,
    PRIMARY KEY(source_name, source_key, scope)
);
CREATE INDEX entity_terms_term_idx ON entity_terms(term_norm);
CREATE INDEX entity_terms_entity_idx ON entity_terms(entity_id);
CREATE INDEX entity_aliases_entity_idx ON entity_aliases(entity_id);
CREATE INDEX relation_items_entity_idx ON relation_items(entity_id, relation_id);
CREATE INDEX entity_relations_relation_idx ON entity_relations(relation_id, entity_id);
CREATE INDEX relation_variants_relation_idx ON relation_variants(relation_id, variant_index);
CREATE INDEX quarantine_scope_idx ON quarantine_records(scope, source_name);
CREATE INDEX relation_endpoints_physical_idx ON relation_endpoints(physical_instance_id);
CREATE INDEX relation_endpoints_map_idx ON relation_endpoints(relation_id, endpoint_index);
"""


def normalize_search(value: Any) -> str:
    text = re.sub(r"[“”'\"·・《》\s]", "", str(value or ""))
    text = text.translate(str.maketrans("０１２３４５６７８９", "0123456789"))
    return text.replace("＋", "+").casefold()


def json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _json(value: str | None, fallback: Any) -> Any:
    if not value:
        return fallback
    return json.loads(value)


def connect_read_only(path: Path = DEFAULT_PATH) -> sqlite3.Connection:
    """Open the read model read-only.

    ``check_same_thread=False`` is deliberate.  The connection is a pure
    read-only view of one immutable generation, but the development server
    serves each request on its own thread, so the default per-thread affinity
    turned a shared pooled connection into "SQLite objects created in a thread
    can only be used in that same thread" errors under concurrency.

    Safety: the connection is only ever used for SELECT statements (the URI is
    ``mode=ro`` and ``query_only`` is ON), and callers that share one connection
    across threads must hold that connection's lock while querying.  The server
    keeps one ``threading.Lock`` per pooled connection and holds it for the
    duration of each query, so a connection is never entered concurrently.
    """
    connection = sqlite3.connect(
        f"file:{path.resolve()}?mode=ro", uri=True, timeout=5, check_same_thread=False
    )
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA query_only=ON")
    connection.execute(f"PRAGMA cache_size={SQLITE_PAGE_CACHE_KIB}")
    return connection


def resolve_entity_id(connection: sqlite3.Connection, requested_id: str) -> str | None:
    row = connection.execute(
        "SELECT entity_id FROM entities WHERE entity_id = ?", (requested_id,)
    ).fetchone()
    if row:
        return str(row[0])
    row = connection.execute(
        "SELECT entity_id FROM entity_aliases WHERE alias_norm = ?",
        (normalize_search(requested_id),),
    ).fetchone()
    return str(row[0]) if row else None


_FILE_ALIAS = re.compile(r"(?:^[a-z][a-z0-9+.-]*://|^[a-z]:[\\/]|^(?:\.{0,2}/|\\\\)|\.(?:dcx|hkx|jsonl?|sqlite3|py)$)", re.I)


def player_aliases(aliases):
    """Keep names, excluding filenames and source addresses from the player index.
    玩家索引只收录名称，排除文件名和来源地址。
    """
    return [value for value in aliases if isinstance(value, str) and value.strip()
            and not _FILE_ALIAS.search(value.strip())]


def _entity_from_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["entity_id"],
        "kind": row["kind"],
        "category": row["category"],
        "name": _json(row["name_json"], {}),
        "aliases": player_aliases(_json(row["aliases_json"], [])),
        "sources": _json(row["sources_json"], []),
        "properties": _json(row["properties_json"], {}),
        "topology": _json(row["topology_json"], {}),
        "counts": _json(row["counts_json"], {}),
        "reinforcementOutgoing": _json(row["reinforcement_outgoing_json"], []),
        "reinforcementIncoming": _json(row["reinforcement_incoming_json"], []),
        "setMembership": _json(row["set_membership_json"], []),
        "occurrences": _json(row["occurrences_json"], []),
        "verificationStates": _json(row["verification_states_json"], []),
        "acquisitionTargets": _json(row["acquisition_targets_json"], []),
        "members": _json(row["members_json"], []),
        "shopSales": _json(row["shop_sales_json"], []),
    }


def _relation_endpoint_totals(connection: sqlite3.Connection, relation_ids: list[str]) -> dict[str, int]:
    """Endpoint totals for many relations in one grouped statement each.

    The previous per-relation ``COUNT(*)`` issued one statement per relation on
    the page (51 statements for a 50-relation page), which dominated wall time
    on the mounted workspace.  Chunking keeps each statement within SQLite's
    variable limit even when a caller asks for a very large relation page.
    """
    totals: dict[str, int] = {}
    # chunk=900 (below SQLite's 999-parameter default) measured much cheaper
    # than 500 on the maximum page: 55 ms versus 303 ms for the same 4162 rows.
    for start in range(0, len(relation_ids), 900):
        chunk = relation_ids[start:start + 900]
        placeholders = ",".join("?" for _ in chunk)
        rows = connection.execute(
            "SELECT relation_id, COUNT(*) FROM relation_endpoints "
            f"WHERE relation_id IN ({placeholders}) GROUP BY relation_id",
            chunk,
        ).fetchall()
        for relation_id, count in rows:
            totals[str(relation_id)] = int(count)
    return totals


def _relation_endpoints_map(
    connection: sqlite3.Connection,
    relation_ids: list[str],
    endpoint_page: int,
    endpoint_limit: int,
) -> dict[str, list[sqlite3.Row]]:
    """Fetch one endpoint page for many relations in a bounded number of statements.

    Each relation is fetched by its own ``relation_id`` seek on the
    ``(relation_id, endpoint_index)`` covering index, then the per-relation
    pages are concatenated with ``UNION ALL``.  Measured on this workspace this
    stays flat for small relations and is dramatically faster than a window
    function or a scan-plus-filter for relations holding thousands of endpoints,
    because those plans must read every endpoint of every relation on the page.

    The chunk size is bounded so a very large ``relation_limit`` cannot build a
    statement with an unbounded number of branches.  Measured on the maximum
    allowed page (4169 relations / 10000 endpoints, 10670 rows): 20 branches per
    statement cost 4.5 s, while 100 branches cost 3.0 s for byte-identical rows.
    The branch count is therefore 100 with a matching bound on the bound-parameter
    count (SQLite's default limit is 999 parameters, and each branch uses 4).
    """
    if not relation_ids:
        return {}
    offset = (endpoint_page - 1) * endpoint_limit
    windows: dict[str, list[sqlite3.Row]] = {relation_id: [] for relation_id in relation_ids}
    branches_per_chunk = 100
    for start in range(0, len(relation_ids), branches_per_chunk):
        chunk = relation_ids[start:start + branches_per_chunk]
        parts: list[str] = []
        params: list[Any] = []
        for relation_id in chunk:
            parts.append(
                "SELECT ? AS relation_id, endpoint_index, physical_instance_id, endpoint_json FROM ("
                "  SELECT endpoint_index, physical_instance_id, endpoint_json FROM relation_endpoints "
                "  WHERE relation_id = ? ORDER BY endpoint_index LIMIT ? OFFSET ?)"
            )
            params.extend([relation_id, relation_id, endpoint_limit, offset])
        rows = connection.execute(" UNION ALL ".join(parts), params).fetchall()
        for row in rows:
            windows[str(row["relation_id"])].append(row)
    return windows


def _relation_from_row(
    connection: sqlite3.Connection,
    row: sqlite3.Row,
    endpoint_page: int,
    endpoint_limit: int,
    *,
    endpoint_total: int | None = None,
    endpoint_rows: list[sqlite3.Row] | None = None,
) -> dict[str, Any]:
    """Materialize one relation, optionally from pre-fetched page data.

    When ``endpoint_total``/``endpoint_rows`` are supplied by
    :func:`load_entity`'s batched path the per-relation statements are skipped;
    the produced mapping is byte-identical to the self-contained path.
    """
    relation = _json(row["relation_json"], {})
    recipe = relation.get("craftRecipe")
    if isinstance(recipe, dict):
        # Players need the ingredients and unlock conditions, not the build machine's records.
        # 玩家需要材料和解锁条件，原始文件记录留在制作端。
        recipe.pop("ingredientSource", None)
        recipe.pop("unlockSource", None)
    if endpoint_total is None:
        endpoint_total = int(connection.execute(
            "SELECT COUNT(*) FROM relation_endpoints WHERE relation_id = ?",
            (row["relation_id"],),
        ).fetchone()[0])
    total = endpoint_total
    offset = (endpoint_page - 1) * endpoint_limit
    if endpoint_rows is None:
        endpoint_rows = connection.execute(
            "SELECT endpoint_index, physical_instance_id, endpoint_json FROM relation_endpoints "
            "WHERE relation_id = ? ORDER BY endpoint_index LIMIT ? OFFSET ?",
            (row["relation_id"], endpoint_limit, offset),
        ).fetchall()
    relation["endpointInstances"] = []
    for endpoint in endpoint_rows:
        value = _json(endpoint["endpoint_json"], {})
        if isinstance(value, dict) and endpoint["physical_instance_id"]:
            value.setdefault("physicalInstanceId", endpoint["physical_instance_id"])
        if isinstance(value, dict):
            value.setdefault("endpointIndex", int(endpoint["endpoint_index"]))
        relation["endpointInstances"].append(value)
    if "topologyBinding" not in relation:
        # The legacy projection exposed the aggregate binding on the relation
        # while the normative registry stores the binding at each physical
        # endpoint.  Reconstruct the compatibility field from the first exact
        # endpoint binding without inventing a new topology edge.
        for endpoint in relation["endpointInstances"]:
            if isinstance(endpoint, dict) and endpoint.get("topologyBinding") is not None:
                relation["topologyBinding"] = endpoint["topologyBinding"]
                break
    binding = relation.get("topologyBinding")
    if isinstance(binding, dict) and "endpointInstanceCount" in binding:
        # The embedded projection count was captured upstream and can disagree
        # with this database: 3534 relations here advertise a count that does
        # not match their own ``relation_endpoints`` rows (e.g. Mushroom
        # ``pickup-lot31000000`` claims 2 while exactly 1 endpoint exists).  A
        # consumer cannot tell a stale number from a real one, so the
        # authoritative table count replaces it.  Real binding fields — status,
        # routeNodeIds, semanticNodeIds, map ids — are left untouched, so no
        # relation is promoted to a route it has not actually proven.
        binding["endpointInstanceCount"] = total
    relation["endpointPagination"] = {
        "page": endpoint_page,
        "pageSize": endpoint_limit,
        "total": total,
        "hasNext": offset + len(endpoint_rows) < total,
        "nextPage": endpoint_page + 1 if offset + len(endpoint_rows) < total else None,
    }
    return relation


def load_entity(
    connection: sqlite3.Connection,
    requested_id: str,
    *,
    relation_page: int = 1,
    relation_limit: int = RELATION_PAGE_DEFAULT,
    endpoint_page: int = 1,
    endpoint_limit: int = ENDPOINT_PAGE_DEFAULT,
) -> tuple[dict[str, Any] | None, str | None, dict[str, Any]]:
    canonical_id = resolve_entity_id(connection, requested_id)
    if canonical_id is None:
        return None, None, {"page": relation_page, "pageSize": relation_limit, "total": 0, "hasNext": False, "nextPage": None}
    row = connection.execute("SELECT * FROM entities WHERE entity_id = ?", (canonical_id,)).fetchone()
    if row is None:
        return None, canonical_id, {"page": relation_page, "pageSize": relation_limit, "total": 0, "hasNext": False, "nextPage": None}
    entity = _entity_from_row(row)
    total = int(connection.execute(
        "SELECT COUNT(*) FROM entity_relations WHERE entity_id = ?", (canonical_id,)
    ).fetchone()[0])
    offset = (relation_page - 1) * relation_limit
    # Fetch the page's relation ids first, then the relation rows by those ids.
    # The JOIN form planned a temp B-tree over the join and measured 2553 ms at
    # the maximum page, while fetching by explicit id chunks measured 1940 ms for
    # the same rows; ordering stays by relation_id so page order is unchanged.
    relation_ids_page = [
        str(row[0]) for row in connection.execute(
            "SELECT relation_id FROM entity_relations WHERE entity_id = ? "
            "ORDER BY relation_id LIMIT ? OFFSET ?",
            (canonical_id, relation_limit, offset),
        ).fetchall()
    ]
    relation_rows = []
    for start in range(0, len(relation_ids_page), 900):
        chunk = relation_ids_page[start:start + 900]
        placeholders = ",".join("?" for _ in chunk)
        fetched = {
            str(row["relation_id"]): row
            for row in connection.execute(
                "SELECT * FROM relations WHERE relation_id IN (" + placeholders + ")",
                chunk,
            ).fetchall()
        }
        relation_rows.extend(
            fetched[relation_id] for relation_id in chunk if relation_id in fetched)
    entity["acquisitions"] = []
    # Batched endpoint reads: one grouped COUNT plus one windowed page statement
    # for the whole relation page instead of two statements per relation.
    relation_ids = [str(relation["relation_id"]) for relation in relation_rows]
    endpoint_totals = _relation_endpoint_totals(connection, relation_ids)
    endpoint_pages = _relation_endpoints_map(connection, relation_ids, endpoint_page, endpoint_limit)
    for relation in relation_rows:
        relation_id = str(relation["relation_id"])
        entity["acquisitions"].append(_relation_from_row(
            connection,
            relation,
            endpoint_page,
            endpoint_limit,
            endpoint_total=endpoint_totals.get(relation_id, 0),
            endpoint_rows=endpoint_pages.get(relation_id, []),
        ))
    pagination = {
        "page": relation_page,
        "pageSize": relation_limit,
        "total": total,
        "hasNext": offset + len(relation_rows) < total,
        "nextPage": relation_page + 1 if offset + len(relation_rows) < total else None,
    }
    entity["acquisitionPagination"] = pagination
    return entity, canonical_id, pagination

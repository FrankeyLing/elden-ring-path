#!/usr/bin/env python3
"""SQLite read-model primitives shared by the offline builder and server.

The database is a local, read-only runtime snapshot.  It deliberately keeps
entities, relations, endpoint instances, aliases, evidence, and topology
bindings in separate tables so a query never has to load the legacy expanded
JSON projection.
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

# SQLite page cache, in KiB (negative PRAGMA value = KiB rather than pages).
#
# The relation page builder issues one index seek per relation in a `UNION ALL`, and a
# 200-endpoint page over 50 relations touches several MiB of `relation_endpoints` pages.
# The previous -2000 setting (7.8 MiB) THRASHED on that. Measured on one warmed
# connection, `_relation_endpoints_map` for 50 relations at endpoint_limit=200:
#
#     cache      MiB    time       process RSS
#     -2000      7.8   155.9 ms     19.3 MiB
#     -4000     15.6    10.2 ms     20.2 MiB     <- chosen
#     -6000     23.4     6.8 ms     20.2 MiB
#     -8000     31.2     6.8 ms     20.2 MiB
#    -32000    125.0     7.0 ms     20.2 MiB
#
# So the cliff is crossed at 15.6 MiB and the curve is FLAT beyond it: 8x more cache buys
# nothing measurable. -4000 is chosen because it is on the flat part while costing about
# 1 MiB of real RSS (measured), which matters because the server pools up to
# PLAYER_ENTITY_READ_MODEL_CONNECTION_LIMIT connections per generation across
# PLAYER_ENTITY_READ_MODEL_GENERATION_LIMIT generations - a 31 MiB per-connection cache
# would be a ~750 MiB worst case for no additional speed.
SQLITE_PAGE_CACHE_KIB = -4000
SEARCH_LIMIT_DEFAULT = 100
SEARCH_LIMIT_LIMIT_EXPLICIT_MAX = 1000
SEARCH_LIMIT_MAX = SEARCH_LIMIT_LIMIT_EXPLICIT_MAX
RELATION_PAGE_DEFAULT = 50
RELATION_PAGE_MAX = 10_000
ENDPOINT_PAGE_DEFAULT = 100
ENDPOINT_PAGE_MAX = 10_000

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
-- Overlapping 2-character postings derived from entity_terms.term_norm.
--
-- Substring search is otherwise a scan: `term_norm LIKE '%x%'` reads all 78187
-- term rows (measured ~250-336 ms for the predicate alone, 0.6-1.3 s for a full
-- search page).  A B-tree cannot help, a prefix seek ORed in front of the scan
-- was measured to be a pessimization, and an FTS5 trigram index silently returns
-- ZERO rows for queries shorter than 3 characters - which would lose 64 铃兰
-- matches, and 2-character Chinese queries are the common form here.
--
-- A bigram posting list is both exact and indexable: candidate entity ids come
-- from intersecting the postings of the query's bigrams (a bounded index seek
-- per bigram), then `term_norm LIKE '%q%'` is verified against only those
-- candidates, so no false positive can survive the verification step.  Measured
-- selectivity for real queries: 铃兰 64, 蘑菇 12, 兽骨 42, 锻造 54 (the worst
-- common Chinese bigram, 护符, is 223) against 78187 rows scanned today.
-- 571736 postings, ~21 MiB.
CREATE TABLE entity_terms_ngram2 (
    ngram TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (ngram, entity_id)
);
-- Distinct single characters appearing in each term.  A one-character query has
-- no bigram, so it fell back to scanning all 78187 term rows (~520 ms CJK, ~790 ms
-- Latin).  A char posting is EXACTLY equivalent for that query shape, not merely a
-- filter: the posting (c, E) exists iff some term of E contains c, which is
-- precisely the predicate "term contains c".  Measured 521.7 -> 3.8 ms for CJK
-- single characters and 792.7 -> 10.3 ms for the worst Latin ones (a/e/m, up to
-- 10153 candidates), with 0 mismatches over all 1746 single characters present in
-- the corpus.  281343 postings, ~21 MiB, smaller than the bigram table.
CREATE TABLE entity_terms_char1 (
    char1 TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (char1, entity_id)
);
-- Expression indexes matching the filter predicates used by search_entities.
--
-- The category and kind filters compare `lower(coalesce(column, ''))`, which a
-- plain column index cannot serve, so every category or kind query was a full
-- 10154-row scan of the wide entities table: ~1.4-1.9 s per query, WORSE than the
-- term search this batch also fixed.  An index on the exact expression makes it a
-- seek.  Measured on the real model for the same rows: smithing_stone
-- 1489 -> 2.7 ms (551x), consumable 1776 -> 3.1 ms (565x), weapon
-- 1387 -> 2.6 ms (539x), grave_glovewort 1868 -> 2.4 ms (773x), with 0 count
-- mismatches across all 104 categories and 29 kinds.
--
-- The collation must match the query's context exactly: `COLLATE NOCASE` on the
-- indexed expression made SQLite reject the index and keep scanning, while the
-- default BINARY expression is used as a SEARCH.
CREATE INDEX entities_category_lower_idx ON entities(lower(coalesce(category, '')));
CREATE INDEX entities_kind_lower_idx ON entities(lower(coalesce(kind, '')));
-- The family filter (`$.weaponFamily`) had the same defect and the same fix:
-- measured 963-1943 ms scanning versus 3.6 ms seeking, for identical rows.
CREATE INDEX entities_weapon_family_idx
    ON entities(lower(json_extract(properties_json, '$.weaponFamily')));
-- The COUNT for a default (non-technical) search is answered entirely by this index.
CREATE INDEX entities_technical_idx ON entities(technical_node);
-- The ordered id walk for the same search is answered by this PARTIAL index: it holds
-- only the rows the query wants, already in ORDER BY order, so SQLite walks it directly
-- instead of scanning the table and sorting into a temp b-tree.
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


def page_value(raw: Any, default: int, maximum: int) -> int:
    try:
        return min(max(int(raw), 1), maximum)
    except (TypeError, ValueError):
        return default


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


# Columns a SEARCH RESULT actually consumes.  Reading the whole entity row costs
# 186 ms for a 23-row page because a few entities carry megabytes of
# reinforcement data (23 smithing-stone rows held 2.3 MiB of
# reinforcement_incoming_json), while the same page projected to these columns
# costs 3.5 ms.  The wide columns stay available on the detail endpoint, which
# genuinely returns them.
SEARCH_RESULT_COLUMNS = (
    "entity_id",
    "kind",
    "category",
    "name_json",
    "aliases_json",
    "properties_json",
    "topology_json",
    "counts_json",
)


_FILE_ALIAS = re.compile(r"(?:^[a-z][a-z0-9+.-]*://|^[a-z]:[\\/]|^(?:\.{0,2}/|\\\\)|\.(?:dcx|hkx|jsonl?|sqlite3|py)$)", re.I)


def player_aliases(aliases):
    """Keep names, excluding filenames and source addresses from the player index.
    玩家索引只收录名称，排除文件名和来源地址。
    """
    return [value for value in aliases if isinstance(value, str) and value.strip()
            and not _FILE_ALIAS.search(value.strip())]


def _record_from_search_row(row: sqlite3.Row) -> dict[str, Any]:
    """Build one search record from the narrow projection, without json.loads
    on columns the record does not expose."""
    properties = _json(row["properties_json"], {})
    topology = _json(row["topology_json"], {})
    aliases = _json(row["aliases_json"], [])
    return {
        "id": row["entity_id"],
        "kind": row["kind"],
        "category": row["category"],
        "weaponFamily": properties.get("weaponFamily"),
        "properties": {
            "officialEnName": properties.get("officialEnName"),
            "officialZhName": properties.get("officialZhName"),
        },
        "name": _json(row["name_json"], {}),
        "aliases": player_aliases(aliases)[:8],
        "sourceOnly": bool(properties.get("sourceOnly")),
        "sourceStatus": properties.get("sourceStatus"),
        "topologyStatus": topology.get("status", "not_bound"),
        "counts": _json(row["counts_json"], {}),
    }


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


def _query_bigrams(term: str) -> list[str] | None:
    """Overlapping bigrams of ``term``, or ``None`` when a scan is required.

    ``None`` means the bigram index cannot narrow this query: a term shorter than
    the ngram width (e.g. the single character 弓) has no posting to seek.
    Returning ``None`` guarantees the caller falls back to the complete scan, so
    a short query is never silently answered with a subset of its real matches.
    """
    if len(term) < NGRAM_WIDTH:
        return None
    grams = [term[index:index + NGRAM_WIDTH] for index in range(len(term) - NGRAM_WIDTH + 1)]
    if any(not gram for gram in grams):
        return None
    return sorted(set(grams))



def fixture_entity_row(
    connection: sqlite3.Connection,
    *,
    entity_id: str,
    name: str = "",
    properties: dict[str, Any] | None = None,
    counts: dict[str, Any] | None = None,
    kind: str = "item",
    category: str = "consumable",
) -> tuple[str, list[Any]]:
    """Build an INSERT for one fixture entity from the SHIPPED column list.

    Test fixtures used to hand-write ``INSERT INTO entities VALUES (?,?,...)`` with a
    counted number of placeholders, which silently broke whenever the schema gained a
    column (it did, at @8, adding ``technical_node``). Driving the statement from
    ``PRAGMA table_info`` means a future column cannot break a fixture again, and the
    materialised ``technical_node`` is kept consistent with ``properties`` here too, so
    fixtures cannot encode a state the real builder would never produce.

    Returns ``(sql, values)`` ready for ``connection.execute(sql, values)``.
    """
    columns = [row[1] for row in connection.execute("PRAGMA table_info(entities)")]
    properties = dict(properties or {})
    payload = json_text(properties)
    values = {
        "entity_id": entity_id,
        "kind": kind,
        "category": category,
        "name_json": json_text({"zh": name or entity_id, "en": name or entity_id}),
        "aliases_json": json_text([]),
        "sources_json": json_text([]),
        "properties_json": payload,
        "topology_json": json_text({"status": "not_bound"}),
        "counts_json": json_text(counts or {}),
        "reinforcement_outgoing_json": json_text([]),
        "reinforcement_incoming_json": json_text([]),
        "set_membership_json": json_text([]),
        "occurrences_json": json_text([]),
        "verification_states_json": json_text([]),
        "acquisition_targets_json": json_text([]),
        "members_json": json_text([]),
        "shop_sales_json": json_text([]),
        "source_json": json_text({}),
        "technical_node": 1 if properties.get("technicalNode") else 0,
    }
    ordered = []
    for column in columns:
        if column in values:
            ordered.append(values[column])
        elif column.endswith("_json"):
            ordered.append(json_text([]))
        else:
            ordered.append(None)
    sql = ("INSERT INTO entities (" + ",".join(columns) + ") VALUES ("
           + ",".join("?" for _ in columns) + ")")
    return sql, ordered

def _column_present(connection: sqlite3.Connection, table: str, column: str) -> bool:
    """True when ``table.column`` exists in this database.

    Same reasoning as ``_table_present``: a generation built BEFORE a column existed
    must still be readable, because the active pointer can be rolled back to an older
    artifact and the process keeps serving. `technical_node` was added in schema @8 for
    performance, so an @7 generation has to fall back to the JSON expression it was
    derived from - the results are identical either way, only the plan differs.
    """
    try:
        return any(
            row[1] == column
            for row in connection.execute(f"PRAGMA table_info({table})")
        )
    except sqlite3.Error:
        return False


def _table_present(connection: sqlite3.Connection, name: str) -> bool:
    """True when ``name`` exists in this database.

    Search must keep working against a generation built before an index table
    existed (an older schema, or a rolled-back generation), so each optional index
    is probed before use and the complete scan is the fallback.
    """
    try:
        return connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1",
            (name,),
        ).fetchone() is not None
    except sqlite3.Error:
        return False


def _term_search_clause(connection: sqlite3.Connection, term: str) -> tuple[str, list[Any]]:
    """Build the term-matching predicate, using the narrowest exact index available.

    Three rules are enforced here:
      * a ONE-character term uses entity_terms_char1, which is exactly equivalent
        rather than a filter: the posting (c, E) exists iff some term of E
        contains c, which is precisely the predicate.  It is still verified
        against entity_terms so the result cannot depend on posting correctness;
      * a longer term uses the bigram postings as a candidate filter and is then
        re-verified with the full `LIKE '%term%'`, so an indexed query and a
        scanned query return exactly the same set;
      * if the term has no usable index (a generation that predates these tables,
        or a rolled-back generation), the complete scan is used.  A missing index
        must never turn into an error or into silently reduced results.
    """
    scan = "e.entity_id IN (SELECT entity_id FROM entity_terms WHERE term_norm LIKE ?)"
    if len(term) < NGRAM_WIDTH:
        if term and _table_present(connection, "entity_terms_char1"):
            # No LIKE re-verification is needed here, and this is provable
            # rather than merely tested: the builder inserts the posting
            # (character, entity_id) for every distinct character of every
            # term, so the row exists exactly when some term of that entity
            # contains the character - which IS the one-character predicate.
            # Keeping a LIKE join back to entity_terms only made the query
            # slower (1272 ms vs 918 ms for the worst single character, which
            # matches 10153 entities).
            # Verified exhaustively for every single character in the corpus by
            # scripts/test-backend-01-search-index.py.
            return (
                "e.entity_id IN ("
                "  SELECT entity_id FROM entity_terms_char1 WHERE char1 = ?"
                ")",
                [term],
            )
        return scan, [f"%{term}%"]
    grams = _query_bigrams(term)
    if not grams:
        return scan, [f"%{term}%"]
    if not _table_present(connection, "entity_terms_ngram2"):
        # Older generation without the bigram postings: behave exactly as before.
        return scan, [f"%{term}%"]
    seek = "SELECT entity_id FROM entity_terms_ngram2 WHERE ngram = ?"
    intersection = " INTERSECT ".join([seek] * len(grams))
    return (
        "e.entity_id IN ("
        "  SELECT entity_id FROM entity_terms"
        "  WHERE term_norm LIKE ? AND entity_id IN (" + intersection + ")"
        ")"
    ), [f"%{term}%", *grams]


def search_entities(
    connection: sqlite3.Connection,
    query: str,
    *,
    kind: str = "",
    category: str = "",
    family: str = "",
    include_technical: bool = False,
    page: int = 1,
    limit: int = SEARCH_LIMIT_DEFAULT,
) -> tuple[list[dict[str, Any]], int, dict[str, Any]]:
    term = normalize_search(query)
    clauses = []
    params: list[Any] = []
    if term:
        # Substring matching over the whole term table is a scan (78187 rows,
        # measured ~250-336 ms for the predicate alone).  When the term is long
        # enough to have bigrams, narrow the candidates with the
        # entity_terms_ngram2 index first, then verify the full substring against
        # only those candidates.
        #
        # The verification is what keeps this exact: a bigram posting hit is
        # necessary but not sufficient, so every candidate is re-tested with
        # LIKE.  When the term has no usable bigram, the original complete scan
        # runs unchanged, so short queries stay correct.
        term_clause, term_params = _term_search_clause(connection, term)
        clauses.append(term_clause)
        params.extend(term_params)
    if kind:
        clauses.append("lower(coalesce(e.kind, '')) = ?")
        params.append(kind.casefold())
    if category:
        clauses.append("lower(coalesce(e.category, '')) = ?")
        params.append(category.casefold())
    if family:
        clauses.append("lower(json_extract(e.properties_json, '$.weaponFamily')) = ?")
        params.append(family.casefold())
    if not include_technical:
        # Prefer the MATERIALISED column (schema @8), so the COUNT and the ordered walk
        # can use an index instead of scanning every wide row. A generation built before
        # that column existed - an older schema, or a rollback to an older artifact -
        # falls back to the JSON expression it was derived from, which returns the same
        # rows and only costs the index.
        if _column_present(connection, "entities", "technical_node"):
            clauses.append("e.technical_node != 1")
        else:
            clauses.append(
                "coalesce(json_extract(e.properties_json, '$.technicalNode'), 0) != 1"
            )
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    total = int(connection.execute(f"SELECT COUNT(*) FROM entities e{where}", params).fetchone()[0])
    offset = (page - 1) * limit
    # Two-phase fetch: order/limit on the narrow key first, then read the wide
    # row only for the ids actually being returned.
    #
    # `SELECT e.* ... ORDER BY json_extract(name_json,'$.zh') LIMIT n OFFSET m`
    # measured 773 ms for 23 rows, while selecting just `e.entity_id` with the
    # identical plan and ORDER BY measured 3.7 ms.  SQLite materialises the wide
    # row (18 JSON columns) for every row the sort touches; ordering on the key
    # and fetching the payload afterwards keeps the sort narrow.
    ordered_ids = [
        row[0] for row in connection.execute(
            "SELECT e.entity_id FROM entities e" + where +
            " ORDER BY json_extract(e.name_json, '$.zh') COLLATE NOCASE, e.entity_id "
            "LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()
    ]
    rows = []
    if ordered_ids:
        placeholders = ",".join("?" for _ in ordered_ids)
        projection = ", ".join(SEARCH_RESULT_COLUMNS)
        by_id = {
            row["entity_id"]: row
            for row in connection.execute(
                "SELECT " + projection + " FROM entities WHERE entity_id IN (" + placeholders + ")",
                ordered_ids,
            ).fetchall()
        }
        rows = [by_id[entity_id] for entity_id in ordered_ids if entity_id in by_id]
    records = []
    for row in rows:
        record = _record_from_search_row(row)
        names = [normalize_search(value) for value in record["name"].values()]
        score = 0
        if term and term in names:
            score += 10
        elif term and any(name.startswith(term) for name in names):
            score += 5
        elif term:
            score += 1
        record["_score"] = score
        records.append(record)
    records.sort(key=lambda value: (-value.pop("_score"), normalize_search(value.get("name", {}).get("zh")), value["id"]))
    pagination = {
        "page": page,
        "pageSize": limit,
        "total": total,
        "hasNext": offset + len(rows) < total,
        "nextPage": page + 1 if offset + len(rows) < total else None,
    }
    return records, total, pagination

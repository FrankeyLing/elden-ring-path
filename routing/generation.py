"""Verify one installed generation before admitting readers.
接收读取请求前，核实同一版本内的路网、位置和获取关系。
"""

from contextlib import closing
import json
import math
from pathlib import Path
import sqlite3

from scripts.snapshot_reader import active_artifact_path_from_manifest

GRAPH = "data/v1/graph-v1.json"
DATABASE = ".local-work/read-model/player-entity-read-model.sqlite3"
CONTEXT = ".local-work/read-model/acquisition-routing-context.json"
REGISTRY = "data/v1/entities/formal-composable-acquisition-routes-v5.json"
ANCHORS = "data/v1/entities/route-map-anchor-bindings.json"
DISPLAY = "data/v1/entities/route-display-geometry-v1.json"


def _require(valid, message):
    if not valid:
        raise ValueError(message)


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _unique(rows, field):
    _require(isinstance(rows, list), f"Expected a list of {field} records")
    keys = set()
    for row in rows:
        key = row.get(field) if isinstance(row, dict) else None
        _require(_text(key) and key not in keys, f"Missing or duplicate {field}: {key!r}")
        keys.add(key)
    return keys


def _document(path, schema):
    data = json.loads(path.read_bytes())
    _require(data.get("schema") == schema, f"Expected {schema}")
    return data


def _relations(database, document, digest, nodes):
    source = document["sourceArtifacts"]
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as connection:
        meta = dict(connection.execute("SELECT key, value FROM metadata WHERE key IN ('snapshot_id','input_hashes')"))
    _require(_text(meta["snapshot_id"]) and source["readModelSnapshotId"] == meta["snapshot_id"],
             "Acquisition context names a different read model")
    _require(source["formalComposableRoutesV5Sha256"] == digest == json.loads(meta["input_hashes"])["formalComposableRoutesV5"],
             "Acquisition inputs differ from the installed registry")
    rows = document["acquisitionRelations"]
    _unique(rows, "id")
    _require(document["relationCount"] == len(rows), "Relation count mismatch")
    count = 0
    for row in rows:
        _require(isinstance(row["entityIds"], list) and all(map(_text, row["entityIds"])), "Invalid entity IDs")
        endpoints = row["endpoints"]
        _require(isinstance(endpoints, list), "Expected endpoints")
        seen = set()
        for endpoint in endpoints:
            key = endpoint.get("endpointId")
            if key is not None:
                _require(_text(key) and key not in seen, f"Invalid endpoint in {row['id']}")
                seen.add(key)
            node = endpoint.get("nodeId")
            if node is not None:
                _require(node in nodes and key and key.startswith("endpoint-")
                         and endpoint.get("endpointIdentityBasis") in {"native", "assigned"}
                         and _text(endpoint.get("endpointPhysicalKey")), f"Unbound endpoint: {node}")
        count += len(endpoints)
    _require(document["endpointCount"] == count, "Endpoint count mismatch")
    return rows


def _pixel(point):
    return isinstance(point, dict) and all(
        type(point.get(key)) in {float, int} and math.isfinite(point[key]) for key in ("x", "y")
    )


def _anchor(point):
    return isinstance(point, dict) and _text(point.get("master")) and _pixel(point.get("pixel"))


def _geometry(document):
    roads, links = document["roads"], document.get("crossPlaneLinks", [])
    _unique(roads, "roadId")
    _unique(links, "roadId")
    for row in [*roads, *links]:
        _require(_text(row.get("fromNodeId")) and _text(row.get("toNodeId")), "Missing road endpoints")
    for road in roads:
        _require(_text(road.get("master")) and _pixel(road.get("fromPixel")) and _pixel(road.get("toPixel")),
                 f"Invalid road: {road['roadId']}")
    for link in links:
        _require(_anchor(link.get("fromAnchor")) and _anchor(link.get("toAnchor"))
                 and link["fromAnchor"]["master"] != link["toAnchor"]["master"], "Invalid layer change")
    return {"roads": roads, "crossPlaneLinks": links}


def load_generation(root: Path, pointer: dict):
    declared = pointer["files"]

    def verified(name):
        return active_artifact_path_from_manifest(root, pointer, name)

    def identity(name, path):
        return {"path": str(path), "declaredSha256": declared[name]["sha256"], "matchesActiveVersion": True}

    graph = verified(GRAPH)
    data = json.loads(graph.read_bytes())
    nodes = _unique(data["nodes"], "id")
    result = {"graph": data, "graphVersionIdentity": {**identity(GRAPH, graph), "matchesDeclaredVersion": True}}
    # Small installation tests omit acquisition data. A partial set cannot describe one generation.
    # 小型试装样例可省略获取资料。只提供部分文件时无法核对版本。
    if {CONTEXT, DATABASE, REGISTRY}.intersection(declared):
        database, context = verified(DATABASE), verified(CONTEXT)
        verified(REGISTRY)
        document = _document(context, "elden-ring-routing-acquisition-context@1")
        result["acquisitionRelations"] = _relations(database, document, declared[REGISTRY]["sha256"], nodes)
        result["readModelPath"] = database.relative_to(root).as_posix()
        result["acquisitionContextIdentity"] = {**identity(CONTEXT, context), **document["sourceArtifacts"]}
    if ANCHORS in declared:
        path = verified(ANCHORS)
        anchors = _document(path, "elden-ring-route-map-anchor-bindings@1")["records"]
        _require(_unique(anchors, "routeNodeId") <= nodes, "Unknown map anchor")
        # A locally exact endpoint may lack a calibrated marker on its world layer.
        # 当地领取点即使精确，也可能没有校准过的世界地图位置。
        excluded, usable = {}, []
        for record in anchors:
            point = record.get("marker") or record.get("anchor")
            if record.get("bindingStatus") == "exact" and (
                not _anchor(point) or point.get("precision") in {"uncalibrated", "region_center"}
            ):
                precision = point.get("precision") if isinstance(point, dict) else None
                excluded[record["routeNodeId"]] = precision if precision in {"uncalibrated", "region_center"} else "invalid"
            else:
                usable.append(record)
        result.update(mapAnchors=usable, mapAnchorContextIdentity={
            **identity(ANCHORS, path), "excludedExactRouteNodeIds": sorted(excluded), "exclusions": excluded,
        })
    if DISPLAY in declared:
        path = verified(DISPLAY)
        result["routeDisplayRoads"] = _geometry(_document(path, "elden-ring-route-display-geometry@1"))
        result["routeDisplayIdentity"] = identity(DISPLAY, path)
    return result

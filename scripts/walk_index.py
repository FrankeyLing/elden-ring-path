"""Match every catalog site to one walk status. 核对目录中的每个地点是否都有唯一通路状态。"""

from collections.abc import Set


def site_levels(index: dict, expected: Set[str]) -> dict[str, str]:
    """Use the site IDs because two surveys can share a map snapshot.
    同一地图快照可以有多次调查结果，所以必须逐个核对地点编号。
    """
    for field in ("routes", "partialRoutes", "transfer", "sites", "partialSites", "blocked"):
        if not isinstance(index.get(field), dict):
            raise ValueError(f"walk-index: invalid {field}")

    if not isinstance(index.get("onSite", {}), dict):
        raise ValueError("walk-index: invalid onSite")

    for field, routes in (("sites", "routes"), ("partialSites", "partialRoutes")):
        refs = index[field].values()
        if not all(isinstance(key, str) for key in refs) or set(refs) != index[routes].keys():
            raise ValueError(f"walk-index: inconsistent {field}")
    if index["routes"].keys() & index["partialRoutes"].keys():
        raise ValueError("walk-index: duplicate route")
    transfer = index["transfer"]
    if transfer.keys() != index["partialRoutes"].keys() or any(
        level not in ("recorded", "approach", "unknown") for level in transfer.values()
    ):
        raise ValueError("walk-index: inconsistent transfer")

    levels = dict.fromkeys(index["sites"], "walk")
    levels.update((site, transfer[key]) for site, key in index["partialSites"].items())
    levels.update(dict.fromkeys(index.get("onSite", {}), "here"))
    levels.update(dict.fromkeys(index["blocked"], "place"))
    count = sum(len(index.get(k, {})) for k in ("sites", "partialSites", "blocked", "onSite"))
    if len(levels) != count:
        raise ValueError("walk-index: duplicate site / 同一地点登记了多个通路状态")
    if levels.keys() != expected:
        site = min(levels.keys() ^ expected)
        raise ValueError(f"player-sources / walk-index: site mismatch / 地点与路线索引没有同步，{site}")
    return levels

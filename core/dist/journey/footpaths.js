import { checkCatalog } from '../catalog/schema.js';
import { readTrack, reverseStep } from './connect.js';
import { check } from './contract.js';
import { graceNetwork } from './graces.js';
import { createPlanner } from './solve.js';
// A shared prefix has no choice until its neighbours differ. Retain just the turn and the
// offsets needed to recover every intermediate point, including actions between floors.
// 共用道路到前后相邻点发生变化时才分岔。保留岔口和原轨迹下标，换层动作也能按原顺序展开。
function junctions() {
    const anchors = new Map();
    const lines = [];
    function add(track, walk) {
        const { stops, evidence, trace: { id } } = track;
        check(evidence.links.every(link => link.forward), 'incomplete pickup walk');
        const visits = [];
        let barriers = 0;
        for (const [index, stop] of stops.entries()) {
            if (index && !reverseStep(track, index).allowed)
                barriers++;
            const last = index === stops.length - 1;
            if (index && !last && !stop.key)
                continue;
            // Distinct approaches may carry distinct door rules. Only registered passages
            // may switch between their origins, even where their coordinates coincide.
            // 不同入口可能受不同机关约束。跨入口须走已核准的通道，坐标相同也不直接接通。
            // A comparison across editions must locate the same fork even if pack order changes.
            // 两版分包顺序可能不同，断路复验须按同一处岔口定位。
            const key = index ? '@' + JSON.stringify([walk.origin, stop.key ?? [id, index], stop.position]) : walk.origin;
            const prior = anchors.get(key);
            const anchor = prior ?? { node: key,
                before: '', after: '', branch: !index };
            if (!prior)
                anchors.set(key, anchor);
            const previous = visits.at(-1)?.anchor;
            if (previous) {
                if (previous.after && previous.after !== anchor.node)
                    previous.branch = true;
                if (anchor.before && anchor.before !== previous.node)
                    anchor.branch = true;
                previous.after = anchor.node;
                anchor.before = previous.node;
            }
            if (last)
                anchor.branch = true;
            visits.push({ index, anchor, barriers, meters: stop.distance });
        }
        lines.push({ id, walk, visits, depart: evidence.canDepart });
    }
    function roads(network) {
        const best = new Map();
        for (const { id, walk, visits, depart } of lines) {
            network.checkThresholds(id, visits.at(-1).index + 1);
            function part(a, b) {
                const from = a.anchor.node, to = b.anchor.node;
                if (from === to)
                    return;
                const cost = Math.abs(b.meters - a.meters);
                const conditions = network.requirements(id, [a.index, b.index]).gates;
                const key = JSON.stringify([from, to, conditions]);
                const prior = best.get(key);
                const name = id + '/' + a.index + '/' + b.index;
                if (prior && (prior.cost < cost || (prior.cost === cost && prior.id <= name)))
                    return;
                best.set(key, { id: name, from, to, cost, risk: 0, conditions,
                    segment: { routeId: id, origin: walk.origin, first: a.index, last: b.index } });
            }
            let start = visits[0];
            for (const end of visits) {
                if (!end.anchor.branch || start === end)
                    continue;
                part(start, end);
                if (depart && end.barriers === start.barriers)
                    part(end, start);
                start = end;
            }
            const conditions = network.requirements(id, [start.index, start.index]).gates;
            for (const site of walk.sites) {
                for (const edge of access(site, start.anchor.node, depart, conditions))
                    best.set(edge.id, edge);
            }
        }
        return best.values();
    }
    return { add, roads };
}
// Co-located rewards retain separate permissions to depart.
// 即使几件物品共用站位，每件物品也单独核对出发许可。
function* access(site, node, depart, conditions) {
    const arrival = { id: 'arrive:' + site, from: node, to: site, conditions, cost: 0, risk: 0 };
    yield arrival;
    if (depart)
        yield { ...arrival, id: 'leave:' + site, from: site, to: node };
}
export async function openFootpaths(edition, layer, world, signal) {
    const catalog = await edition.registry('catalog', signal);
    checkCatalog(catalog, edition.version.snapshotId, edition.audience);
    const book = await edition.registry('grace-walks', signal);
    const network = graceNetwork(book, edition.version, catalog.graces.map(g => g.id), null);
    function* sites() {
        for (const source of catalog.sources)
            yield* source.sites;
    }
    return buildPaths(edition, network, { layer, graces: catalog.graces, sites: sites(), world, signal });
}
export async function selectedFootpaths(edition, network, scope) {
    const tracks = new Map();
    const { walk } = await buildPaths(edition, network, scope, tracks);
    return { walk, tracks };
}
async function buildPaths(edition, network, { layer, graces, sites, world, signal }, tracks) {
    const endpoints = new Set(graces.filter(g => g.position?.layer === layer).map(g => g.id));
    check(endpoints.size, 'unknown walking layer');
    const edges = [...network.walkingEdges(world)].filter(e => endpoints.has(e.from) && endpoints.has(e.to));
    const walks = new Map();
    for (const { access: a, siteId, position } of sites) {
        if (position.layer !== layer || a.level === 'recorded')
            continue;
        check(endpoints.has(a.origin) && !endpoints.has(siteId), 'invalid walking endpoint');
        if (a.level === 'here') {
            edges.push(...access(siteId, a.origin, true, []));
        }
        else {
            check(a.routeId, 'missing pickup walk');
            const terrain = network.requirements(a.routeId).terrain;
            if (terrain && terrain !== world)
                continue;
            const walk = walks.get(a.routeId) ?? { origin: a.origin, sites: [] };
            check(walk.origin === a.origin, 'mixed walking origins');
            walk.sites.push(siteId);
            walks.set(a.routeId, walk);
        }
        endpoints.add(siteId);
    }
    const paths = junctions();
    for await (const id of edition.routeOrder(walks.keys(), signal)) {
        const walk = walks.get(id);
        const track = await readTrack(edition, id, walk.origin, signal);
        paths.add(track, walk);
        tracks?.set(id, track);
    }
    signal?.throwIfAborted();
    for (const road of paths.roads(network))
        edges.push(road);
    return walkingIndex(edition.version.rulesVersion, endpoints, edges);
}
function walkingIndex(version, endpoints, edges) {
    const planner = createPlanner(edges, null);
    const budget = Math.max(1, edges.length);
    function walk(from, to, fulfilled) {
        if (!endpoints.has(from) || !endpoints.has(to))
            return { state: 'missing' };
        const facts = { version, fulfilled, keys: 0, lit: new Set() };
        const path = planner.walkTo({ from, to, preference: 'balanced', facts, budget });
        if (path.state !== 'available')
            return path;
        return { state: path.state, meters: path.score, roads: path.route };
    }
    return { walk, endpoints: () => endpoints.values(), roads: () => edges.values() };
}

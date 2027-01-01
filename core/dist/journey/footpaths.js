import { checkCatalog } from '../catalog/schema.js';
import { ResourceError } from '../release/index.js';
import { pickupOutlet, readTrack, reverseStep, trailStop, transitTracks } from './connect.js';
import { check } from './contract.js';
import { graceNetwork } from './graces.js';
import { createPlanner } from './solve.js';
// A matching cost alone cannot identify a stretch of ground. Compare every sample
// in its original frame and leave transfers and annotated actions on their own track.
// 等长路段可能绕过不同障碍。逐点核对原坐标系内的地面和位置，转场和特殊动作沿用原轨迹。
function sameGround(tracks, a, b) {
    if (a.exit || b.exit || a.origin !== b.origin || a.last - a.first !== b.last - b.first)
        return false;
    const x = tracks.get(a.routeId), y = tracks.get(b.routeId);
    const i = x.stops[a.first].part, j = y.stops[b.first].part;
    function frame(track, part) {
        return track.trace.parts[part].frame ?? track.projectionAnchor ?? track.stops[0].position;
    }
    if (i !== x.stops[a.last].part || j !== y.stops[b.last].part ||
        x.trace.receipt?.bridgeStop || y.trace.receipt?.bridgeStop ||
        x.evidence.parts[i].floor !== y.evidence.parts[j].floor ||
        JSON.stringify(frame(x, i)) !== JSON.stringify(frame(y, j)))
        return false;
    // A clipped leg may gain a cue or suppress a wall warning when it becomes a full walk.
    // 截取片段与整段的提示可能不同，保留机关说明和原有的步点位置。
    function marks(track, segment) {
        const lo = track.stops[Math.min(segment.first, segment.last)];
        const hi = track.stops[Math.max(segment.first, segment.last)];
        if (!track.trace.guide)
            return;
        const points = [];
        for (const step of track.trace.guide.steps) {
            const [part, point] = step, marker = step[7];
            if ((marker && marker !== '衔接') || typeof point !== 'number')
                return;
            if (part === lo.part && lo.point <= point && point <= hi.point)
                points.push(point - lo.point);
        }
        return points;
    }
    const left = marks(x, a), right = marks(y, b);
    if (!left || !right || left.length !== right.length || left.some((point, n) => point !== right[n]))
        return false;
    const delta = b.first - a.first;
    for (let k = Math.min(a.first, a.last); k <= Math.max(a.first, a.last); k++) {
        const p = x.stops[k], q = y.stops[k + delta];
        if (p.key !== q.key || p.position.some((n, axis) => n !== q.position[axis]))
            return false;
    }
    return true;
}
// Keep the approach in the guide. The local graph starts on the last verified floor.
// 攻略保留完整来路。局部步道从核准的最后一段地面开始。
function localStart({ trace, evidence, stops }, walk) {
    const last = evidence.parts.length - 1;
    const first = stops.findIndex(stop => stop.part === last);
    const floor = evidence.parts[last];
    const link = evidence.links.at(-1);
    const gaps = trace.receipt?.gaps;
    const approach = walk.approach === 'unverified'
        ? (!walk.prefix || walk.prefix.length === last) && evidence.links.every(({ kind }, i) => gaps?.[i]?.reason === kind && (walk.prefix ? walk.prefix[i] === kind : kind === 'native_transfer' || kind === 'stone_steps'))
        : trace.receipt?.crossMap && gaps?.at(-1)?.reason === 'portal' && link?.kind === 'portal' && !link.reverse;
    check(!walk.exit && !trace.outlet && trace.origin === walk.origin && !trace.receipt?.approachOnly &&
        approach && gaps?.length === last && link?.forward && first > 0 &&
        evidence.canDepart && floor.reverse && floor.anchors[0] === walk.landing && floor.anchors.length > 1 &&
        stops[first].key && stops.at(-1).key, 'unverified pickup landing');
    return first;
}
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
        const first = walk.landing ? localStart(track, walk) : 0;
        check(first || !evidence.links.some(link => link.kind === 'portal'), 'waygate is not a footpath');
        let barriers = 0;
        for (const [index, stop] of stops.entries()) {
            if (index < first)
                continue;
            if (index > first && !reverseStep(track, index).allowed)
                barriers++;
            const last = index === stops.length - 1;
            if (index && !last && !stop.key)
                continue;
            // Distinct approaches may carry distinct door rules. Only registered passages
            // may switch between their origins, even where their coordinates coincide.
            // 不同入口可能受不同机关约束。跨入口须走已核准的通道，坐标相同也不直接接通。
            // A comparison across editions must locate the same fork even if pack order changes.
            // 两版分包顺序可能不同，断路复验须按同一处岔口定位。
            // Keep the landing distinct even when it shares a map projection with the approach.
            // 即使投影位置重合，落地后的分区也不能连接此前的步道。
            const key = walk.landing ? '@' + JSON.stringify([walk.origin, walk.landing, stop.key, stop.position]) :
                last && walk.exit ? walk.exit :
                    (index || walk.exit === walk.origin) ? '@' + JSON.stringify([walk.origin, stop.key ?? [id, index], stop.position]) : walk.origin;
            const prior = anchors.get(key);
            const anchor = prior ?? { node: key,
                before: '', after: '', branch: index === first };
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
    function roads(network, selected, aliases) {
        const best = new Map();
        const alternatives = aliases && new Map();
        function wins(other, cost, name) {
            return !other || cost < other.cost || (cost === other.cost && name < other.id);
        }
        for (const { id, walk, visits, depart } of lines) {
            network.checkThresholds(id, visits.at(-1).index + 1);
            function part(a, b) {
                const from = a.anchor.node, to = b.anchor.node;
                // A grace walk owns its full edge. A local outlet starts at the surveyed fork.
                // 两处赐福间已有整条边。回到原赐福的出口从实测岔口起步。
                if (from === to || (walk.exit && walk.exit !== walk.origin && !a.index))
                    return;
                const cost = Math.abs(b.meters - a.meters);
                const conditions = network.requirements(id, [a.index, b.index]).gates;
                const key = JSON.stringify([from, to, conditions]);
                const prior = best.get(key);
                const name = id + '/' + a.index + '/' + b.index;
                const primary = wins(prior, cost, name);
                const preferred = alternatives && selected?.has(id) && wins(alternatives.get(key), cost, name);
                if (!primary && !preferred)
                    return;
                const road = { id: name, from, to, cost, risk: 0, conditions,
                    segment: { routeId: id, origin: walk.origin, first: a.index, last: b.index,
                        ...(walk.exit && to === walk.exit ? { exit: walk.exit } : {}) } };
                if (primary)
                    best.set(key, road);
                if (preferred)
                    alternatives.set(key, road);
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
        // Keep the planner's stable tie break, including its gate diagnostics.
        // 等长时保留规划器原有的选路顺序和门禁解释，只给行程展示提供同向备选。
        if (alternatives && aliases)
            for (const [key, alternate] of alternatives) {
                const winner = best.get(key);
                if (alternate !== winner && winner.cost === alternate.cost)
                    aliases.set(winner.id, alternate.segment);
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
    const { walk, aliases } = await buildPaths(edition, network, scope, tracks);
    function equivalent(edge) {
        const other = aliases?.get(edge.id);
        return other && edge.segment && sameGround(tracks, edge.segment, other) ? other : edge.segment;
    }
    async function approachTrack(id, origin) {
        const track = tracks.get(id);
        if (track)
            return track;
        try {
            const loaded = await readTrack(edition, id, origin, scope.signal);
            tracks.set(id, loaded);
            return loaded;
        }
        catch (error) {
            if (error instanceof ResourceError && error.code === 'missing' && !scope.signal?.aborted)
                return;
            throw error;
        }
    }
    // Read a landmark track only for an approved junction on this exact approach.
    // 只有已核准接续的地标才需要读取相应轨迹。
    async function meetTrail(roads, grace, ref, side, fulfilled) {
        // An approach can shorten a walk only after the player has confirmed its conditions.
        // 只有玩家确认沿途条件后，才能从取物点在岔口转向，省去折返赐福的路段。
        const missing = (id) => !fulfilled?.has(id);
        if (!ref.join || ref.throughText || roads.some(road => road.conditions?.some(missing)))
            return;
        const prefix = ref.prefix;
        if (prefix ? prefix.part !== 0 || ref.part <= 0 : ref.part !== 0)
            return;
        const spans = roads.filter(road => road.segment || network.byId(road.id));
        const segment = spans[0]?.segment;
        if (spans.length !== 1 || !segment || segment.origin !== grace)
            return;
        const { routeId, origin, first, last } = segment;
        const pickup = tracks.get(routeId);
        const end = pickup.stops.length - 1;
        const leaving = side === 'before';
        if (first !== (leaving ? end : 0) || last !== (leaving ? 0 : end))
            return;
        const ids = [routeId, ref.routeId];
        if (prefix)
            ids.push(prefix.routeId);
        for (const id of ids) {
            const { terrain, gates } = network.requirements(id);
            const strict = prefix && id !== routeId;
            if (terrain || (strict ? gates.length : gates.some(missing))
                || network.mayDivert(id, strict ? undefined : fulfilled))
                return;
        }
        const trail = await approachTrack(ref.routeId, origin);
        if (!trail)
            return;
        const ground = prefix ? await approachTrack(prefix.routeId, origin) : trail;
        if (!ground)
            return;
        if (prefix && !(leaving ? descendsFrom(trail, ground, ref) : extendsGround(trail, ground, prefix.point)))
            return;
        if (prefix)
            trailStop(ground, prefix, true);
        const stop = trailStop(trail, ref, !leaving);
        const index = prefix ? trail.stops.indexOf(stop) : stop.point;
        const fork = sharedFork(pickup, ground, prefix?.point ?? index);
        if (fork === undefined)
            return;
        const segments = [{ origin, routeId, first: end, last: fork }];
        if (fork !== index)
            segments.push({ origin, routeId: ref.routeId, first: fork, last: index });
        const ordered = leaving ? segments : segments.reverse().map(s => ({ ...s, first: s.last, last: s.first }));
        for (const step of ordered) {
            if (network.requirements(step.routeId, [step.first, step.last]).gates.some(missing))
                return;
        }
        return { segments: ordered, start: trail.stops[0].position, position: stop.position };
    }
    return { walk, tracks, meetTrail, equivalent: aliases?.size ? equivalent : undefined };
}
// Only the first floor may supply a fork. Keep each later transfer in the selected span.
// 只在第一段实测地面查找岔口，后续攀爬和乘梯动作全部留在截取的路线中。
function extendsGround({ trace, evidence, stops }, ground, point) {
    const { parts, links } = evidence;
    const first = parts[0];
    const actions = trace.guide?.steps.filter(step => step[7]);
    return ground.stops.length === point + 1 && first.anchors.length === point + 1
        && first.floor === ground.evidence.parts[0].floor && evidence.canDepart
        && parts.every(part => part.reverse && part.floor === first.floor)
        && !trace.receipt?.crossMap && !trace.receipt?.bridgeStop && !trace.receipt?.approachOnly
        && trace.parts.every(part => !part.frame)
        && links.length > 0 && actions?.length === links.length
        && links.every((link, i) => {
            const action = actions[i];
            return link.forward && link.reverse && link.offsetY === undefined
                && link.meters === 0 && Math.abs(link.rise) > 2 && (link.kind === 'ladder' || link.kind === 'paired_lift')
                && action[7] === '衔接' && action[0] === i && action[1] === parts[i].anchors.length - 1 && action[2] === i;
        })
        && ground.stops.every((p, i) => p.key === stops[i].key
            && p.position.every((v, j) => v === stops[i].position[j]));
}
// Check the whole shared street before using any fork. The takeoff and every subsequent
// foothold belong to one forward action and cannot receive a pickup.
// 先核对整段共用街道。起跳点和后续落脚点属于同一单向动作，均不能作为取物岔口。
function descendsFrom({ trace, evidence, stops }, ground, ref) {
    const count = ref.prefix.point + 1;
    const [upper, lower] = evidence.parts, [link] = evidence.links;
    const gaps = trace.receipt?.gaps;
    const action = trace.guide?.steps.filter(step => step[7]);
    if (!upper || !lower || !link || evidence.links.length !== 1 || evidence.canDepart ||
        !upper.reverse || !lower.reverse || upper.floor !== lower.floor ||
        upper.floor !== ground.evidence.parts[0].floor || upper.anchors.length !== count + 1 ||
        ref.part !== 1 || ref.point !== 1 || lower.anchors.length !== 2 ||
        link.kind !== 'stone_steps' || !link.forward || link.reverse || link.meters !== 0 ||
        link.rise >= 0 || link.offsetY !== undefined || trace.parts.some(part => part.frame) ||
        trace.receipt?.crossMap || trace.receipt?.approachOnly || trace.receipt?.bridgeStop ||
        gaps?.length !== 1 || gaps[0].reason !== link.kind || action?.length !== 1 ||
        action[0][0] !== 0 || action[0][1] !== count || action[0][2] !== 0 || action[0][7] !== '衔接')
        return false;
    const footholds = gaps[0].footholds;
    const target = stops.at(-1);
    if (!footholds?.length || !footholds.every(p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite))
        || !footholds.at(-1).every((v, i) => v === target.position[i])
        || target.key !== stops.at(-2).key || target.distance !== stops.at(-2).distance)
        return false;
    return ground.stops.length >= count && ground.stops.slice(0, count).every((p, i) => p.key === stops[i].key && p.position.every((v, j) => v === stops[i].position[j]));
}
// A later crossing is not a shared approach. Stop at the first unmatched ground anchor.
// 途中再次相交不能算作共用的起步段。遇到首个不一致的地面锚点就停止。
function sharedFork(pickup, trail, limit) {
    for (const { trace, evidence } of [pickup, trail]) {
        if (!evidence.canDepart || evidence.parts.length !== 1 || !evidence.parts[0].reverse ||
            trace.parts[0].frame || trace.receipt?.crossMap || trace.receipt?.bridgeStop ||
            trace.receipt?.approachOnly || !trace.guide?.steps.length || trace.guide.steps.some(step => step[7]))
            return;
    }
    let fork = -1;
    for (let i = 0; i <= limit && i < pickup.stops.length; i++) {
        const a = pickup.stops[i], b = trail.stops[i];
        if (!a.key || a.key !== b.key || !a.position.every((v, j) => v === b.position[j]))
            break;
        fork = i;
    }
    if (fork > 0 && fork < pickup.stops.length - 1 && pickup.stops[fork].distance > 0)
        return fork;
    return;
}
// Consult only a grace leg already chosen for display. The original graph
// must certify its entry, exit, direction and every condition before replacement.
// 只读取本次行程本就会展示的赐福路段。换入近路之前，沿用原路网核查两端、方向和全部条件。
export async function shorterCrossing(edition, network, edge, scope, permissions) {
    if (edge.segment || edge.reverseOf || !edition.hasTransit?.(edge.id)
        || edge.conditions?.some(k => !permissions.has(k)))
        return;
    const current = network.byId(edge.id);
    if (!current || current.from !== edge.from || current.to !== edge.to || current.cost !== edge.cost
        || current.conditions?.some(key => !permissions.has(key))
        || ![...network.walkingEdges(scope.world)].includes(current))
        return;
    const siblings = await transitTracks(edition, edge.id, edge.from, scope.signal);
    const tracks = new Map();
    const graces = scope.graces.filter(g => g.id === edge.from || g.id === edge.to);
    const paths = await buildPaths(edition, network, { ...scope, sites: [], graces }, tracks, siblings);
    const path = paths.walk(edge.from, edge.to, permissions);
    if (path.state !== 'available' || path.meters >= edge.cost ||
        path.roads.some(road => !road.segment))
        return;
    const expected = new Set(current.conditions);
    const actual = new Set(path.roads.flatMap(road => road.conditions ?? []));
    if (actual.size !== expected.size || [...actual].some(key => !expected.has(key)))
        return;
    return { ...path, tracks };
}
async function buildPaths(edition, network, { layer, graces, sites, world, signal, nearby }, tracks, siblings = new Map()) {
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
            const floor = network.localFloor?.(a.routeId);
            check(floor ? a.level === 'local' && a.approach === 'unverified' && a.landing === floor.landing :
                a.approach === undefined, 'changed local pickup policy');
            const terrain = network.requirements(a.routeId).terrain;
            if (terrain && terrain !== world)
                continue;
            check(a.level === 'local' ? !!a.landing : a.landing === undefined, 'missing local landing');
            const walk = walks.get(a.routeId) ?? { origin: a.origin, sites: [],
                ...(a.landing && { landing: a.landing, approach: a.approach }), ...(floor?.prefix && { prefix: floor.prefix }) };
            check(walk.origin === a.origin && walk.landing === a.landing && walk.approach === a.approach, 'mixed walking origins');
            walk.sites.push(siteId);
            walks.set(a.routeId, walk);
        }
        endpoints.add(siteId);
    }
    // The detour index may point to a surveyed grace walk below a one-way drop.
    // Reuse the active edge and require an exact shared stop before making a turn.
    // 单向落差下的岔路可能通向另一处赐福。只读取当前开放的路线，交接点须完全重合。
    const exits = new Map();
    for (const [id, walk] of walks) {
        if (walk.landing) {
            const policy = network.requirements(id);
            check(network.sharedPaths(walk.origin, id, id) && !policy.gates.length && !policy.terrain &&
                !network.returnVia(id) && !network.mayDivert(id), 'invalid local outlet');
            continue;
        }
        for (const ref of network.returnVia(id) ?? []) {
            if (exits.has(ref))
                continue;
            const road = network.byId(ref);
            if (!road || road.from !== walk.origin || !edges.includes(road))
                continue;
            exits.set(ref, { origin: walk.origin, sites: [], exit: road.to });
        }
    }
    for (const [id, exit] of exits)
        walks.set(id, exit);
    const paths = junctions();
    function add(track, walk) {
        const id = track.trace.id;
        if (walk.exit)
            check(!track.evidence.canDepart, 'reversible grace outlet');
        paths.add(track, walk);
        tracks?.set(id, track);
        const outlet = pickupOutlet(track);
        if (outlet) {
            const guard = network.requirements(id);
            check(track.trace.origin === walk.origin && !walk.exit && !guard.gates.length && !guard.terrain &&
                !walks.has(outlet.trace.id), 'conflicting pickup outlet');
            paths.add(outlet, { origin: walk.origin, sites: [], exit: walk.origin });
            tracks?.set(outlet.trace.id, outlet);
        }
    }
    for await (const id of edition.routeOrder(walks.keys(), signal, 'tracks')) {
        const walk = walks.get(id);
        const track = await readTrack(edition, id, walk.origin, signal, nearby?.has(id) ? siblings : undefined);
        add(track, walk);
    }
    // Packed siblings do not add destinations or authorize a passage. A grace exit
    // must be bound to a present approach and belong to the active terrain.
    // 附带支路不增加可选终点。赐福出口须有本次读到的取物路线作证，并符合当前地形。
    const linked = new Set();
    for (const [id, track] of siblings) {
        const origin = track.trace.origin;
        if (id.startsWith('grace-') || walks.has(id) || network.localFloor?.(id) || network.unavailable(origin, id) ||
            track.evidence.links.some(link => link.kind === 'portal'))
            continue;
        const terrain = network.requirements(id).terrain;
        if (terrain && world !== terrain)
            continue;
        add(track, { origin, sites: [] });
        for (const ref of network.returnVia(id) ?? [])
            linked.add(ref);
    }
    for (const [id, track] of siblings) {
        if (!id.startsWith('grace-') || walks.has(id))
            continue;
        const origin = track.trace.origin;
        check(origin && !track.evidence.canDepart, 'invalid outlet');
        const road = network.byId(id);
        if (!road && network.removedByCycle(id, origin))
            continue;
        check(road && !road.reverseOf && road.from === origin, 'invalid outlet');
        if (linked.has(id) && edges.includes(road))
            add(track, { origin: road.from, sites: [], exit: road.to });
    }
    signal?.throwIfAborted();
    const [first, last] = nearby?.size === 2 ? [...nearby].map(id => walks.get(id)) : [];
    const aliases = first && last && first.origin === last.origin && !first.landing && !last.landing
        ? new Map() : undefined;
    for (const road of paths.roads(network, nearby, aliases))
        edges.push(road);
    return { ...walkingIndex(edition.version.rulesVersion, endpoints, edges), aliases };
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

import { check, label } from './contract.js';
function distance(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
// A transfer has its own measured cost. Never count the vertical gap as walkable ground.
// 转场单独计量，不能把两层之间的垂直空隙当成可行走的地面。
function track(trace, evidence) {
    check(trace.id === evidence.routeId && trace.parts.length && trace.parts.length === evidence.parts.length &&
        evidence.links.length + 1 === trace.parts.length && typeof evidence.canDepart === 'boolean', 'connection route');
    const stops = [];
    let length = 0;
    for (const [part, { points }] of trace.parts.entries()) {
        const { floor, anchors, reverse } = evidence.parts[part];
        check(label(floor) && typeof reverse === 'boolean' && points.length && points.length === anchors.length, 'connection part');
        if (part) {
            const link = evidence.links[part - 1];
            // Adjacent map frames can have different height origins at the same threshold.
            // 相邻地图在同一个门槛处也可能使用不同的高度基准。
            const offset = link.offsetY === undefined ? 0 : link.offsetY;
            check(Number.isFinite(offset) && label(link.kind) && typeof link.forward === 'boolean' && typeof link.reverse === 'boolean' &&
                Number.isFinite(link.meters) && link.meters >= 0 && Number.isFinite(link.rise) &&
                Math.abs(points[0][1] - stops.at(-1).position[1] - offset - link.rise) < .001, 'connection level');
            length += link.meters;
        }
        for (const [point, position] of points.entries()) {
            check(position.length === 3 && position.every(Number.isFinite), 'connection point');
            if (point)
                length += distance(points[point - 1], position);
            const anchor = anchors[point];
            check(anchor === null || label(anchor), 'connection anchor');
            stops.push({ part, point, distance: length, position, key: anchor && JSON.stringify([floor, anchor]) });
        }
    }
    check(Number.isFinite(length), 'connection length');
    return { trace, evidence, stops, length };
}
export async function readTrack(edition, id, origin, signal, nearby) {
    const siblings = nearby && [];
    const route = await edition.route(id, origin, signal, siblings);
    const proof = await edition.connection(id, origin, signal);
    if (nearby && siblings)
        for (const row of siblings) {
            const peer = track(row.trace, row.proof);
            nearby.set(peer.trace.id, peer);
        }
    return track(route, proof);
}
export async function transitTracks(edition, id, origin, signal) {
    const rows = [];
    await edition.route(id, origin, signal, rows);
    const tracks = new Map();
    for (const { trace, proof } of rows) {
        const peer = track(trace, proof);
        tracks.set(peer.trace.id, peer);
    }
    check(tracks.has(id), 'missing grace crossing');
    return tracks;
}
// A local outlet begins at a fork below a drop and ends at the same grace.
// It borrows the original map frame, never the right to reverse the pickup.
// 原路落差下方的岔口可以接回同一赐福。出口沿用原图坐标，但不授予原路折返许可。
export function pickupOutlet(parent) {
    const outlet = parent.trace.outlet;
    if (outlet === undefined)
        return;
    const { trace, evidence } = outlet;
    check(!trace.outlet && trace.id === parent.trace.id + '-exit' && label(trace.origin) &&
        trace.origin === parent.trace.origin && !trace.receipt?.crossMap && !parent.trace.receipt?.crossMap &&
        !trace.receipt?.approachOnly && !evidence.canDepart && trace.guide?.steps.length, 'invalid pickup outlet');
    const exit = track(trace, evidence);
    const aligned = (a, b) => a.key && a.key === b.key && a.position.every((n, i) => n === b.position[i]);
    const grace = parent.stops[0];
    check(exit.length > 0 && aligned(exit.stops.at(-1), grace) && !aligned(exit.stops[0], grace) &&
        exit.stops[0].key && exit.stops.every(p => !p.key || parent.stops.some(stop => aligned(p, stop))), 'unbound pickup outlet');
    return { ...exit, projectionAnchor: grace.position };
}
export function reverseStep({ evidence, stops }, index) {
    const p = stops[index];
    const link = p.point === 0 ? evidence.links[p.part - 1] : undefined;
    return { link, allowed: link ? link.reverse : evidence.parts[p.part].reverse };
}
// Stop on the reviewed ground anchor. A return needs permission on every intervening step.
// 在复核过的地面锚点截断。返程必须逐步核对沿途的反向许可。
export function trailStop(track, end, reverse) {
    const { parts, links, canDepart } = track.evidence;
    const index = track.stops.findIndex(s => s.part === end.part && s.point === end.point);
    check(index > 0 && end.point > 0 && label(end.anchor)
        && parts[end.part]?.anchors[end.point] === end.anchor && track.stops[index].distance > 0, 'trail anchor');
    if (reverse) {
        check(canDepart, 'trail departure');
        for (let i = index; i > 0; i--)
            check(reverseStep(track, i).allowed, 'trail return');
    }
    else {
        for (let i = 0; i < end.part; i++)
            check(links[i].forward, 'trail crossing');
    }
    return track.stops[index];
}
export function connectFrom(start, fromGrace = false, canCross) {
    const junctions = new Map();
    const { evidence, stops } = start;
    let rim = -1;
    let obstruction;
    if (fromGrace || evidence.canDepart) {
        for (let i = fromGrace ? 0 : stops.length - 1; i >= 0; i--) {
            const p = stops[i];
            if (p.key && !junctions.has(p.key))
                junctions.set(p.key, p);
            if (!i || (canCross && !canCross(start.trace.id, i, i - 1)))
                break;
            const { link, allowed } = reverseStep(start, i);
            // Keep the reachable side of the first blocked crossing for the map.
            // 地图标出折返时最先受阻的位置，标记落在玩家能走到的这一侧。
            if (!allowed) {
                if (link?.kind === 'native_transfer' && link.rise < 0)
                    rim = i - 1;
                obstruction = link ? { stop: p, link } : { stop: p };
                break;
            }
        }
    }
    function matchUntil(next, last, accept) {
        let best;
        let distanceViaStart;
        for (let i = last; i >= 0; i--) {
            if (i < last && canCross && !canCross(next.trace.id, i, i + 1))
                break;
            const q = next.stops[i];
            const p = q.key ? junctions.get(q.key) : undefined;
            if (p && distance(p.position, q.position) < .001 && (!accept || accept(q))) {
                const backtrack = fromGrace ? 0 : start.length - p.distance;
                const meters = backtrack + next.stops[last].distance - q.distance;
                if (!best || meters < best.meters)
                    best = { meters, backtrack, from: p, to: q };
                if (p === stops[0] && q === next.stops[0])
                    distanceViaStart = meters;
            }
            if (q.part && !q.point && !next.evidence.links[q.part - 1].forward)
                break;
        }
        if (!best)
            return;
        const saved = distanceViaStart === undefined ? undefined : Math.max(0, distanceViaStart - best.meters);
        return { ...best, saved };
    }
    function match(next) {
        return matchUntil(next, next.stops.length - 1);
    }
    // Rejoin the outward walk before the ledge. The drop itself never enters the return path.
    // 从可退回的位置接上先前的去程，走到上沿就停止。绕行路线不会逆穿落差。
    function detour(accept) {
        if (rim < 0)
            return;
        const join = matchUntil(start, rim, accept);
        return join && { ...join, end: stops[rim] };
    }
    return Object.assign(match, { obstruction, detour });
}
export function rankConnections(values) {
    for (const row of values)
        check(label(row.siteId) && Number.isFinite(row.meters) && row.meters >= 0, 'candidate');
    return [...values].sort((a, b) => Number(b.todo) - Number(a.todo) || a.meters - b.meters ||
        (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0));
}

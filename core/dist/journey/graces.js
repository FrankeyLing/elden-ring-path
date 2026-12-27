import { check, label } from './contract.js';
import { createPlanner } from './solve.js';
function finiteMeters(n) {
    return Number.isFinite(n) && n > 0;
}
function restrictions(source, book, known) {
    if (!source)
        return null;
    check(source.snapshotId === book.snapshotId && source.rulesVersion === book.rulesVersion, 'travel version');
    check(label(source.rule), 'travel rule');
    const group = (ids) => {
        check(Array.isArray(ids) && ids.every(id => known.has(id)) && new Set(ids).size === ids.length, 'travel graces');
        return new Set(ids);
    };
    return { version: source.rulesVersion, rule: source.rule, graces: group(source.graces),
        noDeparture: group(source.noDeparture), noArrival: group(source.noArrival) };
}
export function graceNetwork(book, version, ids, policy) {
    check(book.schema === 1 && book.snapshotId === version.snapshotId &&
        book.rulesVersion === version.rulesVersion, 'walk registry');
    const graces = new Set(ids);
    const rules = restrictions(policy, book, graces);
    const walks = new Map();
    const outgoing = new Map();
    const variants = new Set();
    for (const [id, [from, to, cost, relief]] of Object.entries(book.routes)) {
        check(graces.has(from) && graces.has(to) && from !== to && book.pairs[from]?.[to] === id, 'walk direction');
        check(finiteMeters(cost) && Number.isFinite(relief) && relief >= 0, 'walk meters');
        // Relief is elevation range, never a risk rating.
        // 高差表示海拔范围，不能用它代替风险评分。
        walks.set(id, { id, from, to, cost, risk: 0 });
        const endpoints = outgoing.get(from) ?? new Set();
        endpoints.add(to);
        outgoing.set(from, endpoints);
    }
    for (const [from, row] of Object.entries(book.pairs)) {
        for (const [to, key] of Object.entries(row)) {
            const edge = walks.get(key);
            check(edge && edge.from === from && edge.to === to, 'unknown direction');
        }
    }
    for (const [key, [id, cost]] of Object.entries(book.crater)) {
        const edge = walks.get(key);
        check(edge && !walks.has(id) && label(id) && finiteMeters(cost), 'crater variant');
        variants.add(id);
        walks.set(id, { ...edge, id, cost });
    }
    function network(world) {
        const entries = [...walks.values()].filter(edge => {
            if (variants.has(edge.id))
                return world === 'crater';
            return !Object.hasOwn(book.crater, edge.id) || world === 'intact';
        });
        return createPlanner(entries, rules);
    }
    const stable = network();
    const intact = network('intact');
    const crater = network('crater');
    function planner(world) {
        check(world === undefined || world === 'intact' || world === 'crater', 'terrain');
        return world === 'crater' ? crater : world === 'intact' ? intact : stable;
    }
    function solve(query, world) {
        check(graces.has(query.from) && graces.has(query.to), 'grace endpoints');
        return planner(world).solve(query);
    }
    function approaches(query, world) {
        check(graces.has(query.from), 'grace start');
        return planner(world).approaches(query);
    }
    function direct(from, to, terrain) {
        const id = book.pairs[from]?.[to];
        if (!id)
            return;
        const change = book.crater[id];
        if (change && !terrain)
            return { state: 'terrain', intact: walks.get(id), crater: walks.get(change[0]) };
        check(!terrain || (change && (terrain === 'crater' || terrain === 'intact')), 'terrain');
        return { state: 'available', edge: walks.get(change && terrain === 'crater' ? change[0] : id) };
    }
    return { rules, solve, approaches, direct, byId: (id) => walks.get(id),
        starts: () => new Set(outgoing.keys()), destinations: (id) => new Set(outgoing.get(id)) };
}

import { check, label } from './contract.js';
export function travelBlock(rules, facts, from, to) {
    if (!rules || !label(rules.version) || rules.version !== facts.version || !label(rules.rule)
        || !rules.graces || !rules.noDeparture || !rules.noArrival)
        return 'rules';
    if (from === to)
        return 'same';
    if (!rules.graces.has(from) || !rules.graces.has(to))
        return 'unknown';
    if (rules.noDeparture.has(from))
        return 'departure';
    if (rules.noArrival.has(to))
        return 'arrival';
    if (!facts.lit.has(from))
        return 'unlit-departure';
    if (!facts.lit.has(to))
        return 'unlit-arrival';
    if (!facts.fulfilled.has(rules.rule))
        return 'condition';
    return null;
}
export function indexPassages(edges) {
    const byStart = new Map();
    const ids = new Set();
    for (const edge of edges) {
        const { id, from, to, cost, risk, unlock, conditions } = edge;
        check(label(id) && !id.startsWith('dynamic-fast-travel:') && !ids.has(id), 'passage.id');
        check(label(from) && label(to) && from !== to, id + '.endpoints');
        check(Number.isFinite(cost) && cost >= 0 && Number.isFinite(risk) && risk >= 0, id + '.cost');
        check(!unlock || (label(unlock.id) && Number.isSafeInteger(unlock.keys) && unlock.keys >= 0), id + '.keys');
        check(!conditions || (Array.isArray(conditions) && conditions.every(label)), id + '.conditions');
        check(edge.disabledBy === undefined || label(edge.disabledBy), id + '.disabledBy');
        ids.add(id);
        const list = byStart.get(from) ?? [];
        list.push({ ...edge, kind: 'walk' });
        byStart.set(from, list);
    }
    return byStart;
}

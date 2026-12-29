import { check, label } from './contract.js';
import { Frontier } from './frontier.js';
import { indexPassages, travelBlock } from './passage.js';
const weights = { balanced: 2, fast: .35, safe: 5.5 };
function better(a, b) {
    return a.score < b.score || (a.score === b.score && (a.route.length < b.route.length ||
        (a.route.length === b.route.length && a.tie < b.tie)));
}
function state(c, sensitive) {
    const visited = sensitive.size ? c.route.map(s => s.from).filter(id => sensitive.has(id)).sort() : [];
    return JSON.stringify([c.node, c.used, c.keys, c.opened, visited]);
}
function repeated(path) {
    const seen = new Set();
    for (const edge of path.route) {
        seen.add(edge.from);
        if (seen.has(edge.to))
            return edge.to;
    }
    return null;
}
export function createPlanner(edges, rules) {
    const links = indexPassages(edges);
    const simpleBudget = [...links.values()].reduce((n, group) => group.some(edge => edge.unlock) ? Infinity : n + group.length, 0);
    function run({ from, preference, facts, budget }, to, record) {
        check(label(from) && Object.hasOwn(weights, preference), 'planning query');
        check(Number.isSafeInteger(facts.keys) && facts.keys >= 0 && Number.isSafeInteger(budget) && budget > 0, 'budget');
        const weight = weights[preference];
        const gates = new Set();
        const blocked = new Set();
        const sensitive = new Set();
        const lit = rules?.graces ? Array.from(facts.lit).filter(id => rules.graces.has(id)).sort() : [];
        let examined = 0;
        let walk;
        function search() {
            const best = new Map();
            const pending = new Frontier(better);
            const landings = new Map();
            function offer(item) {
                const key = state(item, sensitive);
                const prior = best.get(key);
                if (prior && !better(item, prior))
                    return;
                best.set(key, item);
                pending.add(item);
            }
            offer({ node: from, score: 0, keys: facts.keys, opened: [], route: [], used: false, tie: '' });
            let travel;
            for (let c = pending.take(); c; c = pending.take()) {
                if (best.get(state(c, sensitive)) !== c)
                    continue;
                record?.(c);
                if (c.node === to) {
                    if (!c.used)
                        walk ??= c;
                    else
                        travel ??= c;
                    if (walk && travel)
                        break;
                    continue;
                }
                function extend(base, edge) {
                    if (sensitive.has(edge.to) && base.route.some(s => s.from === edge.to))
                        return;
                    const has = (id) => facts.fulfilled.has(id) || base.opened.includes(id);
                    if (edge.disabledBy && has(edge.disabledBy))
                        return;
                    const condition = edge.conditions?.find(id => !has(id));
                    if (condition) {
                        gates.add(condition);
                        blocked.add(edge.id);
                        return;
                    }
                    let { keys, opened } = base;
                    if (edge.unlock && !has(edge.unlock.id)) {
                        if (edge.unlock.keys > keys) {
                            gates.add(edge.unlock.id);
                            blocked.add(edge.id);
                            return;
                        }
                        keys -= edge.unlock.keys;
                        opened = [...opened, edge.unlock.id].sort();
                    }
                    const score = base.score + edge.cost + edge.risk * weight;
                    check(Number.isFinite(score), 'route cost');
                    offer({ node: edge.to, keys, opened, score, used: base.used || edge.kind === 'travel',
                        route: [...base.route, edge], tie: base.tie + JSON.stringify([edge.to, edge.id]) });
                }
                for (const edge of links.get(c.node) ?? []) {
                    if (examined >= budget)
                        return { state: 'budget', travel };
                    examined++;
                    extend(c, edge);
                }
                if (!lit.length || !rules?.noDeparture || travel || !facts.fulfilled.has(rules.rule)
                    || !facts.lit.has(c.node) || !rules.graces.has(c.node) || rules.noDeparture.has(c.node))
                    continue;
                // Equal-cost transfers share their first eligible departure. Save its own landing for another start.
                // 同一进度下，等价传送共用最先到达的合规出发点。该点自身留给别的起点处理。
                const visited = sensitive.size ? [...c.route.map(s => s.from), c.node].filter(n => sensitive.has(n)).sort() : [];
                const key = JSON.stringify([c.keys, c.opened, visited]);
                let remaining = landings.get(key);
                if (!remaining) {
                    remaining = new Set(lit);
                    landings.set(key, remaining);
                }
                for (const landing of remaining) {
                    if (landing === c.node)
                        continue;
                    remaining.delete(landing);
                    if (examined >= budget)
                        return { state: 'budget', travel };
                    examined++;
                    if (travelBlock(rules, facts, c.node, landing))
                        continue;
                    extend(c, { id: 'dynamic-fast-travel:' + c.node + ':' + landing, from: c.node, to: landing,
                        cost: 1, risk: 0, kind: 'travel' });
                }
            }
            return { state: 'blocked', travel };
        }
        // A transfer loop can mask a valid but dearer approach. Split only the offending node and resume.
        // 传送绕圈可能挤掉另一条可行路线。仅对重复地点区分访问历史，再沿用剩余预算查找。
        while (true) {
            const { travel, state } = search();
            const cycle = travel && repeated(travel);
            if (cycle) {
                sensitive.add(cycle);
                if (examined < budget)
                    continue;
            }
            const answer = (route) => route ?
                { state: 'available', route: route.route, score: route.score, remainingKeys: route.keys, opened: route.opened } :
                { state: examined >= budget && cycle ? 'budget' : state };
            return { walk: answer(walk), travel: answer(cycle ? undefined : travel), examined,
                gates: [...gates].sort(), blockedEdges: [...blocked].sort() };
        }
    }
    function solve(query) {
        check(label(query.to), 'destination');
        return run(query, query.to);
    }
    // A switch adds the old crossing to the current and gate-preview searches.
    // 带机关的路网还会试算旧路，需与当前走法、开门预览一起保留。
    const capacity = [...links.values()].some(group => group.some(edge => edge.disabledBy)) ? 3 : 2;
    const recent = [];
    function walkTo(query) {
        const { from, to, facts, budget, preference } = query;
        check(label(to), 'destination');
        if (facts.keys !== 0 || facts.lit.size || budget < simpleBudget)
            return solve(query).walk;
        const key = JSON.stringify([preference, budget, facts.version, [...facts.fulfilled].sort()]);
        if (recent[0]?.from !== from)
            recent.length = 0;
        const index = recent.findIndex(row => row.key === key);
        if (index > 0)
            recent.unshift(recent.splice(index, 1)[0]);
        if (index < 0) {
            const paths = new Map();
            const result = run(query, undefined, candidate => {
                if (!paths.has(candidate.node))
                    paths.set(candidate.node, candidate);
            });
            if (result.walk.state === 'budget')
                return { state: 'budget' };
            recent.unshift({ from, key, paths });
            if (recent.length > capacity)
                recent.pop();
        }
        const path = recent[0].paths.get(to);
        return path ? { state: 'available', route: path.route.slice(), score: path.score } :
            { state: 'blocked' };
    }
    // Settle all local starts in one pass. Never treat an exhausted budget as evidence of a blocked approach.
    // 一次搜索覆盖所有当地起点，超出计算预算时不把尚未查到的地点判为受阻。
    function approaches(query) {
        const costs = new Map();
        const result = run(query, undefined, ({ node, route }) => {
            if (costs.has(node))
                return;
            let meters = 0, transfers = 0;
            for (const step of route) {
                if (step.kind === 'travel')
                    transfers++;
                else
                    meters += step.cost;
            }
            costs.set(node, { meters, transfers });
        });
        return { costs, complete: result.walk.state !== 'budget', examined: result.examined };
    }
    return { solve, walkTo, approaches };
}

import {check, label, strings} from '../journey/contract.js';
import {createPlanner, type Search, type Passage} from '../journey/index.js';

type Node = {id: string; kind?: string; isGraceAnchor?: boolean};
type Edge = Pick<Passage, 'id' | 'from' | 'to' | 'cost' | 'risk'> & {
  routeable?: boolean; conditionUnknown?: boolean; requires?: string[]; keyCost?: number;
};
type Query = {
  origin: string; target: string; conditions: string[]; preference?: Search['preference'];
  keys?: number; budget?: number; mode?: 'walk' | 'travel';
  travel?: {rule: string; lit: string[]; noDeparture: string[]; noArrival: string[]};
};

function passages(ids: Set<string>, edges: Edge[]) {
  const requirements = new Set<string>();
  const links: Passage[] = [];
  for (const edge of edges) {
    const {id, from, to, cost, risk, keyCost = 0} = edge;
    if (edge.routeable === false || edge.conditionUnknown) continue;
    check(ids.has(from) && ids.has(to), 'edge endpoint');
    const conditions = strings(edge.requires ?? [], 'requires');
    for (const condition of conditions) requirements.add(condition);
    check(Number.isSafeInteger(keyCost) && keyCost >= 0, 'keyCost');
    const unlock = keyCost ? {unlock: {id: 'unlock:' + id, keys: keyCost}} : {};
    links.push({id, from, to, cost, risk, conditions, ...unlock});
  }
  return {links, requirements};
}

// Historical records change the input vocabulary only. Both formats use the same directed search.
// 历史记录只需转换字段，两个版本的路网共用同一套有向搜索。
export function replay({nodes, edges, queries}: {nodes: Node[]; edges: Edge[]; queries: Query[]}) {
  const ids = new Set<string>(), graces = new Set<string>();
  for (const {id, kind, isGraceAnchor} of nodes) {
    check(label(id) && !ids.has(id), 'node.id');
    ids.add(id);
    if (kind === 'grace' || isGraceAnchor === true) graces.add(id);
  }
  const {links, requirements} = passages(ids, edges);
  const physical = createPlanner(links, null);
  return queries.map(query => {
    const {origin: from, target: to, travel, mode = 'walk', budget = 200000, preference = 'balanced'} = query;
    check(ids.has(from) && ids.has(to), 'query endpoints');
    check(mode === 'walk' || (mode === 'travel' && travel && label(travel.rule)), 'mode');
    const fulfilled = new Set(strings(query.conditions, 'conditions'));
    const version = 'graph-v1';
    const facts = {version, fulfilled, keys: query.keys ?? Number(fulfilled.has('key')),
      lit: new Set(strings(travel?.lit ?? [], 'lit'))};
    const planner = travel ? createPlanner(links, {version, rule: travel.rule, graces,
      noDeparture: new Set(strings(travel.noDeparture, 'noDeparture')),
      noArrival: new Set(strings(travel.noArrival, 'noArrival'))}) : physical;
    const search = {from, to, budget, facts, preference};
    const result = planner.solve(search);
    const answer = result[mode];
    const available = answer.state === 'available';
    const route = available ? answer.route : [];
    const missing = new Set<string>();
    let explanationEdges = 0;
    if (mode === 'walk' && answer.state === 'blocked' && result.examined < budget) {
      const probe = physical.solve({...search, budget: budget - result.examined, facts: {...facts, fulfilled: requirements}});
      explanationEdges = probe.examined;
      if (probe.walk.state === 'available') {
        for (const step of probe.walk.route) {
          for (const id of step.conditions ?? []) if (!fulfilled.has(id)) missing.add(id);
        }
      }
    }
    return {
      state: available ? 'reachable' : answer.state === 'budget' ? 'budget_exceeded' : 'unreachable',
      nodes: [from, ...route.map(step => step.to)], edges: route.map(step => step.id),
      cost: route.reduce((sum, step) => sum + step.cost, 0), risk: route.reduce((sum, step) => sum + step.risk, 0),
      score: available ? answer.score : 0, blockedEdges: result.blockedEdges, gates: result.gates,
      expandedEdges: result.examined, explanationEdges, missingConditions: [...missing].sort(),
    };
  });
}

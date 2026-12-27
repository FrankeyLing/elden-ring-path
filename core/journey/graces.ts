import {check, label, type JourneyQuery} from './contract.js';
import {createPlanner, type Search} from './solve.js';
import type {Passage, TravelRules} from './passage.js';

type Terrain = 'intact' | 'crater';
type WalkBook = Readonly<{
  schema: 1;
  snapshotId: string;
  rulesVersion: string;
  pairs: Record<string, Record<string, string>>;
  routes: Record<string, [string, string, number, number]>;
  crater: Record<string, [string, number, number]>;
}>;
type Policy = Readonly<{
  snapshotId: string;
  rulesVersion: string;
  rule: string;
  graces: string[];
  noDeparture: string[];
  noArrival: string[];
}>;

function finiteMeters(n: number) {
  return Number.isFinite(n) && n > 0;
}

function restrictions(source: Policy | null, book: WalkBook, known: Set<string>): TravelRules | null {
  if (!source) return null;
  check(source.snapshotId === book.snapshotId && source.rulesVersion === book.rulesVersion, 'travel version');
  check(label(source.rule), 'travel rule');
  const group = (ids: string[]) => {
    check(Array.isArray(ids) && ids.every(id => known.has(id)) && new Set(ids).size === ids.length, 'travel graces');
    return new Set(ids);
  };
  return {version: source.rulesVersion, rule: source.rule, graces: group(source.graces),
    noDeparture: group(source.noDeparture), noArrival: group(source.noArrival)};
}

export function graceNetwork(book: WalkBook, version: Pick<JourneyQuery['version'], 'snapshotId' | 'rulesVersion'>,
                             ids: Iterable<string>, policy: Policy | null) {
  check(book.schema === 1 && book.snapshotId === version.snapshotId &&
    book.rulesVersion === version.rulesVersion, 'walk registry');
  const graces = new Set(ids);
  const rules = restrictions(policy, book, graces);
  const walks = new Map<string, Passage>();
  const outgoing = new Map<string, Set<string>>();
  const variants = new Set<string>();

  for (const [id, [from, to, cost, relief]] of Object.entries(book.routes)) {
    check(graces.has(from) && graces.has(to) && from !== to && book.pairs[from]?.[to] === id, 'walk direction');
    check(finiteMeters(cost) && Number.isFinite(relief) && relief >= 0, 'walk meters');
    // Relief is elevation range, never a risk rating.
    // 高差表示海拔范围，不能用它代替风险评分。
    walks.set(id, {id, from, to, cost, risk: 0});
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
    walks.set(id, {...edge, id, cost});
  }
  function network(world?: Terrain) {
    const entries = [...walks.values()].filter(edge => {
      if (variants.has(edge.id)) return world === 'crater';
      return !Object.hasOwn(book.crater, edge.id) || world === 'intact';
    });
    // Reverse only the terrain-approved walks for the origin lookup. Navigation keeps the recorded direction.
    // 反查起点时只反转当前地形允许的步行边。实际导航沿登记方向行进。
    const reversed = entries.map(edge => ({...edge, from: edge.to, to: edge.from}));
    return {forward: createPlanner(entries, rules), incoming: createPlanner(reversed, null)};
  }

  const stable = network();
  const intact = network('intact');
  const crater = network('crater');
  function planners(world?: Terrain) {
    check(world === undefined || world === 'intact' || world === 'crater', 'terrain');
    return world === 'crater' ? crater : world === 'intact' ? intact : stable;
  }
  function solve(query: Search, world?: Terrain) {
    check(graces.has(query.from) && graces.has(query.to), 'grace endpoints');
    return planners(world).forward.solve(query);
  }
  function approaches(query: Omit<Search, 'to'>, world?: Terrain) {
    check(graces.has(query.from), 'grace start');
    return planners(world).forward.approaches(query);
  }
  function walkingOrigins(to: string, budget: number, world?: Terrain) {
    check(graces.has(to), 'grace destination');
    return planners(world).incoming.approaches({
      from: to, budget, preference: 'balanced',
      facts: {version: version.rulesVersion, keys: 0, lit: new Set<string>(), fulfilled: new Set<string>()},
    });
  }

  function direct(from: string, to: string, terrain?: Terrain) {
    const id = book.pairs[from]?.[to];
    if (!id) return;
    const change = book.crater[id];
    if (change && !terrain) return {state: 'terrain', intact: walks.get(id)!, crater: walks.get(change[0])!} as const;
    check(!terrain || (change && (terrain === 'crater' || terrain === 'intact')), 'terrain');
    return {state: 'available', edge: walks.get(change && terrain === 'crater' ? change[0] : id)!} as const;
  }
  return {rules, solve, approaches, walkingOrigins, direct, byId: (id: string) => walks.get(id),
    starts: () => new Set(outgoing.keys()), destinations: (id: string) => new Set(outgoing.get(id))};
}

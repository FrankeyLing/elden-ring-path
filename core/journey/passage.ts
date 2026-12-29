import {check, label} from './contract.js';

export type TravelRules = Readonly<{
  version: string;
  rule: string;
  graces: ReadonlySet<string>;
  noDeparture: ReadonlySet<string>;
  noArrival: ReadonlySet<string>;
}>;
export type Facts = Readonly<{
  version: string;
  lit: ReadonlySet<string>;
  fulfilled: ReadonlySet<string>;
  keys: number;
}>;
export type Passage = Readonly<{
  id: string;
  from: string;
  to: string;
  cost: number;
  risk: number;
  conditions?: readonly string[];
  disabledBy?: string;
  reverseOf?: string;
  unlock?: Readonly<{id: string; keys: number}>;
}>;
export type Step = Passage & {kind: 'walk' | 'travel'};

export function travelBlock(rules: TravelRules | null, facts: Facts, from: string, to: string) {
  if (!rules || !label(rules.version) || rules.version !== facts.version || !label(rules.rule)
      || !rules.graces || !rules.noDeparture || !rules.noArrival) return 'rules';
  if (from === to) return 'same';
  if (!rules.graces.has(from) || !rules.graces.has(to)) return 'unknown';
  if (rules.noDeparture.has(from)) return 'departure';
  if (rules.noArrival.has(to)) return 'arrival';
  if (!facts.lit.has(from)) return 'unlit-departure';
  if (!facts.lit.has(to)) return 'unlit-arrival';
  if (!facts.fulfilled.has(rules.rule)) return 'condition';
  return null;
}

export function indexPassages(edges: Iterable<Passage>) {
  const byStart = new Map<string, Step[]>();
  const ids = new Set<string>();
  for (const edge of edges) {
    const {id, from, to, cost, risk, unlock, conditions} = edge;
    check(label(id) && !id.startsWith('dynamic-fast-travel:') && !ids.has(id), 'passage.id');
    check(label(from) && label(to) && from !== to, id + '.endpoints');
    check(Number.isFinite(cost) && cost >= 0 && Number.isFinite(risk) && risk >= 0, id + '.cost');
    check(!unlock || (label(unlock.id) && Number.isSafeInteger(unlock.keys) && unlock.keys >= 0), id + '.keys');
    check(!conditions || (Array.isArray(conditions) && conditions.every(label)), id + '.conditions');
    check(edge.disabledBy === undefined || label(edge.disabledBy), id + '.disabledBy');
    ids.add(id);
    const list = byStart.get(from) ?? [];
    list.push({...edge, kind: 'walk'});
    byStart.set(from, list);
  }
  return byStart;
}

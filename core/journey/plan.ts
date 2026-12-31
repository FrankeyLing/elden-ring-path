import {acceptJourney, type JourneyResult} from './answers.js';
import {check, createJourneyQuery, sameTarget, type Assessment, type JourneyCatalog, type JourneyQuery,
  type Section, type SectionRef} from './contract.js';
import {travelBlock, type Facts, type Step} from './passage.js';
import type {graceNetwork} from './graces.js';
import type {createCatalog} from '../catalog/index.js';

type Places = ReturnType<typeof createCatalog>;
type Network = ReturnType<typeof graceNetwork>;
type Version = Pick<JourneyCatalog, 'version' | 'audience'>;
type Options = {facts: Facts; budget: number; world?: 'intact' | 'crater'};

function grace(places: Places, id: string) {
  const row = places.grace(id);
  check(row, 'unknown grace');
  return {nodeId: id, layer: row.position?.layer ?? 'unmapped', name: row.name};
}

function ref(id: string, sectionId: string): SectionRef {
  return {routeId: id, sectionId, direction: 'forward'};
}

function reference(step: Step) {
  if (step.reverseOf) return {routeId: step.reverseOf, sectionId: 'approach', direction: 'reverse'} as const;
  return ref(step.id, step.kind === 'travel' ? 'travel' : 'approach');
}

function travelEndpoints(id: string) {
  const match = /^dynamic-fast-travel:([^:]+):([^:]+)$/.exec(id);
  if (!match) return;
  return {from: match[1]!, to: match[2]!};
}

// The same lookup validates proposed paths and incoming shares without importing anyone's progress.
// 规划结果和分享预览共用路段核对入口，不导入分享者的进度。
export function journeyCatalog(edition: Version, places: Places, graph: Network): JourneyCatalog {
  function selection(target: JourneyQuery['target']) {
    const value = places.getBySite(target.itemId, target.siteId);
    if (value) sameTarget(target, value.target);
    return value;
  }
  function destination(target: JourneyQuery['target']) {
    const result = selection(target);
    if (!result) return;
    const {site} = result;
    const approach = site.access.approach === 'unverified' ? {unverifiedApproach: true} :
      site.access.landing ? {requiresPortal: true} : {};
    return {localOrigin: site.access.origin, ...approach, endpoint: {nodeId: site.siteId, layer: site.position.layer}};
  }
  function section(segment: SectionRef, target: JourneyQuery['target']): Section | undefined {
    const {routeId, sectionId, direction} = segment;
    if (direction === 'reverse' && sectionId !== 'approach') return;
    if (sectionId === 'pickup') {
      const pickup = selection(target);
      if (!pickup || routeId !== (pickup.site.access.routeId ?? 'here-' + pickup.site.siteId)) return;
      const {source, site} = pickup;
      const from = grace(places, site.access.origin);
      const to = destination(target)!.endpoint;
      return {kind: from.layer === to.layer && !site.access.landing ? 'walk' : 'transition', from, to, walkingMeters: site.access.meters,
        landmark: site.name, action: source.action, conditions: source.requirements, warnings: []};
    }
    const travel = sectionId === 'travel';
    const road = direction === 'reverse' ? graph.returning(routeId) : graph.byId(routeId);
    if (direction === 'forward' && road?.reverseOf) return;
    const edge = travel ? travelEndpoints(routeId) : road;
    if (!edge || (!travel && sectionId !== 'approach')) return;
    const from = grace(places, edge.from), to = grace(places, edge.to);
    if (travel) {
      const rules = graph.rules;
      if (!rules || !rules.graces.has(edge.from) || !rules.graces.has(edge.to) ||
          rules.noDeparture.has(edge.from) || rules.noArrival.has(edge.to)) return;
      return {kind: 'travel', from, to, walkingMeters: 0, landmark: to.name, warnings: [],
        conditions: [rules.rule], action: '从「' + from.name + '」传送至「' + to.name + '」'};
    }
    return {kind: 'walk', from, to, walkingMeters: road!.cost, landmark: to.name,
      action: '沿路前往「' + to.name + '」', warnings: [], conditions: graph.requirements(routeId).gates};
  }
  return {version: edition.version, audience: edition.audience, destination, section};
}

export function planPickup(query: JourneyQuery, edition: Version, places: Places, graph: Network, options: Options) {
  const current = createJourneyQuery(query);
  const {origin, target, preference} = current;
  const {facts, budget, world} = options;
  check(preference === 'balanced' || preference === 'safe' || preference === 'fast', 'preference');
  check(facts.version === current.version.rulesVersion && current.version.manifest === edition.version.manifest, 'facts.version');
  const destination = places.getBySite(target.itemId, target.siteId);
  check(destination, 'pickup');
  sameTarget(target, destination.target);
  const {site, source} = destination;
  const local = site.access.origin;
  const pickup = ref(site.access.routeId ?? 'here-' + site.siteId, 'pickup');
  // A local guide may preview a sealed approach. Mark it reachable only after its conditions hold.
  // 当地攻略可以预览未解锁的路线，通行条件满足后才能标成可达。
  const pending = graph.pending(pickup.routeId, world, facts.fulfilled);
  const assessment: Assessment = {reachable: pending || site.access.level === 'recorded' || site.access.landing ? null : true, claimable: null,
    reasons: [...source.requirements, source.finish]};
  const accept = (answers: JourneyResult['answers']) => acceptJourney(current, {
    query: current, journeyId: [current.version.manifest, current.sequence, target.siteId].join('/'), answers,
  }, journeyCatalog(edition, places, graph));
  if (!origin) return accept({local: {state: 'available', target, refs: [pickup], assessment}});

  const result = graph.solve({from: origin, to: local, facts, budget, preference}, world);
  function option(mode: 'walk' | 'travel') {
    if (mode === 'walk' && site.access.landing)
      return {state: 'incomplete' as const, target, reason: site.access.approach === 'unverified' ? 'missing-approach' : 'waygate',
        alternativeOrigin: local};
    if (pending) return {state: 'incomplete' as const, target, reason: pending, alternativeOrigin: local};
    const answer = result[mode];
    if (answer.state === 'available')
      return {state: 'available' as const, target, refs: [...answer.route.map(reference), pickup], assessment};
    if (answer.state === 'budget') return {state: 'budget' as const, target, reason: 'budget'};
    if (mode === 'travel') {
      const reason = travelBlock(graph.rules, facts, origin!, local) ?? 'no-transfer';
      return {state: 'blocked' as const, target, reason};
    }
    return {state: 'incomplete' as const, target, reason: 'missing-approach', alternativeOrigin: local};
  }
  return accept({walk: option('walk'), travel: option('travel')});
}

import {type Document, type Layer, type Site, checkCatalog} from '../catalog/schema.js';
import type {OpenEdition} from '../release/index.js';
import {readTrack, reverseStep, type Track} from './connect.js';
import {check} from './contract.js';
import {graceNetwork} from './graces.js';
import type {Passage} from './passage.js';
import {createPlanner} from './solve.js';

type Network = ReturnType<typeof graceNetwork>;
type Terrain = Parameters<Network['walkingEdges']>[0];
type Walk = {origin: string; sites: string[]};
type Anchor = {node: string; before: string; after: string; branch: boolean};
type Visit = {anchor: Anchor; index: number; meters: number; barriers: number};
type Segment = {routeId: string; origin: string; first: number; last: number};
type Road = Passage & {segment?: Segment};

// A shared prefix has no choice until its neighbours differ. Retain just the turn and the
// offsets needed to recover every intermediate point, including actions between floors.
// 共用道路到前后相邻点发生变化时才分岔。保留岔口和原轨迹下标，换层动作也能按原顺序展开。
function junctions() {
  const anchors = new Map<string, Anchor>();
  const lines: {id: string; walk: Walk; depart: boolean; visits: Visit[]}[] = [];
  function add(track: Track, walk: Walk) {
    const {stops, evidence, trace: {id}} = track;
    check(evidence.links.every(link => link.forward), 'incomplete pickup walk');
    const visits: Visit[] = [];
    let barriers = 0;
    for (const [index, stop] of stops.entries()) {
      if (index && !reverseStep(track, index).allowed) barriers++;
      const last = index === stops.length - 1;
      if (index && !last && !stop.key) continue;
      // Distinct approaches may carry distinct door rules. Only registered passages
      // may switch between their origins, even where their coordinates coincide.
      // 不同入口可能受不同机关约束。跨入口须走已核准的通道，坐标相同也不直接接通。
      // A comparison across editions must locate the same fork even if pack order changes.
      // 两版分包顺序可能不同，断路复验须按同一处岔口定位。
      const key = index ? '@' + JSON.stringify([walk.origin, stop.key ?? [id, index], stop.position]) : walk.origin;
      const prior = anchors.get(key);
      const anchor = prior ?? {node: key,
        before: '', after: '', branch: !index};
      if (!prior) anchors.set(key, anchor);
      const previous = visits.at(-1)?.anchor;
      if (previous) {
        if (previous.after && previous.after !== anchor.node) previous.branch = true;
        if (anchor.before && anchor.before !== previous.node) anchor.branch = true;
        previous.after = anchor.node;
        anchor.before = previous.node;
      }
      if (last) anchor.branch = true;
      visits.push({index, anchor, barriers, meters: stop.distance});
    }
    lines.push({id, walk, visits, depart: evidence.canDepart});
  }

  function roads(network: Network) {
    const best = new Map<string, Road>();
    for (const {id, walk, visits, depart} of lines) {
      network.checkThresholds(id, visits.at(-1)!.index + 1);
      function part(a: Visit, b: Visit) {
        const from = a.anchor.node, to = b.anchor.node;
        if (from === to) return;
        const cost = Math.abs(b.meters - a.meters);
        const conditions = network.requirements(id, [a.index, b.index]).gates;
        const key = JSON.stringify([from, to, conditions]);
        const prior = best.get(key);
        const name = id + '/' + a.index + '/' + b.index;
        if (prior && (prior.cost < cost || (prior.cost === cost && prior.id <= name))) return;
        best.set(key, {id: name, from, to, cost, risk: 0, conditions,
          segment: {routeId: id, origin: walk.origin, first: a.index, last: b.index}});
      }
      let start = visits[0]!;
      for (const end of visits) {
        if (!end.anchor.branch || start === end) continue;
        part(start, end);
        if (depart && end.barriers === start.barriers) part(end, start);
        start = end;
      }
      const conditions = network.requirements(id, [start.index, start.index]).gates;
      for (const site of walk.sites) {
        for (const edge of access(site, start.anchor.node, depart, conditions)) best.set(edge.id, edge);
      }
    }
    return best.values();
  }
  return {add, roads};
}

// Co-located rewards retain separate permissions to depart.
// 即使几件物品共用站位，每件物品也单独核对出发许可。
function* access(site: string, node: string, depart: boolean, conditions: readonly string[]) {
  const arrival = {id: 'arrive:' + site, from: node, to: site, conditions, cost: 0, risk: 0};
  yield arrival;
  if (depart) yield {...arrival, id: 'leave:' + site, from: site, to: node};
}

export async function openFootpaths(edition: OpenEdition, layer: Layer, world?: Terrain, signal?: AbortSignal) {
  const catalog = await edition.registry('catalog', signal) as unknown as Document;
  checkCatalog(catalog, edition.version.snapshotId, edition.audience);
  const book = await edition.registry('grace-walks', signal) as Parameters<typeof graceNetwork>[0];
  const network = graceNetwork(book, edition.version, catalog.graces.map(g => g.id), null);
  function* sites() {
    for (const source of catalog.sources) yield* source.sites;
  }
  return buildPaths(edition, network, {layer, graces: catalog.graces, sites: sites(), world, signal});
}

// The player supplies the chosen approaches. The auditor streams the entire plane through
// the same junction builder. Only a live query retains its tracks for rendering.
// 玩家只传入选中的两端，检查工具传入整个位面的地点。二者共用岔口判断，只有玩家查路时保留绘图轨迹。
type Scope = {
  layer: Layer; graces: Document['graces']; sites: Iterable<Site>; world?: Terrain; signal?: AbortSignal | undefined;
};

export async function selectedFootpaths(edition: OpenEdition, network: Network, scope: Scope) {
  const tracks = new Map<string, Track>();
  const {walk} = await buildPaths(edition, network, scope, tracks);
  return {walk, tracks};
}

async function buildPaths(edition: OpenEdition, network: Network,
                          {layer, graces, sites, world, signal}: Scope, tracks?: Map<string, Track>) {
  const endpoints = new Set(graces.filter(g => g.position?.layer === layer).map(g => g.id));
  check(endpoints.size, 'unknown walking layer');
  const edges: Road[] = [...network.walkingEdges(world)].filter(e => endpoints.has(e.from) && endpoints.has(e.to));
  const walks = new Map<string, Walk>();
  for (const {access: a, siteId, position} of sites) {
    if (position.layer !== layer || a.level === 'recorded') continue;
    check(endpoints.has(a.origin) && !endpoints.has(siteId), 'invalid walking endpoint');
    if (a.level === 'here') {
      edges.push(...access(siteId, a.origin, true, []));
    } else {
      check(a.routeId, 'missing pickup walk');
      const terrain = network.requirements(a.routeId).terrain;
      if (terrain && terrain !== world) continue;
      const walk = walks.get(a.routeId) ?? {origin: a.origin, sites: [] as string[]};
      check(walk.origin === a.origin, 'mixed walking origins');
      walk.sites.push(siteId);
      walks.set(a.routeId, walk);
    }
    endpoints.add(siteId);
  }
  const paths = junctions();
  for await (const id of edition.routeOrder(walks.keys(), signal)) {
    const walk = walks.get(id)!;
    const track = await readTrack(edition, id, walk.origin, signal);
    paths.add(track, walk);
    tracks?.set(id, track);
  }
  signal?.throwIfAborted();
  for (const road of paths.roads(network)) edges.push(road);
  return walkingIndex(edition.version.rulesVersion, endpoints, edges);
}

function walkingIndex(version: string, endpoints: Set<string>, edges: Road[]) {
  const planner = createPlanner(edges, null);
  const budget = Math.max(1, edges.length);
  function walk(from: string, to: string, fulfilled: ReadonlySet<string>) {
    if (!endpoints.has(from) || !endpoints.has(to)) return {state: 'missing'} as const;
    const facts = {version, fulfilled, keys: 0, lit: new Set<string>()};
    const path = planner.walkTo({from, to, preference: 'balanced', facts, budget});
    if (path.state !== 'available') return path;
    return {state: path.state, meters: path.score, roads: path.route as Road[]};
  }
  return {walk, endpoints: () => endpoints.values(), roads: () => edges.values()};
}

import {openEdition, webSource} from '../../core/dist/release/index.js';
import {graceNetwork, loadPath, planPickup} from '../../core/dist/journey/index.js';
import {createCatalog} from '../../core/dist/catalog/index.js';

let edition, guide, catalog, network;
const requests = new Map();

async function open({root, pin}, signal) {
  edition = await openEdition(webSource(new URL(root)), pin, signal);
  guide = await edition.registry('player-guide', signal);
  const featured = Object.values(guide.guides).map(({entity, members}) => ({id: entity, name: members[entity].zh}));
  return {assets: guide.assets, featured, version: edition.version};
}

async function loadIndex(signal) {
  const data = await edition.registry('catalog', signal);
  catalog = createCatalog(data, edition.version.snapshotId, edition.audience);
  const claims = new Set(), sites = [];
  for (const row of data.sources) {
    if (row.taskClaimId) claims.add(row.taskClaimId);
    for (const site of row.sites) {
      claims.add(site.claimId);
      sites.push(site.siteId);
    }
  }
  return {graces: data.graces, items: data.items.map(row => row.id), claims: [...claims], sites};
}

function detail({itemId, offset, ...requested}) {
  const item = catalog.named(itemId);
  if (!item) return {state: 'missing'};
  if (item.kind === 'grace') return {state: 'grace', item};
  const specific = requested.siteId || requested.sourceId || requested.claimId;
  const tasks = catalog.sources(itemId).filter(row => !row.sites.length);
  const batch = specific ? null : catalog.choicePage(itemId, {}, offset);
  if (batch && batch.total !== 1) return options('choose', batch.rows, batch.total);
  const result = catalog.resolve({itemId, ...requested});
  if (result.state !== 'resolved') {
    const {candidates} = result;
    return options(result.state, candidates.slice(offset, offset + 30), candidates.length);
  }
  const {source, target, site} = result.value;
  const {sites, ...grant} = source;
  return {state: 'resolved', item, grant, target, site, origin: catalog.grace(site.access.origin)};

  function options(state, rows, total) {
    const choices = rows.map(({target, site, source}) => ({
      target, site, method: source.method, title: source.title, origin: catalog.grace(site.access.origin),
    }));
    return {state, item, choices, tasks, total, offset};
  }
}

async function networkForEdition(signal) {
  if (!network) {
    const walks = await edition.registry('grace-walks', signal);
    network = graceNetwork(walks, edition.version, Object.keys(guide.graces), guide.travelPolicy ?? null);
  }
  return network;
}

async function march({routeId, depart, destination, world, then}, signal) {
  const graph = await networkForEdition(signal);
  const link = routeId && graph.byId(routeId);
  if (routeId && (!link || depart && depart !== link.from || destination && destination !== link.to))
    return {state: 'missing'};
  const from = link?.from ?? depart, to = link?.to ?? destination;
  const origin = catalog.grace(from), item = catalog.grace(to);
  if (!origin?.position || !item?.position) return {state: 'missing'};
  const route = graph.direct(from, to);
  if (!route || (routeId && ![route.edge?.id, route.intact?.id].includes(routeId))) return {state: 'missing'};
  if (route.state === 'terrain' && !world) return {...route, origin, item};
  if (route.state === 'available' && world) return {state: 'missing'};
  const {edge} = graph.direct(from, to, world);
  const site = {position: item.position, access: {routeId: edge.id, meters: edge.cost, origin: edge.from}};
  let continuation;
  if (then?.split('~').length === 3) {
    const follow = catalog.bookmark(then);
    if (follow.state === 'resolved' && follow.value.site.access.origin === to) continuation = follow.value.target;
  }
  return {state: 'march', origin, item, site, edge, then, continuation};
}

async function plan(data, signal) {
  const graph = await networkForEdition(signal);
  const {version} = edition;
  const {origin, revision, target, sequence, lit, available, world, mode} = data;
  const fulfilled = available && graph.rules ? [graph.rules.rule] : [];
  const facts = {version: version.rulesVersion, lit: new Set(lit), fulfilled: new Set(fulfilled), keys: 0};
  const query = {origin, revision, target, sequence, preference: 'balanced', version};
  const options = {facts, world, budget: 200000};
  const result = planPickup(query, edition, catalog, graph, options);
  const chosen = result.answers[mode];
  const active = chosen?.state === 'available' ? chosen :
    result.answers.local ?? planPickup({...query, origin: null}, edition, catalog, graph, options).answers.local;
  const path = active.path;
  const loaded = await loadPath(path, edition, signal);
  const parts = loaded.map(({section, trace}) => ({
    section, origin: catalog.grace(section.from.nodeId), arrival: catalog.grace(section.to.nodeId),
    trace: trace && {id: trace.id, parts: trace.parts.map(({points}) => ({points})),
      guide: trace.guide, receipt: trace.receipt},
  }));
  return {mode: path.mode, parts, meters: path.walkingMeters, answers: result.answers,
    origin: origin && catalog.grace(origin), available, revision};
}

async function query(action, data, signal) {
  switch (action) {
    case 'open': return open(data, signal);
    case 'catalog': return loadIndex(signal);
    case 'plane': return edition.resource('maps/' + guide.assets[data][0].slice('/assets/maps/'.length), signal);
    case 'search': return catalog.search(data.text, data.filters, data.offset);
    case 'graces': {
      const {term, area, walkable, from} = data;
      const graph = await networkForEdition(signal);
      const served = from ? graph.destinations(from) : graph.starts();
      const rows = catalog.graceList(term, area, walkable || from ? served : undefined);
      return rows.map(row => ({id: row.id, connected: served.has(row.id)}));
    }
    case 'march': return march(data, signal);
    case 'plan': return plan(data, signal);
    case 'link': {
      const graph = await networkForEdition(signal);
      const edge = graph.byId(data.id);
      if (!edge || edge.from !== data.from || edge.to !== data.to) throw new Error('Invalid approach');
      return edition.route(edge.id, edge.from, signal);
    }
    case 'detail': return detail(data);
    default: throw new TypeError('Unknown request');
  }
}

self.onmessage = async ({data: {action, id, data}}) => {
  if (action === 'cancel') {
    requests.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(id, controller);
  try {
    const result = await query(action, data, controller.signal);
    if (!controller.signal.aborted) self.postMessage({id, result}, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (error) {
    self.postMessage({id, error: {code: error.code, message: error.message}});
  } finally {
    requests.delete(id);
  }
};

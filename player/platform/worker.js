import {openEdition, webSource} from '../../core/dist/release/index.js';
import {createCatalog} from '../../core/dist/catalog/index.js';

let edition, guide, catalog;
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
  const claims = new Set();
  for (const row of data.sources) {
    if (row.taskClaimId) claims.add(row.taskClaimId);
    for (const site of row.sites) claims.add(site.claimId);
  }
  return {graces: data.graces, items: data.items.map(row => row.id), claims: [...claims]};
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

async function query(action, data, signal) {
  switch (action) {
    case 'open': return open(data, signal);
    case 'catalog': return loadIndex(signal);
    case 'plane': return edition.resource('maps/' + guide.assets[data][0].slice('/assets/maps/'.length), signal);
    case 'search': return catalog.search(data.text, data.filters, data.offset);
    case 'detail': return detail(data);
    case 'walk': {
      const selection = catalog.resolve(data);
      if (selection.state !== 'resolved') throw new Error('Invalid pickup');
      const {routeId, origin} = selection.value.site.access;
      return routeId ? edition.route(routeId, origin, signal) : null;
    }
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

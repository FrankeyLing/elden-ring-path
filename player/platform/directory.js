import {recordId} from '../../core/dist/catalog/index.js';
import {anchorValue} from '../views/landmarks.js';

// All views point back to the same binding. Keep only references when building reverse lookups.
// 地图、领取记录和目录都指向同一个领取点。反向索引只保留引用。
export function directoryFor(catalog, sources) {
  const starts = new Map(), sites = new Map(), tasks = new Map();
  for (const source of sources) {
    if (!source.sites.length) {
      for (const id of source.items) tasks.set(recordId(source, id), {source, id});
    }
    for (const site of source.sites) {
      sites.set(site.siteId, site.access);
      const key = site.access.origin;
      if (!starts.has(key)) starts.set(key, new Map());
      const groups = starts.get(key);
      if (!groups.has(source.sourceId)) groups.set(source.sourceId, {source, sites: []});
      groups.get(source.sourceId).sites.push(site);
    }
  }
  function* approaches(origin) {
    const groups = starts.get(origin);
    if (groups) for (const group of groups.values()) yield* group.sites;
  }
  function counts() {
    return Object.fromEntries([...starts].map(([id, groups]) => [id, groups.size]));
  }

  function groupsFor(grace) {
    const groups = starts.get(grace);
    if (!groups) return [];
    return [...groups.values()].map(({source, sites}) => ({
      id: source.sourceId, name: source.title, method: source.method,
      sites: sites.map(site => ({name: site.name, meters: site.access.meters, position: site.position,
        choices: catalog.itemsAt(site.siteId).map(id => {
          const {target, recordId} = catalog.getBySite(id, site.siteId);
          return {name: catalog.atSite(id, site.siteId).name, target, recordId};
        })})).sort((a, b) => a.meters - b.meters),
    })).sort((a, b) => a.sites[0].meters - b.sites[0].meters || a.id.localeCompare(b.id));
  }

  function journeyLabel(value, site, network, returning) {
    const mark = anchorValue(value);
    const [routeId, part, point] = JSON.parse(mark);
    const leg = returning.has(value) ? network.returning(routeId) : network.byId(routeId);
    const from = catalog.grace(leg?.from ?? site.access.origin);
    const to = leg && catalog.grace(leg.to);
    const route = from?.name && to?.name ? from.name + ' 至 ' + to.name :
      from?.name ? '从' + from.name + '出发' : '当地路线';
    return route + ' · 第 ' + (part + 1) + ' 段第 ' + (point + 1) + ' 个路点' +
      (value === mark ? '（已到达）' : '（上次查看）');
  }

  function ledger(rows, network, returning = new Set()) {
    const active = new Map(rows.filter(r => r.kind === 'claim' || r.kind === 'mausoleum').map(r => [r.id, r.value]));
    const groups = [];
    const seen = new Set();
    for (const {kind, id, before, after} of rows) {
      if (kind !== 'journey') continue;
      const item = catalog.itemsAt(id)[0];
      const {site} = catalog.getBySite(item, id);
      const marks = new Map();
      for (const value of [before, after]) {
        if (value) marks.set(value, journeyLabel(value, site, network, returning));
      }
      groups.push({recordId: id, name: site.name, marks});
    }
    for (const [id, {source, id: itemId}] of tasks) {
      if (active.has(id)) {
        groups.push({recordId: id, name: source.title, itemId, method: source.method});
        seen.add(id);
      }
    }
    const historical = new Set([...active.keys()].filter(id => catalog.previousClaims.has(id)));
    if (active.size > seen.size) {
      for (const siteId of sites.keys()) {
        for (const itemId of catalog.itemsAt(siteId)) {
          const {source, site, target, recordId} = catalog.getBySite(itemId, siteId);
          if (historical.delete(site.claimId)) {
            const items = catalog.itemsAt(siteId).map(id => ({id, name: catalog.atSite(id, siteId).name}));
            groups.push({recordId: site.claimId, name: source.title, place: site.name, items});
          }
          if (!active.has(recordId) || seen.has(recordId)) continue;
          if (site.mausoleumId && active.get(recordId) && itemId !== active.get(recordId)) continue;
          seen.add(recordId);
          const name = catalog.atSite(itemId, siteId).name;
          const size = source.details.mode === 'group' ? catalog.itemsAt(siteId).length : 1;
          groups.push({recordId, target, name: size > 1 ? name + '等 ' + size + ' 件' : name,
            method: source.method, place: site.name, used: !!site.mausoleumId});
        }
      }
    }
    return groups;
  }
  return {sites, counts, groupsFor, approaches, ledger};
}

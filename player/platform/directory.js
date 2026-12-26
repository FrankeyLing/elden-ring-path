import {recordId} from '../../core/dist/catalog/index.js';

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
          return {name: catalog.named(id).name, target, recordId};
        })})).sort((a, b) => a.meters - b.meters),
    })).sort((a, b) => a.sites[0].meters - b.sites[0].meters || a.id.localeCompare(b.id));
  }

  function ledger(rows) {
    const active = new Map(rows.filter(r => r.kind === 'claim' || r.kind === 'mausoleum').map(r => [r.id, r.value]));
    const groups = [];
    const seen = new Set();
    for (const [id, {source, id: itemId}] of tasks) {
      if (active.has(id)) groups.push({name: source.title, itemId, method: source.method});
    }
    if (active.size) {
      for (const siteId of sites.keys()) {
        for (const itemId of catalog.itemsAt(siteId)) {
          const {source, site, target, recordId} = catalog.getBySite(itemId, siteId);
          if (!active.has(recordId) || seen.has(recordId)) continue;
          if (site.mausoleumId && itemId !== active.get(recordId)) continue;
          seen.add(recordId);
          const name = catalog.named(itemId).name;
          const size = source.details.mode === 'group' ? catalog.itemsAt(siteId).length : 1;
          groups.push({target, name: size > 1 ? name + '等 ' + size + ' 件' : name,
            method: source.method, place: site.name, used: !!site.mausoleumId});
        }
      }
    }
    return groups;
  }
  return {sites, counts, groupsFor, ledger};
}

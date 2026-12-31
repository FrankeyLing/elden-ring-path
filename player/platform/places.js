// A historical shortcut must still resolve to the documented site and its actual reward.
// 旧快捷入口必须能还原到登记地点，并且该地点会发放指定的奖励。
export function indexFeatured(book, catalog) {
  const bySite = new Map(), entries = {};
  for (const [key, row] of Object.entries(book.guides)) {
    const {entity, siteId, sourceId, routeId, origin, memberOrder, guide} = row;
    if (bySite.has(siteId) || !memberOrder.includes(entity)) throw new Error('Ambiguous featured pickup');
    for (const item of memberOrder) {
      const binding = catalog.getBySite(item, siteId);
      if (!binding || binding.source.sourceId !== sourceId || binding.site.access.routeId !== routeId ||
          binding.site.access.origin !== origin) throw new Error('Stale featured pickup');
    }
    bySite.set(siteId, row);
    entries[key] = {itemId: entity, siteId, sourceId, members: memberOrder, name: guide.name};
  }
  const featured = book.order.map(id => ({id, name: entries[id].name}));
  return {entries, featured, bySite};
}

const defaultLimit = 300000;

export function searchLimit(value = defaultLimit) {
  if (!Number.isSafeInteger(value) || value < 1 || value > defaultLimit)
    throw Object.assign(new RangeError('Invalid search limit'), {code: 'configuration'});
  return value;
}

export function localAccess(source, selection, graph, budget) {
  const {origin, revision, lit, available, world} = selection;
  const facts = {version: source.rulesVersion, lit: new Set(lit), keys: 0,
    fulfilled: new Set(selection.opened)};
  if (available && graph.rules) facts.fulfilled.add(graph.rules.rule);
  return {origin, revision, facts, world, preference: 'balanced', budget};
}

export function disambiguate(rows) {
  const groups = new Map(), seen = new Set();
  for (const {site} of rows) {
    if (site.sameSpot && seen.has(site.sameSpot)) continue;
    if (site.sameSpot) seen.add(site.sameSpot);
    const key = JSON.stringify([site.position.layer, site.area, site.name, site.access.origin]);
    const group = groups.get(key) ?? [];
    group.push(site);
    groups.set(key, group);
  }
  const hints = new Map();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = group.sort((a, b) => a.position.point[1] - b.position.point[1] ||
      a.position.point[0] - b.position.point[0] || a.siteId.localeCompare(b.siteId));
    sorted.forEach((site, i) => hints.set(site.sameSpot ?? site.siteId, '从北数第 ' + (i + 1) + ' 处'));
  }
  for (const {site} of rows) {
    if (site.sameSpot && hints.has(site.sameSpot)) hints.set(site.siteId, hints.get(site.sameSpot));
  }
  return hints;
}

export function stagesFor(catalog, itemId) {
  return catalog.named(itemId)?.sequence?.map(({source, action}) => {
    const step = catalog.resolve({itemId, sourceId: source});
    if (step.state !== 'resolved') throw new Error('Missing stage location');
    return {action, siteId: step.value.site.siteId, recordId: step.value.recordId};
  });
}

export function listPlaces(catalog, item, offset, selection, access, graph, filters = {}) {
  const {unclaimed, guided, origins, claims} = selection;
  const {origin, facts, world, preference, budget} = access;
  const reach = origin && graph.approaches({from: origin, facts, preference, budget}, world);
  if (reach && !reach.complete)
    throw Object.assign(new Error('Incomplete origin sweep'), {code: 'budget', examined: reach.examined});
  const costs = reach?.costs;
  const current = site => !graph.unavailable?.(site.access.origin, site.access.routeId);
  const ready = site => current(site) && !site.access.landing && !graph.pending(site.access.routeId, world, facts.fulfilled);
  const terrainOf = site => graph.requirements(site.access.routeId).terrain;
  const batch = catalog.choicePage(item.id, filters, offset, 30, {
    groupScenes: true,
    matchesScene: world && (site => {
      const terrain = terrainOf(site);
      return !terrain || terrain === world;
    }),
    usedMausoleums: new Set(selection.used),
    excludeClaims: unclaimed ? new Set([...claims, ...selection.used]) : undefined,
    origins: origins && origin ? new Set([origin]) : undefined,
    approaches: costs,
    guided: guided ? site => current(site) && (site.access.level === 'here' || !!site.access.routeId) &&
      (!origin || costs.has(site.access.origin) && ready(site)) : undefined,
  });
  const hints = batch.rows.length > 1 ? disambiguate(catalog.choices(item.id, filters)) : new Map();
  const describe = ({target, site, source, recordId}) => ({
    target, site, recordId, method: source.method, title: source.title, origin: catalog.grace(site.access.origin),
    form: !filters.form && catalog.forms(item.id).length ? catalog.atSite(item.id, site.siteId).name : undefined,
    terrain: site.sameSpot ? terrainOf(site) : undefined,
    hint: hints.get(site.siteId), approach: ready(site) ? costs?.get(site.access.origin) : undefined,
  });
  // Prefer the departure scene among the already eligible aliases. A direct link keeps its exact site.
  // 同址分组只在已通过筛选的记录中优先显示起点所在场景，直接链接仍按原地点打开。
  const first = selection.fromSite && catalog.itemsAt(selection.fromSite)[0];
  const start = first && catalog.getBySite(first, selection.fromSite)?.site.access;
  const choices = batch.rows.map(row => {
    if (!row.alternatives) return describe(row);
    const peers = [row, ...row.alternatives];
    const current = start?.landing && peers.find(({site}) =>
      site.access.origin === start.origin && site.access.landing === start.landing);
    const chosen = current || row;
    return {...describe(chosen), alternatives: peers.filter(peer => peer !== chosen).map(describe)};
  });
  return {choices, examined: reach?.examined, total: batch.total, recovered: batch.recovered, offset, from: origin && catalog.grace(origin)};
}

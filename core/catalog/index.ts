import {indexNames, type Named} from './names.js';
import {checkCatalog, type Document, type Grace, type Layer, type Site, type Source} from './schema.js';
import type {Target} from '../journey/index.js';
import type {OpenEdition} from '../release/index.js';

export {nameKey, indexNames, type Named, type Hit} from './names.js';
export {checkCatalog, type Document, type Grace, type Site, type Source, type Layer, type Spot} from './schema.js';

export type Filters = Readonly<{kind?: string; layer?: Layer; method?: string; area?: string}>;
export type Reference = Readonly<{itemId: string; sourceId?: string; siteId?: string; claimId?: string}>;
export type Choice = Readonly<{target: Target; site: Site; source: Source}>;

function matches(site: Site, filters: Filters) {
  return (!filters.layer || filters.layer === site.position.layer) && (!filters.area || filters.area === site.area);
}

type Location = Pick<Choice, 'site' | 'source'>;

function byDistance({site: a}: Location, {site: b}: Location) {
  return a.access.meters - b.access.meters || (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0);
}

function choice(itemId: string, {site, source}: Location): Choice {
  const target = {itemId, sourceId: source.sourceId, siteId: site.siteId, claimId: site.claimId};
  return {target, site, source};
}

function checkPage(offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
    throw new RangeError('Invalid catalog page');
}

export function createCatalog(data: Document, snapshot: string, audience: Document['audience']) {
  checkCatalog(data, snapshot, audience);
  const items = new Map(data.items.map(row => [row.id, row]));
  const graces = new Map(data.graces.map(row => [row.id, row]));
  const sources = new Map<string, Source[]>();
  const sites = new Map<string, Location>();
  const ordered = new Map<string, Location[]>();
  const claims = new Set<string>();
  for (const source of data.sources) {
    if (source.taskClaimId) claims.add(source.taskClaimId);
    // All rewards at a site share one location. Only the requested page needs target objects.
    // 同一地点的奖励共用位置记录，只为本页结果生成领取目标。
    const bindings = source.sites.map(site => {
      const location = {site, source};
      sites.set(site.siteId, location);
      claims.add(site.claimId);
      return location;
    });
    for (const item of source.items) {
      const bucket = sources.get(item) ?? [];
      bucket.push(source);
      sources.set(item, bucket);
      const rows = ordered.get(item) ?? [];
      for (const location of bindings) rows.push(location);
      ordered.set(item, rows);
    }
  }
  for (const rows of ordered.values()) rows.sort(byDistance);
  const named = new Map<string, Named | Grace>(graces);
  for (const id of sources.keys()) named.set(id, items.get(id)!);
  const find = indexNames(named.values());

  function accepts(id: string, filters: Filters): boolean {
    const row = named.get(id);
    if (!row || (filters.kind && row.kind !== filters.kind)) return false;
    const grace = graces.get(id);
    if (grace) return !filters.method && (!filters.area || filters.area === grace.area) &&
      (!filters.layer || grace.position?.layer === filters.layer);
    return !!sources.get(id)?.some(source =>
      (!filters.method || filters.method === source.method) &&
      ((!filters.area && !filters.layer) || source.sites.some(site => matches(site, filters))));
  }

  function search(text: string, filters: Filters = {}, offset = 0, limit = 30) {
    checkPage(offset, limit);
    const hits = find(text);
    const visible = hits.filter(hit => accepts(hit.id, filters));
    const recovered: Record<string, number> = {};
    for (const key of Object.keys(filters) as (keyof Filters)[]) {
      const relaxed = {...filters};
      delete relaxed[key];
      recovered[key] = hits.filter(hit => accepts(hit.id, relaxed)).length - visible.length;
    }
    return {text, offset, total: visible.length, recovered,
      rows: visible.slice(offset, offset + limit).map(hit => ({...hit, entry: named.get(hit.id)!}))};
  }

  function locations(itemId: string, filters: Filters): readonly Location[] {
    if (filters.kind && filters.kind !== items.get(itemId)?.kind) return [];
    const rows = ordered.get(itemId) ?? [];
    if (!filters.method && !filters.layer && !filters.area) return rows;
    return rows.filter(({source, site}) =>
      (!filters.method || filters.method === source.method) && matches(site, filters));
  }

  function choices(itemId: string, filters: Filters = {}) {
    return locations(itemId, filters).map(row => choice(itemId, row));
  }

  function choicePage(itemId: string, filters: Filters = {}, offset = 0, limit = 30) {
    checkPage(offset, limit);
    const rows = locations(itemId, filters);
    return {offset, total: rows.length, rows: rows.slice(offset, offset + limit).map(row => choice(itemId, row))};
  }

  function getBySite(itemId: string, siteId: string) {
    const row = sites.get(siteId);
    if (row?.source.items.includes(itemId)) return choice(itemId, row);
    return undefined;
  }

  // A known site needs a single lookup. Never substitute an alternative for a stale bookmark.
  // 已指定地点时直接查索引。旧书签失效时只列出备选地点，不能自动换点。
  function resolve(ref: Reference) {
    const agrees = ({target}: Choice) =>
      (ref.sourceId === undefined || ref.sourceId === target.sourceId) &&
      (ref.claimId === undefined || ref.claimId === target.claimId);
    if (ref.siteId !== undefined) {
      const value = getBySite(ref.itemId, ref.siteId);
      if (value && agrees(value)) return {state: 'resolved', value} as const;
    }
    const rows = choices(ref.itemId);
    if (ref.siteId === undefined) {
      const candidates = rows.filter(agrees);
      if (candidates.length === 1) return {state: 'resolved', value: candidates[0]!} as const;
      if (candidates.length) return {state: 'choose', candidates} as const;
    }
    const retired = ref.siteId && Object.hasOwn(data.withdrawn, ref.siteId)
      && data.withdrawn[ref.siteId] === ref.sourceId;
    return {state: retired ? 'withdrawn' : 'missing', candidates: rows} as const;
  }

  function bookmark(key: string) {
    const [sourceId, siteId, itemId, extra] = key.split('~');
    if (!sourceId || !siteId || !itemId || extra !== undefined) throw new Error('Invalid bookmark');
    return resolve({sourceId, siteId, itemId});
  }

  return Object.freeze({search, choices, choicePage, getBySite, resolve, bookmark, named: (id: string) => named.get(id),
    sources: (itemId: string): readonly Source[] => sources.get(itemId) ?? [],
    grace: (id: string) => graces.get(id), itemsAt: (siteId: string) => sites.get(siteId)?.source.items ?? [],
    hasClaim: (id: string) => claims.has(id)});
}

export async function openCatalog(edition: OpenEdition) {
  const data = await edition.registry('catalog');
  return createCatalog(data as Document, edition.version.snapshotId, edition.audience);
}

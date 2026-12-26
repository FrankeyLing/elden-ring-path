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

function compare(a: string, b: string) {
  return a < b ? -1 : a === b ? 0 : 1;
}

export function createCatalog(data: Document, snapshot: string, audience: Document['audience']) {
  checkCatalog(data, snapshot, audience);
  const items = new Map(data.items.map(row => [row.id, row]));
  const graces = new Map(data.graces.map(row => [row.id, row]));
  const sources = new Map<string, Source[]>();
  const sites = new Map<string, Source>();
  const claims = new Set<string>();
  for (const source of data.sources) {
    for (const item of source.items) {
      const bucket = sources.get(item) ?? [];
      bucket.push(source);
      sources.set(item, bucket);
    }
    if (source.taskClaimId) claims.add(source.taskClaimId);
    for (const site of source.sites) {
      sites.set(site.siteId, source);
      claims.add(site.claimId);
    }
  }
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
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new RangeError('Invalid catalog page');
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

  function choices(itemId: string, filters: Filters = {}) {
    const result: Choice[] = [];
    if (filters.kind && filters.kind !== items.get(itemId)?.kind) return result;
    for (const source of sources.get(itemId) ?? []) {
      if (filters.method && filters.method !== source.method) continue;
      for (const site of source.sites) {
        if (!matches(site, filters)) continue;
        const target = {itemId, sourceId: source.sourceId, siteId: site.siteId, claimId: site.claimId};
        result.push({target, source, site});
      }
    }
    return result.sort((a, b) => a.site.access.meters - b.site.access.meters ||
      compare(a.site.siteId, b.site.siteId));
  }

  // An obsolete bookmark may suggest alternatives, but it may never select a different chest.
  // 旧书签可以列出备选地点，但不能擅自把目标换成另一个宝箱。
  function resolve(ref: Reference) {
    const rows = choices(ref.itemId);
    const candidates = rows.filter(({target}) =>
      (ref.sourceId === undefined || ref.sourceId === target.sourceId) &&
      (ref.siteId === undefined || ref.siteId === target.siteId) &&
      (ref.claimId === undefined || ref.claimId === target.claimId));
    if (candidates.length === 1) return {state: 'resolved', value: candidates[0]!} as const;
    if (candidates.length) return {state: 'choose', candidates} as const;
    const retired = ref.siteId && Object.hasOwn(data.withdrawn, ref.siteId)
      && data.withdrawn[ref.siteId] === ref.sourceId;
    return {state: retired ? 'withdrawn' : 'missing', candidates: rows} as const;
  }

  function bookmark(key: string) {
    const [sourceId, siteId, itemId, extra] = key.split('~');
    if (!sourceId || !siteId || !itemId || extra !== undefined) throw new Error('Invalid bookmark');
    return resolve({sourceId, siteId, itemId});
  }

  return Object.freeze({search, choices, resolve, bookmark, named: (id: string) => named.get(id),
    sources: (itemId: string): readonly Source[] => sources.get(itemId) ?? [],
    grace: (id: string) => graces.get(id), itemsAt: (siteId: string) => sites.get(siteId)?.items ?? [],
    hasClaim: (id: string) => claims.has(id)});
}

export async function openCatalog(edition: OpenEdition) {
  const data = await edition.registry('catalog');
  return createCatalog(data as Document, edition.version.snapshotId, edition.audience);
}

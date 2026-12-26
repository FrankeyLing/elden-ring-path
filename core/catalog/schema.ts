import {isDigest} from '../release/index.js';
import type {Named} from './names.js';

export type Layer = 'M00' | 'M01' | 'M10';
export type Spot = Readonly<{layer: Layer; point: readonly [number, number]}>;
export type Grace = Named & Readonly<{area: string; position: Spot | null}>;
export type Access = Readonly<{
  routeId: string | null;
  origin: string;
  meters: number;
  level: 'walk' | 'recorded' | 'here';
}>;
export type Site = Readonly<{
  siteId: string;
  eligibleItems?: readonly string[];
  claimId: string;
  name: string;
  area: string;
  position: Spot;
  access: Access;
}>;
export type Source = Readonly<{
  sourceId: string;
  items: readonly string[];
  method: string;
  title: string;
  action: string;
  finish: string;
  requirements: readonly string[];
  sites: readonly Site[];
  taskClaimId: string | null;
}>;
export type Document = Readonly<{
  format: 1;
  snapshotId: string;
  rulesVersion: string;
  audience: 'internal' | 'public';
  items: readonly Named[];
  graces: readonly Grace[];
  sources: readonly Source[];
  withdrawn: Readonly<Record<string, string>>;
}>;

function valid(value: unknown, at: string): asserts value {
  if (!value) throw new Error('Invalid catalog field: ' + at);
}

function text(s: unknown): s is string {
  return typeof s === 'string' && s.trim().length > 0;
}

function id(value: unknown): value is string {
  return text(value) && /^[a-z0-9][a-z0-9_:.-]{0,180}$/i.test(value);
}

function array<T>(value: readonly T[], check: (item: T) => boolean) {
  return Array.isArray(value) && value.every(check);
}

function named(rows: readonly Named[], keys: Set<string>) {
  valid(Array.isArray(rows), 'names');
  for (const row of rows) {
    valid(row && id(row.id) && !keys.has(row.id) && text(row.kind) && text(row.name)
      && typeof row.en === 'string' && array(row.aliases, text), 'names.' + row?.id);
    keys.add(row.id);
  }
}

function spot(s: Spot) {
  return s && ['M00', 'M01', 'M10'].includes(s.layer) && s.point?.length === 2 &&
    array(s.point, n => Number.isFinite(n) && n >= 0);
}

// Validate the whole join before making even the first search result visible.
// 先核对全部关联，再向搜索页提供第一条结果。
export function checkCatalog(data: Document, snapshot: string, audience: Document['audience']) {
  valid(data?.format === 1 && text(data.rulesVersion) && isDigest(snapshot) && data.snapshotId === snapshot, 'snapshot');
  valid(['public', 'internal'].includes(audience) && data.audience === audience, 'audience');
  const items = new Set<string>(), graces = new Set<string>(), sources = new Set<string>();
  named(data.items, items);
  named(data.graces, graces);
  for (const grace of data.graces) {
    valid(!items.has(grace.id) && grace.kind === 'grace' && typeof grace.area === 'string'
      && (grace.position === null || spot(grace.position)), grace.id);
  }
  valid(Array.isArray(data.sources), 'sources');
  const sites = new Set<string>();
  for (const source of data.sources) {
    const key = source?.sourceId;
    valid(id(key) && !sources.has(key), 'sourceId');
    sources.add(key);
    valid(array(source.items, k => id(k) && items.has(k)) && source.items.length &&
      new Set(source.items).size === source.items.length, key + '.items');
    valid([source.method, source.title, source.action, source.finish].every(text)
      && array(source.requirements, text), key + '.action');
    valid(Array.isArray(source.sites) && (source.sites.length ? source.taskClaimId === null :
      id(source.taskClaimId)), key + '.sites');
    const offered = new Set<string>();
    for (const site of source.sites) {
      valid(site && id(site.siteId) && !sites.has(site.siteId) && id(site.claimId)
        && text(site.name) && text(site.area) && spot(site.position), key + '.site');
      const offers = site.eligibleItems ?? source.items;
      valid(array(offers, item => source.items.includes(item)) && offers.length > 0
        && new Set(offers).size === offers.length, key + '.eligibleItems');
      for (const item of offers) offered.add(item);
      sites.add(site.siteId);
      const a = site.access;
      valid(a && graces.has(a.origin) && Number.isFinite(a.meters) && a.meters >= 0 &&
        (a.level === 'here' ? a.routeId === null && a.meters === 0 :
          ['walk', 'recorded'].includes(a.level) && id(a.routeId)), site.siteId + '.access');
    }
    valid(!source.sites.length || offered.size === source.items.length, key + '.availability');
  }
  valid(data.withdrawn && !Array.isArray(data.withdrawn) && typeof data.withdrawn === 'object', 'withdrawn');
  for (const [site, key] of Object.entries(data.withdrawn)) {
    valid(id(site) && !sites.has(site) && id(key), 'withdrawn.' + site);
  }
}

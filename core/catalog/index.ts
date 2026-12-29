import {indexNames} from './names.js';
import {indexForms} from './forms.js';
import {recordId, startingKit} from './methods.js';
import {checkCatalog, type Document, type Item, type Grace, type Layer, type Site, type Source} from './schema.js';
import type {Target} from '../journey/index.js';
import type {OpenEdition} from '../release/index.js';

export {atlasOffset} from './atlas.js';
export {nameKey, indexNames, type Named, type Hit} from './names.js';
export {checkCatalog, type Document, type Item, type Grace, type Site, type Source, type Layer, type Spot} from './schema.js';
export type {Details, EquipmentSet, InitialSlot, Need, Reward} from './schema.js';
export {craftPlan, recordId, selectStartingKit, type Material} from './methods.js';

export type Filters = Readonly<{kind?: string; layer?: Layer; method?: string; area?: string; form?: string}>;
export type Availability = Readonly<{
  groupScenes?: boolean;
  matchesScene?: (site: Site) => boolean;
  usedMausoleums?: ReadonlySet<string>;
  excludeClaims?: ReadonlySet<string>;
  origins?: ReadonlySet<string>;
  guided?: (site: Site) => boolean;
  approaches?: ReadonlyMap<string, {meters: number; transfers: number}>;
}>;
export type Reference = Readonly<{itemId: string; sourceId?: string; siteId?: string; claimId?: string; form?: string}>;
export type Choice = Readonly<{target: Target; site: Site; source: Source; recordId: string | null}>;

function matches(site: Site, filters: Filters) {
  return (!filters.layer || filters.layer === site.position.layer) && (!filters.area || filters.area === site.area);
}

type Location = Pick<Choice, 'site' | 'source'>;

function offers({site, source}: Location) {
  return site.eligibleItems ?? source.items;
}

function byDistance({site: a}: Location, {site: b}: Location) {
  return a.access.meters - b.access.meters || (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0);
}

function choice(itemId: string, {site, source}: Location): Choice {
  const target = {itemId, sourceId: source.sourceId, siteId: site.siteId, claimId: site.claimId};
  return {target, site, source, recordId: recordId(source, itemId, site)};
}

function checkPage(offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
    throw new RangeError('Invalid catalog page');
}

export function createCatalog(data: Document, snapshot: string, audience: Document['audience']) {
  checkCatalog(data, snapshot, audience);
  const kit = startingKit(data);
  const items = new Map(data.items.map(row => [row.id, row]));
  const graces = new Map(data.graces.map(row => [row.id, row]));
  const sources = new Map<string, Source[]>();
  const sites = new Map<string, Location>();
  const ordered = new Map<string, Location[]>();
  const claims = new Set<string>();
  const mausoleums = new Map<string, Set<string>>();
  const sets = new Map(data.equipmentSets?.flatMap(group =>
    group.items.map(item => [item, group] as const)));
  function register(source: Source, item: string, site?: Site) {
    const id = recordId(source, item, site);
    if (!id) return;
    if (site?.mausoleumId) {
      const allowed = mausoleums.get(id) ?? new Set<string>();
      allowed.add(item);
      mausoleums.set(id, allowed);
    } else claims.add(id);
  }
  for (const source of data.sources) {
    // All rewards at a site share one location. Only the requested page needs target objects.
    // 同一地点的奖励共用位置记录，只为本页结果生成领取目标。
    const bindings = source.sites.map(site => {
      const location = {site, source};
      sites.set(site.siteId, location);
      return location;
    });
    for (const item of source.items) {
      const bucket = sources.get(item) ?? [];
      bucket.push(source);
      sources.set(item, bucket);
      const rows = ordered.get(item) ?? [];
      if (source.taskClaimId) register(source, item);
      for (const location of bindings) {
        if (offers(location).includes(item)) {
          rows.push(location);
          register(source, item, location.site);
        }
      }
      ordered.set(item, rows);
    }
  }
  // A later stage still requires the first one, even when the tower is closer.
  // 即使神授塔更近，也要先击败首领取得大卢恩。
  function order(item: string, source: Source) {
    const sequence = items.get(item)?.sequence;
    if (sequence) return sequence.findIndex(step => step.source === source.sourceId);
    return source.method === '初始装备' ? 2 : source.method === '复制追忆' ? -1 : 0;
  }
  for (const [item, rows] of sources) {
    const sequence = items.get(item)?.sequence;
    if (sequence && sequence.length !== rows.length) throw new Error('Incomplete stage order: ' + item);
    rows.sort((a, b) => order(item, a) - order(item, b));
    ordered.get(item)!.sort((a, b) => order(item, a.source) - order(item, b.source) || byDistance(a, b));
  }
  const previous = new Map(Object.entries(data.previousClaims ?? {}));
  for (const [old, current] of previous) {
    if (claims.has(old) || !current.every(id => claims.has(id))) throw new Error('Invalid previous claim: ' + old);
  }
  const named = new Map<string, Item | Grace>(graces);
  for (const id of sources.keys()) named.set(id, items.get(id)!);
  const find = indexNames(named.values());
  const {forms, match, permits, reverseReward, todoTarget} = indexForms(items, sources);

  function sourcesFor(id: string, form?: string): readonly Source[] {
    const all = sources.get(id) ?? [];
    return form === undefined ? all : all.filter(source => permits(source, id, form));
  }

  function atSite(itemId: string, siteId: string) {
    const item = items.get(itemId);
    const row = sites.get(siteId);
    if (!item || !row || !offers(row).includes(itemId)) return;
    const reward = row.source.details?.rewards.find(r => r.itemId === itemId);
    const form = reward && forms(itemId).find(f => f.name === reward.name);
    return form ? {...item, ...form} : item;
  }

  function accepts(id: string, filters: Filters): boolean {
    const row = named.get(id);
    if (!row || (filters.kind && row.kind !== filters.kind)) return false;
    const grace = graces.get(id);
    if (grace) return !filters.form && !filters.method && (!filters.area || filters.area === grace.area) &&
      (!filters.layer || grace.position?.layer === filters.layer);
    if (filters.layer || filters.area) return locations(id, filters).length > 0;
    return sourcesFor(id, filters.form).some(source => !filters.method || filters.method === source.method);
  }

  function search(text: string, filters: Filters = {}, offset = 0, limit = 30) {
    checkPage(offset, limit);
    const hits = find(text).map(hit => {
      const form = hit.field !== 'category' && match(hit.id, hit.label);
      return form ? {...hit, form} : {...hit, form: undefined};
    });
    const included = (hit: typeof hits[number], scope: Filters) =>
      (!scope.form || !hit.form || scope.form === hit.form.name) &&
      accepts(hit.id, hit.form ? {...scope, form: hit.form.name} : scope);
    const visible = hits.filter(hit => included(hit, filters));
    const recovered: Record<string, number> = {};
    for (const key of Object.keys(filters) as (keyof Filters)[]) {
      const relaxed = {...filters};
      delete relaxed[key];
      recovered[key] = hits.filter(hit => included(hit, relaxed)).length - visible.length;
    }
    return {text, offset, total: visible.length, recovered,
      rows: visible.slice(offset, offset + limit).map(hit => ({...hit, entry: named.get(hit.id)!}))};
  }

  function locations(itemId: string, filters: Filters): readonly Location[] {
    if (filters.kind && filters.kind !== items.get(itemId)?.kind) return [];
    const rows = ordered.get(itemId) ?? [];
    if (!filters.method && !filters.layer && !filters.area && !filters.form) return rows;
    return rows.filter(({source, site}) =>
      permits(source, itemId, filters.form) && (!filters.method || filters.method === source.method) && matches(site, filters));
  }

  function graceList(text = '', area = '', connected?: ReadonlySet<string>) {
    const pool = text.trim() ? find(text).flatMap(hit => graces.get(hit.id) ?? []) : [...graces.values()];
    return pool.filter(row => (!area || row.area === area) && (!connected || connected.has(row.id)));
  }

  function choices(itemId: string, filters: Filters = {}) {
    return locations(itemId, filters).map(row => choice(itemId, row));
  }

  function choicePage(itemId: string, filters: Filters = {}, offset = 0, limit = 30, availability: Availability = {}) {
    checkPage(offset, limit);
    const all = locations(itemId, filters);
    const {excludeClaims, origins, guided, approaches} = availability;
    const place = (site: Site) => availability.groupScenes && site.sameSpot || site.siteId;
    const missing = {unclaimed: new Set<string>(), origins: new Set<string>(), guided: new Set<string>()};
    const filtered = !!(excludeClaims || origins || guided);
    const rows = !filtered ? all : all.filter(({site, source}) => {
      const id = excludeClaims && recordId(source, itemId, site);
      const claimed = id && excludeClaims?.has(id);
      const outside = origins && !origins.has(site.access.origin);
      const incomplete = guided && !guided(site);
      if (!claimed && !outside && !incomplete) return true;
      if (claimed && !outside && !incomplete) missing.unclaimed.add(place(site));
      if (outside && !claimed && !incomplete) missing.origins.add(place(site));
      if (incomplete && !claimed && !outside) missing.guided.add(place(site));
      return false;
    });
    function totalWalk({site}: Location) {
      const approach = approaches?.get(site.access.origin);
      return approach ? approach.meters + site.access.meters : Infinity;
    }
    const used = availability.usedMausoleums;
    const rank = ({source, site}: Location) =>
      site.mausoleumId && used?.has(site.mausoleumId) ? 1 : order(itemId, source);
    // Rank compatible scenes first so grouping and pagination use the same route.
    // 优先排列符合当前地形的走法，以便合并同址和分页时使用同一条路线。
    const match = availability.groupScenes ? availability.matchesScene : undefined;
    const otherScenes = match && new Set(rows.filter(({site}) => site.sameSpot && !match(site)));
    const mismatch = (row: Location) => otherScenes?.has(row) ? 1 : 0;
    const ranked = approaches || used?.size || otherScenes?.size ? [...rows].sort((a, b) => rank(a) - rank(b)
      || mismatch(a) - mismatch(b)
      || totalWalk(a) - totalWalk(b) || byDistance(a, b)) : rows;
    // Filter and rank before grouping. A different approach may win when the player changes origin.
    // 先筛选和排序，再合并同址场景。改换起点后，较近的走法可能随之变化。
    const alternatives = new Map<string, Location[]>();
    const visible = !availability.groupScenes ? ranked : ranked.filter(row => {
      if (!row.site.sameSpot) return true;
      const key = place(row.site);
      const peers = alternatives.get(key);
      if (peers) {
        peers.push(row);
        return false;
      }
      alternatives.set(key, []);
      for (const absent of Object.values(missing)) absent.delete(key);
      return true;
    });
    const recovered = {unclaimed: missing.unclaimed.size, origins: missing.origins.size, guided: missing.guided.size};
    const page = visible.slice(offset, offset + limit).map(row => {
      const peers = alternatives.get(place(row.site));
      const first = choice(itemId, row);
      return peers?.length ? {...first, alternatives: peers.map(peer => choice(itemId, peer))} : first;
    });
    return {offset, total: visible.length, ...(filtered && {recovered}), rows: page};
  }

  function getBySite(itemId: string, siteId: string) {
    const row = sites.get(siteId);
    if (row && offers(row).includes(itemId)) return choice(itemId, row);
    return undefined;
  }

  // A known site needs a single lookup. Never substitute an alternative for a stale bookmark.
  // 已指定地点时直接查索引。旧书签失效时只列出备选地点，不能自动换点。
  function resolve(ref: Reference) {
    const agrees = ({target, source}: Choice) => permits(source, ref.itemId, ref.form) &&
      (ref.sourceId === undefined || ref.sourceId === target.sourceId) &&
      (ref.claimId === undefined || ref.claimId === target.claimId);
    if (ref.siteId !== undefined) {
      const value = getBySite(ref.itemId, ref.siteId);
      if (value && agrees(value)) return {state: 'resolved', value} as const;
    }
    const rows = choices(ref.itemId, ref.form === undefined ? {} : {form: ref.form});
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

  function itemsAt(siteId: string) {
    const row = sites.get(siteId);
    return row ? offers(row) : [];
  }

  return Object.freeze({search, graceList, choices, choicePage, getBySite, resolve, bookmark, named: (id: string) => named.get(id),
    sources: sourcesFor, forms, atSite, reverseReward, todoTarget,
    grace: (id: string) => graces.get(id), itemsAt,
    claimIds: () => [...claims, ...previous.keys()],
    previousClaims: previous,
    mausoleums: () => [...mausoleums].map(([id, allowed]) => ({id, items: [...allowed]})),
    setFor: (itemId: string) => sets.get(itemId),
    startingKit: () => kit,
    hasClaim: (id: string) => claims.has(id) || previous.has(id)});
}

export async function openCatalog(edition: OpenEdition) {
  const data = await edition.registry('catalog');
  return createCatalog(data as Document, edition.version.snapshotId, edition.audience);
}

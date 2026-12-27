import {recordId} from '../../core/dist/catalog/index.js';
import {ProgressError} from '../../core/dist/progress/index.js';
import {anchor, pendingAnchor} from '../views/landmarks.js';

const format = 'player-recovery@1';
const journey = 'journey-v1:';

// Read only the old map's own keys. The original browser data remains available after migration.
// 只读旧地图的专用键，迁移后原浏览器数据保持不变。
export function readLegacy(storage, version) {
  const records = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    const [kind, snapshot] = key.split(':');
    const scoped = ['obtained', 'grace', 'actions', 'craft'].includes(kind) && snapshot === version;
    if (!scoped && !key.startsWith(journey) && key !== 'starting-kit' && key !== 'journey-last') continue;
    const value = JSON.parse(storage.getItem(key));
    if (key.startsWith(journey) && !value?.ver?.startsWith(version + ':')) continue;
    records.push([key, value]);
  }
  if (!records.length) return null;
  records.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify({format, version, records});
}

function reward(source, itemId, site) {
  const id = recordId(source, itemId, site);
  if (!id) return;
  return site?.mausoleumId ? {kind: 'mausoleum', id, remembranceId: itemId} : {kind: 'claim', id};
}

function rewardsFor(key, catalog, directory) {
  const [kind, , itemId, ...parts] = key.split(':');
  if (kind === 'grace')
    return !parts.length && catalog.grace(itemId) ? [{kind: 'grace', id: itemId}] : [];
  const rows = catalog.sources(itemId);
  if (parts[0] === 'pickup') {
    const id = parts.join(':');
    const known = rows.some(row => row.details?.rewards.some(r => r.itemId === itemId && r.sharedId === id));
    return known ? [{kind: 'claim', id}] : [];
  }
  if (parts.length !== 1) return [];
  const sourceId = directory.sameAction?.[itemId]?.[parts[0]] ?? parts[0];
  const source = rows.find(row => row.sourceId === sourceId);
  const old = directory.sources[sourceId];
  if (!source || old?.incomplete || !old?.rewards.some(r => r.item === itemId)) return [];
  // Filtering out a withdrawn site cannot turn a formerly ambiguous claim into a unique one.
  // 撤回一个地点后，不能把原本含糊的领取记录强行记到剩下的地点。
  if (!old.sites.length) return source.sites.length ? [] : [reward(source, itemId)].filter(Boolean);
  const targets = new Map();
  for (const siteId of old.sites) {
    const match = catalog.getBySite(itemId, siteId);
    if (match?.source.sourceId !== sourceId) return [];
    const target = reward(source, itemId, match.site);
    if (!target) return [];
    targets.set(target.id, target);
  }
  return [...targets.values()];
}

// Older players saved a featured key or the exact source, site and item of a catalog entry.
// 旧版既会保存精选编号，也会保存目录里的来源、地点和物品组合。
export function legacyEntry(id, book, catalog) {
  if (Object.hasOwn(book.entries, id)) return book.entries[id];
  if (typeof id !== 'string' || !/^[^~]+~[^~]+~[^~]+$/.test(id)) return;
  const saved = catalog.bookmark(id);
  if (saved.state !== 'resolved') return;
  const {sourceId, siteId, itemId} = saved.value.target;
  return {sourceId, siteId, itemId, members: [itemId], endpoint: siteId, entity: itemId, relation: sourceId};
}

function historical(id, {guide, book, catalog}, trails, directory) {
  const entry = legacyEntry(id, book, catalog);
  if (!entry) return;
  if (entry.endpoint) return {...entry, layer: directory.sites[entry.siteId]?.panel};
  const old = guide.guides[id] ?? trails.items[id];
  if (!old || old.entity !== entry.itemId) return;
  return {...entry, endpoint: old.endpoint || old.node, origin: old.origin, layer: guide.graces[old.origin]?.[3]?.[0]};
}

// A rollback can reactivate identical content under a different sequence number.
// 回退时，同一份内容可以用新的启用序号重新启用。
export function validSequence(value) {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
}

async function journeyFor(entry, saved, {catalog, edition, signal}) {
  if (!entry) return;
  const {snapshotId, rulesVersion} = edition.version;
  const seq = saved.ver.split(':')[1];
  if (!validSequence(seq) || saved.ver !== [snapshotId, seq, rulesVersion, entry.endpoint].join(':')) return;
  const {site, source} = catalog.getBySite(entry.itemId, entry.siteId);
  const members = new Map();
  for (const item of entry.members) {
    const target = reward(source, item, site);
    if (!target) return;
    members.set(item, target);
  }
  const markers = [];
  const {routeId, origin} = site.access;
  // A contact between stones and a custom approach are not recorded forward landings.
  // 踏石之间的落脚点和自选接入段不能换算为正向路线已到达的地标。
  const direction = saved.direction ?? 'forward';
  if (!routeId || !saved.mark || saved.via || saved.contact || (entry.origin && entry.origin !== origin) ||
      entry.layer !== site.position.layer || direction !== 'forward') return {members, markers};
  const route = await edition.route(routeId, origin, signal);
  if (route.receipt?.crossMap) return {members, markers};
  for (const step of route.guide.steps) {
    const [part, point, , action] = step;
    const xyz = route.parts[part].points[point];
    const mark = JSON.stringify([xyz, action]);
    if (mark !== saved.mark) continue;
    // Old walks saved the current instruction. Only a completed pickup confirms the last landing.
    // 旧版保存的是正在阅读的步骤。只有已完成的领取记录才能确认最后一处落脚点。
    const landing = anchor(route.id, part, point, xyz);
    const landmarkId = saved.completed && step === route.guide.steps.at(-1) ? landing : pendingAnchor(landing);
    markers.push({mark, layer: entry.layer, direction,
      destination: {journeyId: entry.siteId, landmarkId, layer: site.position.layer, direction: 'forward'}});
  }
  return {members, markers};
}

// Only the worker reads historical registries or geometry. The common progress module resolves all conflicts.
// 只有后台线程读取旧目录和路线，所有冲突统一交给公共进度模块处理。
export async function prepareLegacy(raw, context) {
  const {edition, catalog, guide, book, signal} = context;
  const {version, records, format: tag} = JSON.parse(raw);
  if (tag !== format || !Array.isArray(records) || !records.length) throw new ProgressError('invalid', 'Invalid old backup');
  if (version !== edition.version.snapshotId) throw new ProgressError('incompatible', 'Unknown old edition');
  const rewards = new Map(), journeys = new Map();
  const seen = new Set();
  let directory, trails;
  for (const [key, value] of records) {
    signal?.throwIfAborted();
    if (typeof key !== 'string' || key.length > 2048 || seen.has(key))
      throw new ProgressError('invalid', 'Invalid old record key');
    seen.add(key);
    if (key.startsWith('obtained:') || key.startsWith('grace:')) {
      if (key.startsWith('obtained:') && !key.includes(':pickup:'))
        directory ??= await edition.registry('player-sources', signal);
      rewards.set(key, rewardsFor(key, catalog, directory));
    } else if (key.startsWith(journey) && typeof value?.ver === 'string') {
      const id = key.slice(journey.length);
      if (id.includes('~')) directory ??= await edition.registry('player-sources', signal);
      if (Object.hasOwn(book.entries, id) && !guide.guides[id]) trails ??= await edition.registry('player-trails', signal);
      const route = await journeyFor(historical(id, context, trails, directory), value, context);
      if (route) journeys.set(id, {ver: value.ver, route});
    }
  }
  return {version, rewards, journeys};
}

export function legacyMap({version, rewards, journeys}) {
  return {version, rewards: key => rewards.get(key) ?? [], journey(id, ver) {
    const row = journeys.get(id);
    return row?.ver === ver ? row.route : undefined;
  }};
}

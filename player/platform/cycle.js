import {validAnchor} from '../views/landmarks.js';
import * as journey from '../../core/dist/journey/index.js';
import * as progress from '../../core/dist/progress/index.js';
import {beluratStairs, tripChecks} from './passages.js';
import {library} from './library.js';

const activeKey = 'lands-between:cycle';
const locked = action => navigator.locks ? navigator.locks.request(activeKey, action) : action();

export function downloadFile(text, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], {type: 'application/json'}));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function readIdentity() {
  const raw = localStorage.getItem(activeKey);
  if (raw === null) return null;
  const value = JSON.parse(raw);
  if (!value?.characterId || !value.cycleId) throw new Error('Invalid active cycle');
  return {characterId: value.characterId, cycleId: value.cycleId};
}

async function identity() {
  try {
    const saved = readIdentity();
    if (saved) return {ids: saved};
  } catch {
    // A broken pointer must not hide the map or allow overwriting the original character.
    // 周目标识损坏时可以浏览地图，写入前须重新核对原来的角色。
  }
  const ids = {characterId: crypto.randomUUID(), cycleId: crypto.randomUUID()};
  function ensureIdentity() {
    const saved = readIdentity();
    if (!saved) localStorage.setItem(activeKey, JSON.stringify(ids));
    else if (saved.characterId !== ids.characterId || saved.cycleId !== ids.cycleId)
      throw new Error('Active cycle changed');
  }
  try {
    ensureIdentity();
    return {ids};
  } catch {
    return {ids, beforeWrite: () => locked(ensureIdentity)};
  }
}

// Keep imported histories intact. A split reward needs confirmation before it can hide a suggestion.
// 导入时保留原始历史。旧版合记的几件物品要分别确认，才能从推荐中移除。
export function bindClaims(previous, read) {
  const groups = new Map();
  for (const [old, targets] of previous) {
    if (targets.length !== 1) continue;
    const [id] = targets;
    if (!groups.has(id)) groups.set(id, [id]);
    groups.get(id).push(old);
  }
  const current = id => {
    const targets = previous.get(id);
    if (!targets) return id;
    return targets.length === 1 ? targets[0] : null;
  };
  const members = id => groups.get(current(id)) ?? [id];
  return {
    current,
    value(id) {
      const ids = members(id);
      if (ids.length === 1) return read(id);
      return ids.some(key => read(key) === true) || (ids.some(key => read(key) === false) ? false : null);
    },
    edits(id, value) {
      if (value && !current(id)) throw new Error('Cannot award a historical group');
      const ids = value ? [current(id)] : members(id).filter(key => read(key) === true);
      return ids.map(id => ({kind: 'claim', id, value}));
    },
    pending: () => [...previous.keys()].filter(id => !current(id) && read(id) === true),
  };
}

export async function cycle({items, names, forms = [], graces, claims, switches = [], previousClaims = new Map(), sites, mausoleums}, dataVersion, verify, legacy, preview = false) {
  const labels = new Map(names);
  const variants = new Map(forms);
  const grouped = new Set(forms.map(([, target]) => target.itemId));
  for (const [key, target] of variants) labels.set(key, target.form);
  for (const {id, name, area} of graces) labels.set(id, area ? name + ' · ' + area : name);
  for (const [id, name] of journey.gateLabels?.() ?? []) labels.set(id, name);
  const knownItems = new Set(items);
  const keys = {journey: new Set(sites), mechanism: new Set(journey.gateIds()), claim: new Set(claims),
    grace: new Set(graces.map(grace => grace.id)), todo: new Set([...items, ...variants.keys()])};
  const opportunities = new Map(mausoleums.map(({id, items}) => [id, new Set(items)]));
  for (const id of tripChecks.keys()) keys.mechanism.delete(id);
  for (const {flag, claim} of switches)
    if (!keys.mechanism.has(flag) || !keys.claim.has(claim)) throw new Error('Invalid progress switch');
  const confirmed = new Set();
  const accepts = mark => {
    if (mark.kind === 'mausoleum') {
      const items = opportunities.get(mark.id);
      return !!items && (mark.value === null || mark.value === false || items.has(mark.value));
    }
    return keys[mark.kind]?.has(mark.id) === true && (mark.kind !== 'journey' || validAnchor(mark.value));
  };
  // A paired demo never opens the device database or selects a real character.
  // 双屏演示只读取空周目，既不打开设备数据库，也不选择已有角色。
  const {ids, beforeWrite} = preview ? {ids: {characterId: 'preview', cycleId: 'first'}} : await locked(identity);
  const shelf = preview
    ? {store: {state: {status: 'ready', view: progress.createProgress({...ids, dataVersion})}}, events: new EventTarget()}
    : await library({ids, activeKey, accepts, dataVersion, beforeWrite, verify, legacy});
  // Keep a confirmation when opening the steps for the same trip, including the back button.
  // 同一行程打开步骤再返回时保留确认，切换起终点或周目时清除。
  let trip;
  function selectTrip({origin, depart, fromSite, destination, itemId, siteId, routeId, world}) {
    const {characterId, cycleId} = shelf.store.state.view;
    const key = JSON.stringify([
      characterId, cycleId, origin, depart, fromSite, destination ?? itemId, siteId, routeId, world,
    ]);
    if (key !== trip) confirmed.clear();
    trip = key;
  }

  function arrive(ids) {
    for (const [key, destinations] of tripChecks) {
      if (destinations.some(grace => ids.includes(grace))) confirmed.delete(key);
    }
  }

  const read = (kind, id) => kind === 'mechanism' && tripChecks.has(id)
    ? confirmed.has(id) : progress.readProgress(shelf.store.state.view, kind, id);
  const awards = bindClaims(previousClaims, id => read('claim', id));
  const value = (kind, id) => kind === 'claim' ? awards.value(id) : read(kind, id);

  function stamp() {
    return {operationId: crypto.randomUUID(), expectedRevision: shelf.store.state.view.revision};
  }

  function change(kind, id, next = !value(kind, id), correctMausoleum = false) {
    if (kind === 'mechanism' && tripChecks.has(id)) {
      if (next) confirmed.add(id);
      else confirmed.delete(id);
      return {status: 'temporary'};
    }
    // Collecting the reward ends the descent. Repeating it needs a fresh check at the stair.
    // 取物后本次下行结束。再次出发时必须重新确认楼梯完好。
    if (kind === 'claim' && next) confirmed.delete(beluratStairs);
    if (kind === 'grace' && next) arrive([id]);
    const changes = kind === 'claim' ? awards.edits(id, next) : [{kind, id, value: next}];
    const edit = {...stamp(), correctMausoleum, changes};
    return shelf.store.save(progress.editProgress(shelf.store.state.view, edit, accepts));
  }

  function markGraces(ids, mode) {
    arrive(ids);
    return shelf.store.save(progress.editGraces(shelf.store.state.view, {...stamp(), ids, mode}, accepts));
  }

  function undo(slot) {
    return shelf.store.save(progress.undoProgress(shelf.store.state.view, {...stamp(), slot}));
  }

  function marked(kind) {
    const ids = Object.values(shelf.store.state.view.records)
      .filter(row => row.kind === kind && read(kind, row.id) === true).map(row => row.id);
    // A claimed reward proves activation for this cycle. Keep manual marks independent for undo.
    // 领取记录可以证明本周目已启动机关。手动记录单独保存，撤销领取时不会误删。
    if (kind === 'mechanism') for (const {flag, claim} of switches) {
      if (awards.value(claim) === true && !ids.includes(flag)) ids.push(flag);
    }
    return kind === 'claim' ? [...new Set(ids.map(awards.current).filter(Boolean))] : ids;
  }

  function usedPlaces() {
    return Object.values(shelf.store.state.view.records)
      .filter(row => row.kind === 'mausoleum' && value(row.kind, row.id)).map(row => row.id);
  }

  // A local shortcut selects an existing journey. It never changes a milestone or a receipt.
  // 本机快捷入口只选择已有行程，不能改变玩家的到达或领取记录。
  function tripKey() {
    const {characterId, cycleId} = shelf.store.state.view;
    return 'lands-between:reading:' + JSON.stringify([characterId, cycleId]);
  }
  function rememberTrip({target, recordId}, {origin, mode, world}, frequency) {
    if (preview) return;
    try { localStorage.setItem(tripKey(), JSON.stringify({target, recordId, origin, mode, world, frequency})); }
    catch {
      // The saved milestone stays available from the guide.
      // 已保存的地标仍可从攻略中打开。
    }
  }
  function lastTrip() {
    if (preview) return;
    try {
      const row = JSON.parse(localStorage.getItem(tripKey()));
      if (!row?.target || !keys.journey.has(row.target.siteId) || !knownItems.has(row.target.itemId) ||
          !value('journey', row.target.siteId) || row.recordId &&
          (value('claim', row.recordId) || value('mausoleum', row.recordId))) return;
      const {siteId, itemId, sourceId, claimId} = row.target;
      const origin = keys.grace.has(row.origin) ? row.origin : undefined;
      const mode = ['walk', 'travel'].includes(row.mode) && origin ? row.mode : 'local';
      const world = ['crater', 'intact'].includes(row.world) ? row.world : undefined;
      const frequency = row.frequency === 'each' ? 'each' : 'landmarks';
      return {siteId, itemId, sourceId, claimId, origin, mode, world, frequency};
    } catch { return; }
  }

  const download = (text = shelf.store.exportText(), name = '交界地行路图-周目进度.json') => downloadFile(text, name);
  return {get store() { return shelf.store; }, shelf, download, change, marked, usedPlaces, markGraces, undo, value,
    selectTrip, opened: () => [...marked('mechanism'), ...confirmed],
    pendingClaims: awards.pending,
    name: (id, kind) => kind === 'todo' && grouped.has(id) ? labels.get(id) + ' · 全部款式与等级' : labels.get(id),
    todoTarget: key => variants.get(key) ?? {itemId: key},
    rememberTrip, lastTrip};
}

import {validAnchor} from '../views/landmarks.js';
import {gateIds} from '../../core/dist/journey/index.js';
import * as progress from '../../core/dist/progress/index.js';
import {openProgressStore} from './progress.js';

const activeKey = 'lands-between:cycle';
const locked = action => navigator.locks ? navigator.locks.request(activeKey, action) : action();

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

export async function cycle({items, graces, claims, sites}, dataVersion) {
  const keys = {journey: new Set(sites), mechanism: new Set(gateIds()), claim: new Set(claims), grace: new Set(graces.map(grace => grace.id)), todo: new Set(items)};
  const accepts = mark => keys[mark.kind]?.has(mark.id) === true && (mark.kind !== 'journey' || validAnchor(mark.value));
  const {ids, beforeWrite} = await locked(identity);
  const scope = {...ids, dataVersion};
  const store = await openProgressStore({program: progress, scope, accepts, beforeWrite});
  const value = (kind, id) => progress.readProgress(store.state.view, kind, id);

  function stamp() {
    return {operationId: crypto.randomUUID(), expectedRevision: store.state.view.revision};
  }

  function change(kind, id, next = !value(kind, id)) {
    const edit = {...stamp(), changes: [{kind, id, value: next}]};
    return store.save(progress.editProgress(store.state.view, edit, accepts));
  }

  function markGraces(ids, mode) {
    return store.save(progress.editGraces(store.state.view, {...stamp(), ids, mode}, accepts));
  }

  function undo(slot) {
    return store.save(progress.undoProgress(store.state.view, {...stamp(), slot}));
  }

  function marked(kind) {
    return Object.values(store.state.view.records)
      .filter(row => row.kind === kind && value(kind, row.id) === true).map(row => row.id);
  }

  function download() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([store.exportText()], {type: 'application/json'}));
    link.download = '交界地行路图-周目进度.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  return {store, download, change, marked, markGraces, undo, value, temporary: !!beforeWrite};
}

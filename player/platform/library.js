import * as progress from '../../core/dist/progress/index.js';
import {openProgressStore, savedCycles} from './progress.js';

const labelPrefix = 'lands-between:label:';
const key = ids => JSON.stringify([ids.characterId, ids.cycleId]);
const pointer = ({characterId, cycleId}) => ({characterId, cycleId});

export async function library({ids, activeKey, accepts, dataVersion, beforeWrite, verify}) {
  const open = profile => openProgressStore({program: progress, scope: {...pointer(profile), dataVersion}, accepts,
    beforeWrite: key(profile) === key(ids) ? beforeWrite : undefined});
  const events = new EventTarget();
  const notify = () => events.dispatchEvent(new Event('invalidate'));
  let store = await open(ids);
  let pending, busy = false;
  store.events.addEventListener('invalidate', notify);

  function editable() {
    if (store.state.busy || store.state.pending || store.state.status === 'unavailable')
      throw new Error('Restore local progress before switching');
  }

  function label(profile) {
    try {
      return localStorage.getItem(labelPrefix + key(profile)) || '周目 ' + profile.cycleId.slice(0, 8);
    } catch {
      return '临时周目';
    }
  }

  async function profiles() {
    const current = pointer(store.state.view);
    const list = new Map([[key(current), current]]);
    for (const [characterId, cycleId] of await savedCycles()) list.set(key({characterId, cycleId}), {characterId, cycleId});
    for (let i = 0; i < localStorage.length; i++) {
      const id = localStorage.key(i);
      if (!id?.startsWith(labelPrefix)) continue;
      const [characterId, cycleId] = JSON.parse(id.slice(labelPrefix.length));
      if (characterId && cycleId) list.set(key({characterId, cycleId}), {characterId, cycleId});
    }
    return [...list.values()].map(ids => ({ids, name: label(ids), current: key(ids) === key(current)}));
  }

  async function activate(profile, name) {
    editable();
    if (pending || busy) throw new Error('Import in progress');
    const same = key(store.state.view) === key(profile);
    const next = same ? store : await open(profile);
    try {
      if (next.state.status === 'unavailable') throw new Error('Profile unreadable');
      editable();
      if (name) localStorage.setItem(labelPrefix + key(profile), name);
      localStorage.setItem(activeKey, JSON.stringify(pointer(profile)));
      if (!same) {
        store.events.removeEventListener('invalidate', notify);
        store.close();
        store = next;
        store.events.addEventListener('invalidate', notify);
      }
    } catch (error) {
      if (next !== store) next.close();
      throw error;
    }
  }

  function cancel() {
    if (busy) throw new Error('Import in progress');
    pending?.target.close();
    pending = undefined;
  }

  async function prepare(file) {
    editable();
    cancel();
    busy = true;
    try {
      if (file.size > progress.maxProgressBytes) throw new RangeError('Import too large');
      const text = new TextDecoder('utf-8', {fatal: true}).decode(await file.arrayBuffer());
      const incoming = progress.decodeProgress(text, dataVersion, accepts);
      await verify(incoming);
      const target = await open(incoming);
      pending = {target, incoming};
    } finally {
      busy = false;
    }
    return apply();
  }

  // The user's choice is valid only for the revision they saw. Compare again if another tab wrote first.
  // 冲突选择只适用于预览时的修订。其他标签页先写入后，重新核对差异。
  async function apply(choice) {
    if (!pending || busy) throw new Error('Missing import');
    busy = true;
    const {target, incoming, preview} = pending;
    try {
      const fresh = await target.refresh();
      if (fresh.status === 'unavailable') throw new Error('Cannot load cycle');
      const current = target.state.saved;
      const summary = progress.previewImport(current, incoming);
      pending.preview = summary;
      if (summary.conflicts && (!choice || preview?.expectedRevision !== current.revision))
        return {status: 'choice', summary};
      const transaction = progress.mergeProgress(current, incoming, {
        operationId: crypto.randomUUID(), expectedRevision: current.revision, choice,
      });
      const result = await target.save(transaction, {resolvePending: true});
      if (['stale', 'occupied'].includes(result.status)) return {status: 'retry'};
      if (result.status === 'unsaved') return {status: 'unsaved'};
      const other = key(incoming) !== key(store.state.view);
      target.close();
      if (!other) await store.refresh();
      pending = undefined;
      return {status: result.status, summary, other, name: label(incoming)};
    } finally {
      busy = false;
    }
  }
  return {get store() { return store; }, get importing() { return !!pending || busy; },
    label, events, profiles, activate, prepare, apply, cancel};
}

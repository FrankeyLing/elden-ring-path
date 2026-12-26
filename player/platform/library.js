import * as progress from '../../core/dist/progress/index.js';
import {digest} from '../../core/dist/release/index.js';
import {openProgressStore, savedCycles} from './progress.js';
import {legacyMap, readLegacy} from './legacy.js';

const labelPrefix = 'lands-between:label:';
const key = ids => JSON.stringify([ids.characterId, ids.cycleId]);
const pointer = ({characterId, cycleId}) => ({characterId, cycleId});

export async function library({ids, activeKey, accepts, dataVersion, beforeWrite, verify, legacy}) {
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
      const fallback = profile.characterId.startsWith('legacy-') ? '旧版进度 ' + profile.characterId.slice(7, 15) :
        '周目 ' + profile.cycleId.slice(0, 8);
      return localStorage.getItem(labelPrefix + key(profile)) || fallback;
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

  async function prepareLegacy(text) {
    const mapping = legacyMap(await legacy(text));
    const id = 'legacy-' + await digest(new TextEncoder().encode(text));
    const empty = progress.createProgress({characterId: id, cycleId: 'first', dataVersion});
    const plan = progress.migrateLegacy(empty, text, {operationId: id, expectedRevision: null}, mapping, accepts);
    const incoming = plan.transaction.after;
    await verify(incoming);
    pending = {target: await open(incoming), incoming, plan};
  }

  async function prepare(file) {
    editable();
    cancel();
    busy = true;
    try {
      if (file?.size > progress.maxProgressBytes) throw new RangeError('Import too large');
      const text = file ? new TextDecoder('utf-8', {fatal: true}).decode(await file.arrayBuffer()) :
        readLegacy(localStorage, dataVersion);
      if (!text && !file) return {status: 'empty'};
      if (JSON.parse(text)?.format === 'player-recovery@1') await prepareLegacy(text);
      else {
        const incoming = progress.decodeProgress(text, dataVersion, accepts);
        await verify(incoming);
        pending = {target: await open(incoming), incoming};
      }
    } finally {
      busy = false;
    }
    return apply();
  }

  // Never switch profiles before reading back the independently committed upgrade.
  // 旧档升级单独写入，读回核对后才允许切换周目。
  async function finishLegacy({target, incoming, plan}, current) {
    const {transaction, review} = plan;
    let status = 'unchanged';
    if (current.revision === null && transaction.changes.length) {
      const result = await target.save(transaction, {resolvePending: true});
      if (result.status !== 'saved') return {status: 'retry'};
      const check = await target.refresh();
      if (!check.saved || progress.encodeProgress(check.saved) !== progress.encodeProgress(incoming))
        return {status: 'retry'};
      status = 'saved';
    } else if (current.revision && progress.previewImport(current, incoming).differences.length) {
      throw new Error('Conflicting legacy identity');
    }
    const summary = progress.previewImport(transaction.before, incoming);
    target.close();
    pending = undefined;
    return {status, summary, profile: transaction.changes.length ? pointer(incoming) : null,
      name: label(incoming), legacy: {format: 'legacy-review@1', version: dataVersion, records: review}};
  }

  // The user's choice is valid only for the revision they saw. Compare again if another tab wrote first.
  // 冲突选择只适用于预览时的修订。其他标签页先写入后，重新核对差异。
  async function apply(choice) {
    if (!pending || busy) throw new Error('Missing import');
    busy = true;
    const {target, incoming, preview} = pending;
    try {
      const fresh = await target.refresh();
      if (!fresh.saved) throw new Error('Cannot load cycle');
      const current = target.state.saved;
      if (pending.plan) return await finishLegacy(pending, current);
      const other = key(incoming) !== key(store.state.view);
      const summary = progress.previewImport(current, incoming);
      pending.preview = summary;
      if (summary.conflicts && (!choice || preview?.expectedRevision !== current.revision))
        return {status: 'choice', summary, other, name: label(incoming)};
      const transaction = progress.mergeProgress(current, incoming, {
        operationId: crypto.randomUUID(), expectedRevision: current.revision, choice,
      });
      const result = await target.save(transaction, {resolvePending: true});
      if (['stale', 'occupied'].includes(result.status)) return {status: 'retry'};
      if (result.status === 'unsaved') return {status: 'unsaved'};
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

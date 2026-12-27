const databaseName = 'elden-ring-path:progress';
const tableName = 'cycles';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new DOMException('Database upgrade blocked', 'InvalidStateError'));
    };
    request.onupgradeneeded = () => request.result.createObjectStore(tableName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// Keep the revision check and put in the same active transaction. A successful put can still roll back.
// 核对修订号和写入必须在同一事务中完成。单次写入成功后，整个事务仍有可能回滚。
async function atomic(key, decode, revision, next, raw) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(tableName, next ? 'readwrite' : 'readonly', {durability: 'strict'});
      const records = transaction.objectStore(tableName);
      let result, failure;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure ?? transaction.error ?? new DOMException('Save aborted', 'AbortError'));
      const read = records.get(key);
      read.onsuccess = () => {
        try {
          result = decode(read.result);
          if (next && result.revision === revision) {
            records.put(raw, key);
            result = next;
          }
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
    });
  } finally {
    db.close();
  }
}

export async function savedCycles() {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(tableName).objectStore(tableName).getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function openProgressStore({program, scope, accepts, beforeWrite}) {
  const empty = program.createProgress(scope);
  const {characterId, cycleId, dataVersion} = empty;
  const key = [characterId, cycleId];
  const events = new EventTarget();
  let saved = null, pending = null, error = null;
  let status = 'loading', queued = 0, closed = false, notifications = 0, seen = 0;
  let channel, tail = Promise.resolve();

  // The empty view keeps the map usable during a read failure. Only a verified profile or real draft can be exported.
  // 读档失败时，地图可以用空视图继续显示。只有读到的周目和实际暂存的修改可以导出。
  let temporary = !!beforeWrite;
  const state = () => Object.freeze({status, busy: queued > 0, saved, pending, error, temporary,
    canExport: !!pending || (!!saved && !temporary),
    view: pending?.after ?? saved ?? empty, invalidated: notifications !== seen});

  function invalidate() {
    notifications++;
    if (!queued) events.dispatchEvent(new Event('invalidate'));
  }
  try {
    channel = new BroadcastChannel(databaseName);
    channel.onmessage = ({data}) => {
      if (data?.characterId === characterId && data.cycleId === cycleId &&
          (data.dataVersion !== dataVersion || data.revision !== saved?.revision)) invalidate();
    };
  } catch {
    globalThis.addEventListener('focus', invalidate);
  }

  function checkScope(snapshot) {
    if (snapshot.characterId !== characterId || snapshot.cycleId !== cycleId || snapshot.dataVersion !== dataVersion)
      throw new RangeError('Progress belongs to another character, cycle or data version');
    return snapshot;
  }

  function decode(raw) {
    return raw === undefined ? empty : checkScope(program.decodeProgress(raw, dataVersion, accepts));
  }

  // Preserve click order across background reads. A write keeps the revision the player saw.
  // 后台读取期间保留操作顺序，每次写入都要核对玩家操作时看到的修订号。
  function run(action) {
    if (closed) throw new DOMException('Progress store is closed', 'InvalidStateError');
    queued++;
    const result = tail.then(async () => {
      const start = notifications;
      try {
        const outcome = await action();
        status = outcome.status;
        error = outcome.error ?? null;
        if (outcome.saved && !outcome.pending && status !== 'unchanged') {
          saved = outcome.saved;
          seen = start;
        }
        return outcome;
      } finally {
        queued--;
        events.dispatchEvent(new Event('change'));
        if (!queued && start !== notifications) events.dispatchEvent(new Event('invalidate'));
      }
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  function refresh() {
    return run(async () => {
      try {
        const latest = await atomic(key, decode);
        return {status: pending ? 'unsaved' : 'ready', saved: latest};
      } catch (error) {
        return {status: pending ? 'unsaved' : 'unavailable', error};
      }
    });
  }

  async function persist(revision, next) {
    await beforeWrite?.();
    temporary = false;
    const raw = program.encodeProgress(next);
    return atomic(key, decode, revision, next, raw);
  }

  async function commit(transaction, resolving = false) {
    const result = await program.commitProgress(transaction, persist);
    if (result.status === 'unsaved') pending = result.pending;
    if (pending && !resolving && ['stale', 'occupied'].includes(result.status)) pending = transaction;
    if (['saved', 'duplicate'].includes(result.status)) pending = null;
    if (result.status === 'saved') {
      try {
        channel?.postMessage({characterId, cycleId, dataVersion, revision: result.saved.revision});
      } catch {
        // A failed notification cannot undo a durable write.
        // 通知失败不会撤销已落盘的修改。
        invalidate();
      }
    }
    return result;
  }

  function save(transaction, {resolvePending = false} = {}) {
    checkScope(transaction.before);
    checkScope(transaction.after);
    return run(() => {
      const base = resolvePending ? saved : state().view;
      if (!base || transaction.before.revision !== base.revision) return {status: 'stale', saved, pending};
      if (!pending || resolvePending) return commit(transaction);
      // Keep all pending edits together for export or retry.
      // 导出或重试时保留全部未写入的修改。
      return commit({before: pending.before, after: transaction.after, changes: [...pending.changes, ...transaction.changes]});
    });
  }

  // A new write may arrive while the dialog is open. Keep the draft until the checked write succeeds.
  // 弹窗期间其他页面也能写入。只有核对版本并写入成功，才能清除本页暂存。
  function reconcile(preview, choice) {
    return run(async () => {
      if (!pending) return {status: 'stale', saved};
      const latest = await atomic(key, decode);
      const {summary, transaction} = program.planMerge(latest, pending.after, crypto.randomUUID(), {
        source: 'draft', review: preview, choice,
      });
      if (!transaction) return {status: 'choice', saved: latest, summary};
      if (transaction.before === transaction.after) {
        pending = null;
        return {status: 'duplicate', saved: latest};
      }
      return commit(transaction, true);
    });
  }

  await refresh();
  return Object.freeze({
    events, save, refresh, reconcile,
    get state() { return state(); },
    retry() {
      if (!pending) throw new DOMException('No pending operation', 'InvalidStateError');
      const original = pending;
      return run(() => original === pending ? commit(original) : {status: 'stale', saved, pending});
    },
    exportText() {
      const {canExport, view} = state();
      if (!canExport) throw new DOMException('No readable progress to export', 'InvalidStateError');
      return program.encodeProgress(view);
    },
    close() {
      if (queued) throw new DOMException('Progress transaction is active', 'InvalidStateError');
      closed = true;
      channel?.close();
      globalThis.removeEventListener('focus', invalidate);
    },
  });
}

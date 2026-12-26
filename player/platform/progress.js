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
  let status = 'loading', busy = false, closed = false, notifications = 0, seen = 0;
  let channel;

  const state = () => Object.freeze({status, busy, saved, pending, error,
    view: pending?.after ?? saved ?? empty, invalidated: notifications !== seen});

  function invalidate() {
    notifications++;
    events.dispatchEvent(new Event('invalidate'));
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

  async function run(action) {
    if (closed || busy) throw new DOMException('Progress store is closed or busy', 'InvalidStateError');
    busy = true;
    const start = notifications;
    try {
      const result = await action();
      status = result.status;
      error = result.error ?? null;
      if (result.saved && !result.pending && result.status !== 'unchanged') {
        saved = result.saved;
        seen = start;
      }
      return result;
    } finally {
      busy = false;
      events.dispatchEvent(new Event('change'));
    }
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
    const raw = program.encodeProgress(next);
    return atomic(key, decode, revision, next, raw);
  }

  function commit(transaction) {
    return run(async () => {
      const result = await program.commitProgress(transaction, persist);
      if (result.status === 'unsaved') pending = result.pending;
      if (pending && ['stale', 'occupied'].includes(result.status)) pending = transaction;
      if (['saved', 'duplicate'].includes(result.status)) pending = null;
      if (result.status === 'saved') {
        try {
          channel?.postMessage({characterId, cycleId, dataVersion, revision: result.saved.revision});
        } catch {
          // The write has committed. A closed channel cannot turn it into a pending save.
          // 数据已经提交，通知通道失效时仍应确认保存成功。
          invalidate();
        }
      }
      return result;
    });
  }

  function save(transaction, {resolvePending = false} = {}) {
    checkScope(transaction.before);
    checkScope(transaction.after);
    const base = resolvePending ? saved : state().view;
    if (!base || transaction.before.revision !== base.revision)
      throw new RangeError('Recompute the operation against the current progress');
    if (!pending || resolvePending) return commit(transaction);
    // An export must include every unsaved edit. Retry the final snapshot against the original revision.
    // 导出时保留所有未保存的修改。重试时按首次写入前的修订号提交最终快照。
    return commit({before: pending.before, after: transaction.after, changes: [...pending.changes, ...transaction.changes]});
  }

  await refresh();
  return Object.freeze({
    events, save, refresh,
    get state() { return state(); },
    retry() {
      if (!pending) throw new DOMException('No pending operation', 'InvalidStateError');
      return commit(pending);
    },
    exportText() { return program.encodeProgress(state().view); },
    close() {
      if (busy) throw new DOMException('Progress transaction is active', 'InvalidStateError');
      closed = true;
      channel?.close();
      globalThis.removeEventListener('focus', invalidate);
    },
  });
}

function startClient() {
  const worker = new Worker(new URL('./worker.js?well148_1_1', import.meta.url), {type: 'module'});
  const tasks = new Map(), journal = [];
  const failures = new Map();
  let version = null, searchBudget = null, failure = null;

  // Never retain the query, player or site identifiers, response bodies or exception text.
  // 记录中不保存查询内容、玩家与地点编号、响应正文或异常原文。
  function record(id, task, outcome, meter, result) {
    const {action, start} = task;
    const entry = {id, action, outcome, elapsedMs: Math.round(performance.now() - start),
      bytes: meter?.bytes ?? null, readMs: meter?.readMs ?? null};
    if (action === 'open' && result) {
      const {manifest, programVersion, toolVersion, snapshotId, rulesVersion} = result.version;
      searchBudget = result.searchBudget;
      version = {manifest, programVersion, toolVersion, snapshotId, rulesVersion};
    }
    const examined = meter?.examined ?? result?.examined;
    if (Number.isSafeInteger(examined)) entry.examined = examined;
    if (Number.isSafeInteger(result?.total)) entry.candidates = result.total;
    const refusal = result?.answers?.travel?.reason;
    if (refusal) entry.travel = refusal;
    if (outcome === 'ok' && failures.has(action)) {
      entry.nextSuccessAfter = failures.get(action);
      failures.delete(action);
    } else if (outcome !== 'ok' && outcome !== 'cancelled') failures.set(action, id);
    journal.push(entry);
    if (journal.length > 100) journal.shift();
  }

  function report() {
    return JSON.stringify({format: 'player-requests@1', version, searchBudget, requests: journal}, null, 2);
  }

  let next = 0;
  worker.onmessage = ({data: {id, result, error, meter}}) => {
    const task = tasks.get(id);
    if (!task) return;
    record(id, task, error ? error.code || 'failed' : 'ok', meter, result);
    if (error) task.reject(Object.assign(new Error(error.message), {code: error.code}));
    else task.resolve(result);
  };
  worker.onerror = () => {
    failure = new Error('Worker unavailable');
    for (const [id, task] of tasks) {
      record(id, task, 'worker');
      task.reject(failure);
    }
  };
  function request(action, data, signal) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (failure) throw failure;
      function finish(callback, value) {
        signal?.removeEventListener('abort', cancel);
        tasks.delete(id);
        callback(value);
      }
      function cancel() {
        record(id, tasks.get(id), 'cancelled');
        worker.postMessage({id, action: 'cancel'});
        finish(reject, signal.reason);
      }
      tasks.set(id, {action, start: performance.now(), resolve: x => finish(resolve, x), reject: e => finish(reject, e)});
      signal?.addEventListener('abort', cancel, {once: true});
      worker.postMessage({id, action, data});
    });
  }
  return {request, report};
}

export const {request, report} = startClient();

export async function openMap() {
  const response = await fetch('./launch.json', {cache: 'no-store'});
  if (!response.ok) throw new Error('Missing launch configuration');
  const config = await response.json();
  if (document.documentElement.dataset.program !== config.pin?.programVersion)
    throw Object.assign(new Error('Stale launch configuration'), {code: 'incompatible'});
  const root = new URL(config.root, document.baseURI).href;
  const metadata = await request('open', {root, pin: config.pin, budget: config.searchBudget});
  return {config, metadata};
}

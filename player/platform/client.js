export function startClient() {
  const worker = new Worker(new URL('./worker.js', import.meta.url), {type: 'module'});
  const tasks = new Map();
  let next = 0;
  worker.onmessage = ({data: {id, result, error}}) => {
    const task = tasks.get(id);
    if (!task) return;
    if (error) task.reject(Object.assign(new Error(error.message), {code: error.code}));
    else task.resolve(result);
  };
  worker.onerror = () => {
    for (const task of tasks.values()) task.reject(new Error('Worker unavailable'));
  };
  return function request(action, data, signal) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      function finish(callback, value) {
        signal?.removeEventListener('abort', cancel);
        tasks.delete(id);
        callback(value);
      }
      function cancel() {
        worker.postMessage({id, action: 'cancel'});
        finish(reject, signal.reason);
      }
      tasks.set(id, {resolve: x => finish(resolve, x), reject: e => finish(reject, e)});
      signal?.addEventListener('abort', cancel, {once: true});
      worker.postMessage({id, action, data});
    });
  };
}

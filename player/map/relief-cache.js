// The edition reader owns integrity and decompression. Transfer each tile once to the drawing worker.
// 完整性校验和解压由发行包读取器负责。每份地形只向绘图线程传递一次。
export function reliefCache(request, paint, display, disable) {
  const worker = new Worker(new URL('./etching.js?route148_1', import.meta.url), {type: 'module'});
  const loaded = new Map(), pending = new Map(), retry = new Map();
  const limit = 12 * 1024 * 1024;
  let used = 0, busy = false, next = 0, closed = false, job;
  worker.onerror = disable;
  worker.onmessage = ({data}) => {
    if (data.ready) {
      const tile = pending.get(data.ready);
      if (!tile) return;
      pending.delete(data.ready);
      loaded.set(data.ready, tile.size);
      used += tile.size;
    } else {
      busy = false;
      if (job?.id === data.id) display({...job, tinted: data.tinted}, data.bitmap);
      else data.bitmap.close();
    }
    paint();
  };

  function fetchTile({sha256, size}) {
    const controller = new AbortController();
    const entry = {size, controller};
    pending.set(sha256, entry);
    request('terrain', sha256, controller.signal).then(bytes => {
      if (closed || controller.signal.aborted) return;
      entry.sent = true;
      worker.postMessage({key: sha256, bytes}, [bytes.buffer]);
      // Sending frees a download slot even while the drawing worker is busy with an earlier plate.
      // 分块一经转交就让出下载名额，绘图线程处理上一幅图时也能继续读取。
      paint();
    }).catch(() => {
      if (closed || controller.signal.aborted) return;
      pending.delete(sha256);
      retry.set(sha256, performance.now() + 5000);
      paint();
    });
  }

  function visible(tiles, prefetch = false) {
    // Warm only the nearest sheets before the fade starts. Keep previously drawn sheets for a zoom back in.
    // 渐显前只预读最靠近视野中心的地块。玩家缩回后再次放大时，可以复用已绘制的地块。
    const wanted = new Set(tiles.map(t => t.sha256));
    const candidates = prefetch ? tiles.slice(0, 12) : tiles;
    const fetching = prefetch ? new Set(candidates.map(t => t.sha256)) : wanted;
    let slots = 5;
    for (const [key, task] of pending) {
      if (task.sent) continue;
      if (fetching.has(key)) {
        slots--;
        continue;
      }
      task.controller.abort();
      pending.delete(key);
    }
    const available = [];
    for (const tile of candidates) {
      const key = tile.sha256;
      if (loaded.has(key)) {
        available.push(tile);
        loaded.delete(key);
        loaded.set(key, tile.size);
      } else if (slots && pending.size < 25 && !pending.has(key) && !(retry.get(key) > performance.now())) {
        slots--;
        retry.delete(key);
        fetchTile(tile);
      }
    }
    for (const [key, bytes] of loaded) {
      if (used <= limit && loaded.size <= 60) break;
      if (wanted.has(key)) continue;
      loaded.delete(key);
      used -= bytes;
      worker.postMessage({release: key});
    }
    return available;
  }

  return {
    visible,
    draw(view) {
      if (busy) return;
      job = {...view, id: ++next};
      worker.postMessage(job);
      busy = true;
    },
    destroy() {
      closed = true;
      worker.terminate();
      for (const {controller} of pending.values()) controller.abort();
    },
  };
}

const size = 1024, bleed = 4;
const dimensions = {M00: [9728, 9216], M01: [6400, 6912], M10: [5120, 6144]};

// The overview stays underneath until each native tile decodes. Both use master pixels.
// 每块原图解码后才覆盖预览图，两层共用原图像素坐标。
export function createDetail() {
  const sheet = document.createElement('div');
  sheet.className = 'erm-detail';
  sheet.setAttribute('aria-hidden', 'true');
  const tiles = new Map();
  let pending = [], active = 0, signature;

  function load() {
    while (pending.length && active < 6) {
      const {key, left, top} = pending.shift();
      const image = new Image();
      image.alt = '';
      image.draggable = false;
      image.decoding = 'async';
      image.style.left = left + 'px';
      image.style.top = top + 'px';
      tiles.set(key, image);
      active++;
      image.src = new URL('./detail/' + key + '.webp', import.meta.url).href;
      image.decode().then(() => {
        if (tiles.get(key) === image) sheet.append(image);
      }, () => {
        if (tiles.get(key) === image) {
          tiles.delete(key);
          signature = undefined;
        }
      }).finally(() => {
        active--;
        load();
      });
    }
  }

  function clear() {
    pending = [];
    for (const image of tiles.values()) image.removeAttribute('src');
    tiles.clear();
    sheet.replaceChildren();
    sheet.remove();
    signature = undefined;
  }

  function update(plane, overview, {x, y, width, height, scale, density}) {
    const source = dimensions[plane.id];
    const ratio = scale * density * plane.width / overview.naturalWidth;
    if (source?.[0] !== plane.width || source[1] !== plane.height || ratio < (sheet.isConnected ? 1 : 1.15)) {
      if (sheet.isConnected) clear();
      return;
    }
    if (!sheet.isConnected) overview.after(sheet);
    sheet.style.transform = overview.style.transform;
    const step = size * scale;
    const left = Math.max(0, Math.floor(-x / step));
    const top = Math.max(0, Math.floor(-y / step));
    const right = Math.ceil(Math.min(plane.width / size, (width - x) / step));
    const bottom = Math.ceil(Math.min(plane.height / size, (height - y) / step));
    const view = [plane.id, left, top, right, bottom].join('/');
    if (signature === view) return;
    signature = view;

    // The overlap samples real neighbours on both sides of a fractional zoom boundary.
    // 缩放后分界线可能落在像素之间，边缘保留相邻原图像素以消除接缝。
    const visible = new Set();
    pending = [];
    for (let j = top; j < bottom; j++) {
      for (let i = left; i < right; i++) {
        const key = plane.id.toLowerCase() + '-' + i + '-' + j;
        visible.add(key);
        if (tiles.has(key)) continue;
        const distance = Math.hypot(x + (i + .5) * step - width / 2, y + (j + .5) * step - height / 2);
        pending.push({key, distance, left: Math.max(0, i * size - bleed), top: Math.max(0, j * size - bleed)});
      }
    }
    for (const [key, image] of tiles) {
      if (visible.has(key)) continue;
      tiles.delete(key);
      image.remove();
      image.removeAttribute('src');
    }
    pending.sort((a, b) => a.distance - b.distance);
    load();
  }
  return {clear, update};
}

import {artwork, landmarks} from './gazetteer.js';

const byLayer = new Map();
for (const site of landmarks) {
  if (!byLayer.has(site.layer)) byLayer.set(site.layer, []);
  byLayer.get(site.layer).push(site);
}
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s·“”'’-]/g, '').replaceAll('亚坦', '亚坛');
const visible = (site, state) => site.icon !== 87 || state.crater;
const nameOf = (site, state) => site.row === 110000 && state.ashen ? '灰城罗德尔' : site.name;

export function findPlaces(text, state) {
  const term = normalize(text);
  if (!term) return [];
  const matches = [];
  for (const site of landmarks) {
    if (!visible(site, state)) continue;
    const name = nameOf(site, state);
    const names = [name, site.name, site.en];
    if (site.row === 110000 && state.ashen) names.push('Leyndell, Ashen Capital');
    if (site.row === 160000) names.push('火山关底');
    const hits = names.map(normalize).filter(key => key.includes(term));
    if (hits.length) matches.push({...site, name, exact: hits.includes(term)});
  }
  return matches.sort((a, b) => b.exact - a.exact || a.name.length - b.name.length || a.row - b.row);
}

// The camera moves the anchor. Only the overview reduces the original screen-space artwork.
// 镜头只移动地标的定位点。只有远景会缩小图标，中景和近景都按原图比例绘制。
export function placeLayout(layer, project, zoom, width, height, state) {
  const level = zoom < .65 ? 1 : zoom < 1.4 ? 2 : 3;
  const unit = Math.min(1.4, Math.max(.42, Math.min(width / 1920, height / 1024) * .7));
  const size = unit * (level === 1 ? Math.max(.28, zoom / .65) : 1);
  const boxes = [];
  for (const site of byLayer.get(layer) ?? []) {
    if (!visible(site, state)) continue;
    const [tx, ty] = project(site.point);
    if (tx < -160 || ty < -160 || tx > width + 160 || ty > height + 160) continue;
    const [sx, sy, sw, sh, dx, dy, scale] = artwork[site.icon];
    const w = sw * scale * size / 2, h = sh * scale * size / 2;
    const x = tx + dx * size + w, y = ty + dy * size + h;
    if (x + w < 0 || y + h < 0 || x - w > width || y - h > height) continue;
    boxes.push({site, x, y, w, h, tx, ty, sx, sy, sw, sh});
  }
  return {boxes, level};
}

function hit(boxes, [x, y], touch) {
  let best, distance = Infinity;
  for (const box of boxes) {
    const dx = x - box.x, dy = y - box.y;
    const pad = touch ? 22 : 0;
    if (Math.abs(dx) > Math.max(box.w, pad) || Math.abs(dy) > Math.max(box.h, pad)) continue;
    if (dx * dx + dy * dy < distance) {
      distance = dx * dx + dy * dy;
      best = box;
    }
  }
  return best;
}

// Share one caption between mouse, touch and keyboard. Moving the pointer never repaints terrain.
// 鼠标、触屏和键盘共用一个地名框。指针移动时只更新地名，地形画布保持不动。
export function createPlaces(root, refresh) {
  const image = new Image();
  const caption = document.createElement('div');
  caption.className = 'erm-place';
  caption.setAttribute('role', 'status');
  caption.hidden = true;
  root.append(caption);
  let frame, bounds, taken, active, pinned, hovered, state = {};
  image.decoding = 'async';
  image.fetchPriority = 'low';
  image.onload = refresh;
  image.src = new URL('./places.webp', import.meta.url).href;

  function show(box) {
    if (box === active) return;
    active = box;
    caption.hidden = !box;
    if (!box) return;
    const {left, right, top, bottom} = bounds;
    const {tx, ty, w, h, site} = box;
    const name = nameOf(site, state);
    const font = Math.min(24, Math.max(16, right / 125));
    const width = Math.max(1, Math.min(right - left - 12, Math.ceil(name.length * font * 1.1 + 42)));
    const span = Math.ceil(font * 1.85);
    const dx = Math.max(21, w + 2), dy = Math.max(23, h + 6);
    const options = [[tx + dx, ty - span / 2], [tx - dx - width, ty - span / 2],
      [tx - width / 2, ty - dy - span], [tx - width / 2, ty + dy]];
    const fits = ([x, y]) => x >= left && x + width <= right && y >= top && y + span <= bottom;
    const free = ([x, y]) => !taken.some(b => x < b.x + b.w && x + width > b.x - b.w &&
      y < b.y + b.h && y + span > b.y - b.h);
    const [px, py] = options.find(p => fits(p) && free(p)) ?? options.find(fits) ?? options[2];
    const x = Math.max(left + 4, Math.min(px, right - width - 4));
    const y = Math.max(top + 3, Math.min(py, bottom - span - 3));
    caption.textContent = name;
    caption.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + width + 'px;font-size:' + font +
      'px;--aim-x:' + (tx - x) + 'px;--aim-y:' + (ty - y) + 'px';
    caption.dataset.side = x + width < tx ? 'left' : 'right';
  }

  function sync() {
    if (frame.level === 1) return show(undefined);
    const {left, right, top, bottom} = bounds;
    const onscreen = frame.boxes.filter(b => b.tx >= left && b.tx <= right && b.ty >= top && b.ty <= bottom);
    const target = onscreen.find(b => b.site.row === pinned) ??
      (hovered && hit(onscreen, hovered, false)) ??
      onscreen.find(b => Math.abs(b.tx - (left + right) / 2) < 10 && Math.abs(b.ty - (top + bottom) / 2) < 10);
    show(target);
  }

  return {
    draw(ctx, ...args) {
      frame = placeLayout(...args, state);
      if (!image.naturalWidth) {
        frame.boxes.length = 0;
        return [];
      }
      for (const {sx, sy, sw, sh, x, y, w, h} of frame.boxes)
        ctx.drawImage(image, sx, sy, sw, sh, x - w, y - h, w * 2, h * 2);
      return frame.level > 1 ? frame.boxes : [];
    },
    finish(view, obstacles) {
      bounds = view;
      taken = obstacles;
      sync();
    },
    hover(point) {
      if (!frame || frame.level === 1) return;
      if (pinned) {
        if (!point || hit(frame.boxes, point, false)?.site.row === pinned) return;
        pinned = undefined;
      }
      hovered = point;
      sync();
    },
    tap(point) {
      const box = frame && hit(frame.boxes, point, true);
      pinned = box?.site.row === pinned ? undefined : box?.site.row;
      hovered = undefined;
      show(frame?.level > 1 && pinned ? box : undefined);
      return frame?.level === 1 ? box?.site : undefined;
    },
    pin(row) { pinned = row; hovered = undefined; },
    clear() { pinned = hovered = undefined; show(undefined); },
    configure(next) {
      if (state.crater === next.crater && state.ashen === next.ashen) return;
      state = next;
      refresh();
    },
    destroy() { image.onload = null; },
  };
}

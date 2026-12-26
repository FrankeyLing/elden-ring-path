const icons = {
  grace: '<path d="M8 20q8 4 16 0M11 24h10M17 19c-8-3 2-9 2-14 5 8-2 9-2 14Z"/>',
  start: '<path d="M10 26V6l14 5-14 6"/>',
  fork: '<path d="M16 26V16M16 16l-8-8m0 6V8h6m2 8 8-8m-6 0h6v6"/>',
  level: '<path d="M6 23h7v-6h6v-6h7M7 15l8-8H9m6 0v6"/>',
  return: '<path d="M23 24v-7a6 6 0 0 0-6-6H7m6-6-6 6 6 6"/>',
  end: '<path d="m16 5 10 11-10 11L6 16Z"/><path d="m16 12 4 4-4 4-4-4Z" fill="currentColor"/>',
  danger: '<path d="M16 5 4 25h24ZM16 12v5m0 4v.1"/>',
  landmark: '<path d="m6 12 10-6 10 6Zm3 3v7m7-7v7m7-7v7M6 25h20"/>',
  item: '<path d="m16 7 3 6 6 3-6 3-3 6-3-6-6-3 6-3Z"/>',
};
const titles = {grace: '赐福', start: '起点', fork: '岔口', level: '换层', return: '折返',
  end: '终点', danger: '危险', landmark: '地标', item: '物品'};
const colors = {walk: '#ffe498', active: '#fff8d4', return: '#99e4dc', both: '#ffdb89', preview: '#ebeee9'};
const shifts = [[0, -48], [48, 0], [0, 48], [-48, 0], [48, -48], [-48, -48], [48, 48], [-48, 48]];

export function point(p) {
  if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))
    throw new TypeError('Invalid map point');
  return [p[0], p[1]];
}

export function pins(input) {
  const known = new Set();
  return input.map(({id, point: position, label, kind = 'item', count = 1}) => {
    if (typeof id !== 'string' || !id || known.has(id) || typeof label !== 'string' || !label ||
        !Object.hasOwn(icons, kind) || !Number.isSafeInteger(count) || count < 1) throw new TypeError('Invalid pin');
    known.add(id);
    return {id, anchor: point(position), label, kind, count, primary: !['item', 'grace'].includes(kind)};
  });
}

export function lines(input) {
  const paths = input.map(({points, kind = 'walk'}) => {
    if (!Object.hasOwn(colors, kind) || !Array.isArray(points) || points.length < 2) throw new TypeError('Invalid line');
    return {kind, points: points.map(point)};
  });
  if (!paths.some(path => path.kind === 'return')) return paths;
  const outbound = new Map(paths.filter(path => path.kind === 'walk').map(path => [JSON.stringify(path.points), path]));
  return paths.filter(path => {
    if (path.kind !== 'return') return true;
    const match = outbound.get(JSON.stringify([...path.points].reverse()));
    if (!match) return true;
    match.kind = 'both';
    return false;
  });
}

// Draw each verified span separately. Never bridge a gap between two sets of coordinates.
// 每段已核实的折线要单独起笔，禁止在两组坐标之间补线。
export function drawLines(ctx, lines, project) {
  ctx.lineJoin = ctx.lineCap = 'round';
  const segments = [];
  for (const {points, kind} of lines) {
    const path = new Path2D();
    const arrows = [];
    let previous, traveled = 0;
    for (const p of points) {
      const next = project(p);
      if (!previous) path.moveTo(...next);
      else {
        path.lineTo(...next);
        segments.push([previous, next]);
        if (kind === 'active' || kind === 'both') {
          const dx = next[0] - previous[0], dy = next[1] - previous[1];
          const length = Math.hypot(dx, dy);
          if (length && traveled + length >= 48) {
            const t = length >= 48 ? 0.5 : Math.min((48 - traveled) / length, 0.9);
            arrows.push([previous[0] + dx * t, previous[1] + dy * t, Math.atan2(dy, dx)]);
            traveled = 0;
          } else traveled += length;
        }
      }
      previous = next;
    }
    ctx.setLineDash(kind === 'preview' ? [6, 7] : []);
    const stroke = (width, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke(path);
    };
    stroke(10, '#19120d51');
    stroke(7, '#2d231c');
    stroke(kind === 'active' ? 4.5 : 3.4, colors[kind]);
    ctx.setLineDash([]);
    for (const [x, y, angle] of arrows) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      const shape = new Path2D(kind === 'both' ? 'M4 -5L10 0L4 5 M-4 -5L-10 0L-4 5' : 'M-3 -5L3 0L-3 5');
      ctx.strokeStyle = '#261f19';
      ctx.lineWidth = 6;
      ctx.stroke(shape);
      ctx.strokeStyle = colors[kind];
      ctx.lineWidth = 2.8;
      ctx.stroke(shape);
      ctx.restore();
    }
  }
  return segments;
}

const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const overlaps = (a, b) => Math.abs(a.x - b.x) < a.w + b.w && Math.abs(a.y - b.y) < a.h + b.h;

function arrange(items, selected, project, bounds, local) {
  const slots = [];
  const {left, right, top, bottom} = bounds;
  const rank = pin => pin.id === selected ? 2 : Number(pin.primary);
  const ordered = items.slice().sort((a, b) => rank(b) - rank(a));
  for (const pin of ordered) {
    const [tx, ty] = project(pin.anchor);
    if (tx < left || tx > right || ty < top || ty > bottom) continue;
    const y = clamp(ty, top + 22, bottom - 22);
    const overTools = bounds.controls?.some(control => Math.abs(y - control.y) < control.h + 22);
    const x = clamp(tx, left + 22, right - (overTools ? 82 : 22));
    const origin = {x, y, w: 22, h: 22};
    const close = slots.find(other => overlaps(origin, other));
    let placed = close ? null : origin;
    if (close && (local || pin.primary)) {
      for (const [dx, dy] of shifts) {
        const candidate = {...origin, x: x + dx, y: y + dy};
        if (candidate.x >= left + 22 && candidate.x <= right - 22 && candidate.y >= top + 22 &&
            candidate.y <= bottom - 22 && !bounds.controls?.some(other => overlaps(candidate, other)) &&
            !slots.some(other => overlaps(candidate, other))) {
          placed = candidate;
          break;
        }
      }
    }
    if (placed) slots.push({...placed, tx, ty, pin, ids: [pin.id]});
    else close.ids.push(pin.id);
  }
  return slots;
}

function button() {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'erm-pin';
  el.innerHTML = '<span class="erm-face" aria-hidden="true"></span><span class="erm-label"></span>';
  return el;
}

function connector(ctx, {tx, ty, x, y}) {
  if (Math.hypot(x - tx, y - ty) < 2) return;
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(x, y);
  ctx.strokeStyle = '#241912';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.strokeStyle = '#ffedad';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(tx, ty, 3, 0, Math.PI * 2);
  ctx.fillStyle = '#fff1c4';
  ctx.fill();
}

// A label and a segment must overlap on both screen axes and on the segment normal.
// 判断文字是否挡路时，要同时检查横轴、纵轴和线段法向上的投影。
function crosses(box, [[x0, y0], [x1, y1]]) {
  const x = (x0 + x1) / 2 - box.x, y = (y0 + y1) / 2 - box.y;
  const dx = (x1 - x0) / 2, dy = (y1 - y0) / 2;
  const w = box.w + 3, h = box.h + 3;
  return Math.abs(x) <= w + Math.abs(dx) && Math.abs(y) <= h + Math.abs(dy) &&
    Math.abs(dx * y - dy * x) <= w * Math.abs(dy) + h * Math.abs(dx);
}

function placeLabel(ctx, slot, label, bounds, occupied, segments) {
  const {left, top, right, bottom} = bounds;
  const {x, y} = slot;
  const w = Math.max(1, Math.min(96, ctx.measureText(label).width / 2 + 14, (right - left) / 2 - 4));
  const options = [[0, -38], [0, 38], [w + 22, 0], [-w - 22, 0]].map(([dx, dy]) =>
    ({x: clamp(x + dx, left + w + 2, right - w - 2), y: clamp(y + dy, top + 16, bottom - 16), w, h: 15}));
  return options.find(a => !occupied.some(b => overlaps(a, b)) && !segments.some(pair => crosses(a, pair))) ??
    {...options[0], crowded: true};
}

// Keep the original buttons when the camera moves so keyboard focus survives a repaint.
// 移动视野时复用标记按钮，避免重绘丢失键盘焦点。
export function drawPins(ctx, layer, items, selected, project, bounds, zoom, segments) {
  const slots = arrange(items, selected, project, bounds, zoom >= 0.65);
  const occupied = slots.concat(bounds.controls ?? []);
  const existing = new Map(Array.from(layer.children, el => [el.dataset.id, el]));
  ctx.font = '600 13px system-ui';
  for (const slot of slots) {
    const {x, y, pin, ids} = slot;
    connector(ctx, slot);
    const el = existing.get(pin.id) ?? button();
    existing.delete(pin.id);
    el.dataset.id = pin.id;
    el.dataset.kind = pin.kind;
    el.ids = ids;
    el.style.transform = 'translate(' + (x - 22) + 'px,' + (y - 22) + 'px)';
    const active = ids.includes(selected);
    const group = ids.length > 1;
    const number = group ? ids.length : zoom >= 0.65 && pin.count > 1 ? pin.count : 0;
    const endpoint = pin.kind === 'start' || pin.kind === 'end';
    const title = group ? (endpoint ? pin.label + '等 ' : '') + ids.length + ' 处地点' :
      titles[pin.kind] + ' · ' + pin.label;
    el.setAttribute('aria-label', title + (!group && number ? '，' + number + ' 组来源' : ''));
    el.setAttribute('aria-pressed', String(active));
    el.title = title;
    const face = el.firstElementChild;
    const icon = number && !endpoint ? String(number) : pin.kind;
    if (face.dataset.icon !== icon) {
      face.dataset.icon = icon;
      face.innerHTML = number && !endpoint ? String(number) : '<svg viewBox="0 0 32 32">' + icons[pin.kind] + '</svg>';
    }
    const label = el.lastElementChild;
    const text = group ? title : pin.label;
    const box = placeLabel(ctx, slot, text, bounds, occupied, pin.primary || active ? segments : []);
    const show = pin.primary && !box.crowded;
    if (show || active) occupied.push(box);
    label.textContent = text;
    label.style.cssText = 'left:' + (22 + box.x - x) + 'px;top:' + (22 + box.y - y) + 'px;max-width:' + (2 * box.w) + 'px';
    el.classList.toggle('erm-named', show || active);
    if (!el.isConnected) layer.append(el);
  }
  for (const el of existing.values()) el.remove();
}

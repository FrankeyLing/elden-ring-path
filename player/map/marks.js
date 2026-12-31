const icons = {
  directions: '',
  passage: '<path d="M5 26V13a11 11 0 0 1 22 0v13M10 26V13a6 6 0 0 1 12 0v13M14 21h14m-5-5 5 5-5 5"/>',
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
const titles = {passage: '地形预览', directions: '文字走法', grace: '赐福', start: '起点', fork: '岔口', level: '换层', return: '折返',
  end: '终点', danger: '危险', landmark: '地标', item: '物品'};
const colors = {walk: '#ffe498', active: '#89f4da', return: '#99e4dc', both: '#ffdb89', preview: '#ebeee9', directions: '#91e4dc'};
const shifts = [[0, -48], [48, 0], [0, 48], [-48, 0], [48, -48], [-48, -48], [48, 48], [-48, 48]];

export function point(p) {
  if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))
    throw new TypeError('Invalid map point');
  return [p[0], p[1]];
}

// Map coordinates increase to the east and south. Do not invent a bearing for coincident pins.
// 地图坐标向东、向南递增。两个标记重合时不指定方位。
export function bearing([x, y], [u, v]) {
  if (x === u && y === v) return '同一位置';
  const eighth = Math.round(Math.atan2(v - y, u - x) * 4 / Math.PI);
  return ['东', '东南', '南', '西南', '西', '西北', '北', '东北'][(eighth + 8) % 8] + '侧';
}

export function pins(input) {
  const known = new Set();
  return input.map(({id, point: position, label, kind = 'item', count = 1, stepNumber}) => {
    if (typeof id !== 'string' || !id || known.has(id) || typeof label !== 'string' || !label ||
        !Object.hasOwn(icons, kind) || !Number.isSafeInteger(count) || count < 1) throw new TypeError('Invalid pin');
    if (stepNumber !== undefined && (!Number.isSafeInteger(stepNumber) || stepNumber < 1))
      throw new TypeError('Invalid step number');
    known.add(id);
    return {id, anchor: point(position), label, kind, count, stepNumber, primary: !['item', 'grace'].includes(kind)};
  });
}

// The recorded walk rounds world coordinates to four decimal places. Include height before projection.
// 去程记录把世界坐标保留到小数点后四位。匹配时要比较投影前的高度，避免把上下两层合并。
const anchorKey = p => p.map(n => Math.round(n * 10000)).join(',');

function span({points, world, layer, kind = 'walk', routeId, part, first = 0, normalized}) {
  if (!Object.hasOwn(colors, kind) || !Array.isArray(points) || points.length < 2 ||
      !Number.isSafeInteger(first) || first < 0) throw new TypeError('Invalid line');
  if (world !== undefined && (!Array.isArray(world) || world.length !== points.length ||
      world.some(p => !Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite))))
    throw new TypeError('Invalid world points');
  const meta = {first, normalized: true};
  if (layer !== undefined) meta.layer = layer;
  if (routeId !== undefined) meta.routeId = routeId;
  if (part !== undefined) meta.part = part;
  return {kind, points: points.map(point), coords: world ?? points, meta, normalized};
}

// Extra samples must advance along the reversed edge and stay within ten centimetres of it.
// 回程的中间点必须沿着去程的反方向推进，并且离原线段不超过十厘米。
function reverseEnd(back, from, walk, edge) {
  const start = walk.coords[edge + 1], end = walk.coords[edge];
  const delta = end.map((v, axis) => v - start[axis]);
  const length2 = delta.reduce((sum, v) => sum + v * v, 0);
  if (!length2 || walk.keys[edge] === walk.keys[edge + 1]) return;
  let previous = 0;
  for (let i = from + 1; i < back.coords.length; i++) {
    if (back.keys[i] === walk.keys[edge]) return i;
    const offset = back.coords[i].map((v, axis) => v - start[axis]);
    const t = offset.reduce((sum, v, axis) => sum + v * delta[axis], 0) / length2;
    if (t < previous || t > 1 || Math.hypot(...offset.map((v, axis) => v - t * delta[axis])) > 0.1) return;
    previous = t;
  }
}

function sharedEdges(walks, returns) {
  const incoming = new Map();
  for (const path of [...walks, ...returns]) {
    path.keys = path.coords.map(anchorKey);
    path.shared = new Uint8Array(path.points.length - 1);
    if (path.kind !== 'walk') continue;
    for (let edge = 0; edge < path.shared.length; edge++) {
      const key = path.keys[edge + 1];
      if (!incoming.has(key)) incoming.set(key, []);
      incoming.get(key).push({walk: path, edge});
    }
  }
  for (const back of returns) {
    for (let i = 0; i < back.shared.length; i++) {
      for (const {walk, edge} of incoming.get(back.keys[i]) ?? []) {
        if (walk.shared[edge]) continue;
        const end = reverseEnd(back, i, walk, edge);
        if (end === undefined) continue;
        walk.shared[edge] = 1;
        back.shared.fill(1, i, end);
        i = end - 1;
        break;
      }
    }
  }
}

// Split within each original span only. Keep its point indices for the current guide step.
// 每次只拆分一段连续折线，保留原点位序号，便于按当前引导步骤定位。
export function returnPlan(input) {
  const paths = input.map(span);
  const walks = paths.filter(p => !p.normalized && p.kind === 'walk');
  const returns = paths.filter(p => !p.normalized && p.kind === 'return');
  const lines = [], forks = [];
  let turn = null;
  const seen = new Set();
  if (walks.length && returns.length) {
    sharedEdges(walks, returns);
    const start = returns[0].keys[0];
    if (walks.at(-1).keys.at(-1) === start) turn = returns[0].points[0];
    seen.add(start);
    seen.add(returns.at(-1).keys.at(-1));
  }
  for (const {points, kind, shared, meta, keys} of paths) {
    if (!shared?.includes(1)) {
      lines.push({...meta, kind, points});
      continue;
    }
    let first = 0;
    for (let i = 1; i <= shared.length; i++) {
      if (shared[first] === shared[i]) continue;
      if (kind !== 'return' || !shared[first]) {
        lines.push({...meta, first: meta.first + first, kind: shared[first] ? 'both' : kind,
          points: points.slice(first, i + 1)});
      }
      if (kind === 'return' && i < shared.length && !seen.has(keys[i])) {
        seen.add(keys[i]);
        forks.push(points[i]);
      }
      first = i;
    }
  }
  return {lines, turn, forks};
}

export function lines(input) {
  return returnPlan(input).lines;
}

// Draw each verified span separately. Never bridge a gap between two sets of coordinates.
// 每段已核实的折线要单独起笔，禁止在两组坐标之间补线。
export function drawLines(ctx, lines, project) {
  ctx.lineJoin = ctx.lineCap = 'round';
  const segments = [], arrows = [];
  for (const {points, kind} of lines) {
    const path = new Path2D();
    const before = arrows.length;
    let previous, traveled = 0, longest = 0, fallback;
    for (const p of points) {
      const next = project(p);
      if (!previous) path.moveTo(...next);
      else {
        path.lineTo(...next);
        segments.push([previous, next]);
        if (kind === 'directions') traveled += Math.hypot(next[0] - previous[0], next[1] - previous[1]);
        if (kind === 'active' || kind === 'both') {
          const dx = next[0] - previous[0], dy = next[1] - previous[1];
          const length = Math.hypot(dx, dy);
          if (length > longest && length >= 10) {
            longest = length;
            fallback = [previous[0] + dx / 2, previous[1] + dy / 2, Math.atan2(dy, dx), kind,
              kind === 'both' ? Math.min(1, length / 24) : 1];
          }
          if (length && traveled + length >= 48) {
            const t = length >= 48 ? 0.5 : Math.min((48 - traveled) / length, 0.9);
            arrows.push([previous[0] + dx * t, previous[1] + dy * t, Math.atan2(dy, dx), kind, 1]);
            traveled = 0;
          } else traveled += length;
        }
      }
      previous = next;
    }
    ctx.setLineDash(kind === 'directions' ? [1, 10] : kind === 'preview' ? [6, 7] : []);
    // Center a lone dot so the casing of the adjoining walk cannot cover it.
    // 短虚线只够画一个点时，将点放在中间，避开相邻实线的描边。
    if (kind === 'directions' && traveled < 15) ctx.lineDashOffset = -Math.max(0, (traveled - 1) / 2);
    const stroke = (width, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke(path);
    };
    stroke(10, '#19120d51');
    stroke(7, '#2d231c');
    stroke(kind === 'active' ? 4.5 : 3.4, colors[kind]);
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
    if (before === arrows.length && fallback) arrows.push(fallback);
  }
  // A short shared edge can be hidden by the wider casing of the next return leg.
  // 相邻回程线的外框可能盖住短路段的箭头，所以全部线条画完后再画箭头。
  for (const [x, y, angle, kind, scale] of arrows) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.scale(scale, scale);
    const shape = new Path2D(kind === 'both' ? 'M4 -5L10 0L4 5 M-4 -5L-10 0L-4 5' : 'M-3 -5L3 0L-3 5');
    ctx.strokeStyle = '#261f19';
    ctx.lineWidth = 6;
    ctx.stroke(shape);
    ctx.strokeStyle = colors[kind];
    ctx.lineWidth = 2.8;
    ctx.stroke(shape);
    ctx.restore();
  }
  return segments;
}

const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const overlaps = (a, b) => Math.abs(a.x - b.x) < a.w + b.w && Math.abs(a.y - b.y) < a.h + b.h;

// Give each instruction its own target, even when several steps share the same exit.
// 多段走法可能共用一个出口。每个编号都要有独立的点击位置。
const aroundSymbol = shifts.concat(shifts.map(([x, y]) => [x * 1.5, y * 1.5]),
  shifts.map(([x, y]) => [x * 2, y * 2]));
const offsets = [...shifts];
for (let ring = 2; ring <= 5; ring++)
  for (let n = -ring; n < ring; n++)
    offsets.push([n * 46, -ring * 46], [ring * 46, n * 46], [-n * 46, ring * 46], [-ring * 46, -n * 46]);
offsets.sort(([x, y], [u, v]) => x * x + y * y - u * u - v * v);

// Repack crowded directions on a common grid. Independent offsets can waste an entire row of space.
// 逐个挪动编号会留下许多放不下按钮的空隙。遇到拥挤的行程时，改用整齐的空位重新排列。
function directionGrid({left, right, top, bottom, controls = []}, endpoints, count) {
  let cells = [];
  for (const size of [44, 40, 36, 32]) {
    const cols = Math.floor((right - left) / size), rows = Math.floor((bottom - top) / size);
    cells = [];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const x = left + size / 2 + col * size;
        const y = top + (bottom - top - (rows - 1) * size) / 2 + row * size;
        const cell = {x, y, w: size / 2, h: size / 2};
        if (!controls.some(box => overlaps(cell, box)) && !endpoints.some(box => overlaps(cell, box)))
          cells.push(cell);
      }
    }
    if (cells.length >= count) break;
  }
  return cells;
}

function arrange(items, selected, project, bounds, local, segments, symbols, compact = false) {
  let grid;
  const slots = [];
  const {left, right, top, bottom} = bounds;
  const rank = pin => pin.kind === 'start' || pin.kind === 'end' ? 4 :
    pin.kind === 'directions' ? 3 : pin.id === selected ? 2 : Number(pin.primary);
  const ordered = items.slice().sort((a, b) => rank(b) - rank(a));
  for (const pin of ordered) {
    const [tx, ty] = project(pin.anchor);
    if (tx < left || tx > right || ty < top || ty > bottom) continue;
    const y = clamp(ty, top + 22, bottom - 22);
    const overTools = bounds.controls?.some(control => Math.abs(y - control.y) < control.h + 22);
    const x = clamp(tx, left + 22, right - (overTools ? 82 : 22));
    const origin = {x, y, w: 22, h: 22};
    const instruction = pin.kind === 'directions';
    const obscures = ({x, y}) => segments.some(pair => crosses({x, y, w: 15, h: 15}, pair));
    if (pin.kind === 'grace' && !local && obscures(origin)) continue;
    const close = slots.find(other => overlaps(origin, other));
    // Keep both sides of a doorway selectable without shifting the route or the landmark.
    // 入口按钮和普通标记可以让出空位。地标与路线始终保留在原坐标。
    const movable = !pin.primary || pin.kind === 'passage';
    const covers = box => movable && symbols.some(s => overlaps(box, s));
    const blocked = covers(origin);
    let placed = close ? null : origin;
    if (instruction && compact) {
      grid ??= directionGrid(bounds, slots, ordered.filter(item => item.kind === 'directions').length);
      const distance = cell => (cell.x - tx) ** 2 + (cell.y - ty) ** 2;
      grid.sort((a, b) => distance(a) - distance(b));
      const index = grid.findIndex(cell => !obscures(cell));
      placed = grid.splice(Math.max(0, index), 1)[0] ?? placed;
    } else if (instruction || blocked || (close && (local || pin.primary))) {
      const candidates = instruction ? offsets : blocked ? aroundSymbol : shifts;
      for (const [dx, dy] of candidates) {
        const candidate = {...origin, x: x + dx, y: y + dy};
        if (candidate.x >= left + 22 && candidate.x <= right - 22 && candidate.y >= top + 22 &&
            candidate.y <= bottom - 22 && !bounds.controls?.some(other => overlaps(candidate, other)) &&
            !slots.some(other => overlaps(candidate, other))) {
          if (covers(candidate)) {
            placed ??= candidate;
            continue;
          }
          if (instruction && obscures(candidate)) {
            placed ??= candidate;
            continue;
          }
          placed = candidate;
          break;
        }
      }
    }
    if (!placed && instruction && !compact) return arrange(items, selected, project, bounds, local, segments, symbols, true);
    if (placed) slots.push({...placed, tx, ty, pin, ids: [pin.id]});
    else if (close.pin.kind !== 'directions' && !(segments.length && close.pin.primary && pin.kind === 'grace'))
      close.ids.push(pin.id);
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

function connector(ctx, {tx, ty, x, y}, symbols) {
  // Stop the leader at the edge of a landmark instead of drawing over the artwork.
  // 引线在地标边缘收笔，以免遮住建筑细节。
  if (Math.hypot(x - tx, y - ty) < 2) return;
  const dx = x - tx, dy = y - ty;
  for (const box of symbols) {
    const u = tx - box.x, v = ty - box.y;
    if (Math.abs(u) >= box.w || Math.abs(v) >= box.h) continue;
    const t = Math.min(dx ? (Math.sign(dx) * box.w - u) / dx : Infinity,
      dy ? (Math.sign(dy) * box.h - v) / dy : Infinity);
    if (t >= 1) return;
    tx += dx * t;
    ty += dy * t;
    break;
  }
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

// Place the scale last. Preserve the route and its labels if both corners are occupied.
// 最后摆放比例尺。底部两角都被占用时，优先保留路线和地名。
export function rulerLeft({left, right, bottom}, width, occupied, segments, halfHeight = 12) {
  return [right - 78 - width, left + 16].find(start => {
    const box = {x: start + width / 2, y: bottom - 36, w: width / 2 + 5, h: halfHeight};
    return start >= left && start + width <= right &&
      !occupied.some(other => overlaps(box, other)) && !segments.some(pair => crosses(box, pair));
  });
}

// Keep the original buttons when the camera moves so keyboard focus survives a repaint.
// 移动视野时复用标记按钮，避免重绘丢失键盘焦点。
export function drawPins(ctx, layer, items, selected, project, bounds, zoom, segments, symbols = []) {
  const slots = arrange(items, selected, project, bounds, zoom >= 0.65, segments, symbols);
  const occupied = slots.concat(bounds.controls ?? [], symbols);
  const existing = new Map(Array.from(layer.children, el => [el.dataset.id, el]));
  // Measure all labels before the first button write. Reading a canvas font can flush pending styles.
  // 先测完所有地名再写按钮，避免测量文字时逐个触发样式重算。
  ctx.font = '600 13px system-ui';
  for (const slot of slots) {
    const {pin, ids} = slot;
    const active = ids.includes(selected);
    const group = ids.length > 1;
    const number = group ? ids.length : zoom >= 0.65 && pin.count > 1 ? pin.count : 0;
    const endpoint = pin.kind === 'start' || pin.kind === 'end';
    const instruction = pin.kind === 'directions';
    const title = group ? (endpoint ? pin.label + '等 ' : '') + ids.length + ' 处地点' :
      titles[pin.kind] + ' · ' + pin.label;
    const index = !group && pin.stepNumber;
    const text = group ? title : index ? pin.label.replace(/^\d+ · /, '') : pin.label;
    const box = placeLabel(ctx, slot, text, bounds, occupied, pin.primary || active ? segments : []);
    const show = (active || (pin.primary && !instruction)) && !box.crowded;
    if (show) occupied.push(box);
    slot.display = {active, number, endpoint, instruction, title, index, text, box, show};
    connector(ctx, slot, symbols);
  }
  for (const {pin, x, y, ids, display} of slots) {
    const {active, number, endpoint, instruction, title, index, text, box, show} = display;
    const el = existing.get(pin.id) ?? button();
    existing.delete(pin.id);
    if (el.dataset.id !== pin.id) el.dataset.id = pin.id;
    if (el.dataset.kind !== pin.kind) el.dataset.kind = pin.kind;
    el.ids = ids;
    el.style.transform = 'translate(' + (x - 22) + 'px,' + (y - 22) + 'px)';
    const name = title + (ids.length === 1 && number && !instruction ? '，' + number + ' 组来源' : '');
    if (el.getAttribute('aria-label') !== name) el.setAttribute('aria-label', name);
    if (el.getAttribute('aria-pressed') !== String(active)) el.setAttribute('aria-pressed', String(active));
    if (el.title !== title) el.title = title;
    const face = el.firstElementChild;
    const icon = index ? 'step:' + index : instruction ? 'directions:' + pin.count : number && !endpoint ? String(number) : pin.kind;
    if (face.dataset.icon !== icon) {
      face.dataset.icon = icon;
      if (index || instruction) face.textContent = String(index || pin.count);
      else face.innerHTML = number && !endpoint ? String(number) : '<svg viewBox="0 0 32 32">' + icons[pin.kind] + '</svg>';
    }
    const label = el.lastElementChild;
    if (label.textContent !== text) label.textContent = text;
    label.style.left = (22 + box.x - x) + 'px';
    label.style.top = (22 + box.y - y) + 'px';
    label.style.maxWidth = (2 * box.w) + 'px';
    // Keep the current step readable even when every label position covers another landing.
    // 周围挤满落脚点时，当前步骤的编号就贴在图标上。
    if (active && !show && index) {
      if (el.dataset.step !== String(index)) el.dataset.step = String(index);
    } else if (el.dataset.step) delete el.dataset.step;
    el.classList.toggle('erm-named', show);
    if (!el.isConnected) layer.append(el);
  }
  for (const el of existing.values()) el.remove();
  return occupied;
}

import {decodeGrid, localInk, wash} from './hypsometry.js';

// Only the drawing worker holds the decoded contours. Never feed a simplified ring to navigation.
// 只有绘图线程保留解码后的轮廓，简化过的闭环不参与寻路。
const sheets = new Map();

// The field scale is in metres. Each interior spans its own ordered set of floors.
// 室外色标以米为单位，室内色标按各场景实际存在的高度带从低到高排列。
const bandHeight = 12;
const cellSide = 256;
const umber = [110, 104, 73];
const landscape = colorScale(umber, [
  [-2016, [77, 82, 100]], [-1512, [98, 104, 58]], [-1008, [106, 111, 100]],
  [-840, [112, 119, 86]], [-480, [124, 130, 116]], [-180, [138, 144, 91]],
  [-60, [142, 148, 116]], [12, [151, 157, 110]],
  [96, [185, 165, 109]], [192, [198, 170, 127]], [372, [201, 179, 111]],
  [552, [216, 180, 131]], [744, [219, 190, 115]], [936, [224, 192, 151]],
  [1140, [230, 204, 134]], [1416, [232, 211, 168]], [1704, [239, 221, 193]], [1980, [247, 237, 219]],
]);
const paper = {
  sea: '#706c53', plain: '#9c9e76', line: '#614c32',
  rim: '#f7e1b5', ink: '#403421', hatch: '#2824182b',
  floors: colorScale(umber, [
    [0, [152, 144, 102]], [.4, [197, 166, 112]], [.7, [223, 193, 144]], [1, [247, 229, 190]],
  ]),
};
const survey = {
  sea: '#192e30', line: '#a5c3b6',
  rim: '#d4dbc0', ink: '#1b3532', hatch: '#e8e7b313',
  floors: colorScale([42, 65, 66], [
    [0, [48, 76, 82]], [.4, [69, 106, 106]], [.7, [104, 134, 121]], [1, [166, 182, 151]],
  ]),
};

function mix(a, b, t) {
  return a.map((channel, i) => channel + (b[i] - channel) * t);
}

function tint(stops, value) {
  for (let i = 1; i < stops.length; i++) {
    const [high, b] = stops[i];
    if (value > high) continue;
    const [low, a] = stops[i - 1];
    return mix(a, b, Math.max(0, (value - low) / (high - low)));
  }
  return stops.at(-1)[1];
}

// The finite set of elevations shares one swatch per height, including its subdued ink.
// 同一高度的所有地块复用一份配色，切层时也能直接取出暗色。
function colorScale(shadow, stops) {
  const swatches = new Map();
  const rgb = channels => 'rgb(' + channels.map(Math.round).join(',') + ')';
  return value => {
    if (!swatches.has(value)) {
      const color = tint(stops, value);
      swatches.set(value, {lit: rgb(color), shade: rgb(mix(shadow, color, .32))});
    }
    return swatches.get(value);
  };
}

function path(rows, close) {
  const p = new Path2D();
  for (const points of rows) {
    if (points.length < 2) continue;
    p.moveTo(...points[0]);
    for (let i = 1; i < points.length; i++) p.lineTo(...points[i]);
    if (close) p.closePath();
  }
  return p;
}

// Prefer local buffers for a moving or dense view so masks do not stall the page compositor.
// 拖动、缩放或同时绘制大量地块时，优先用独立的像素缓冲区，减少遮罩绘制对页面合成的干扰。
function inkFor(canvas, view) {
  return canvas.getContext('2d', {willReadFrequently: !!view.localRaster});
}

function grain() {
  const canvas = new OffscreenCanvas(256, 256), ctx = canvas.getContext('2d');
  const pixels = ctx.createImageData(256, 256);
  let seed = 75821;
  for (let i = 0; i < pixels.data.length; i += 4) {
    seed = Math.imul(seed, 1664525) + 1013904223 | 0;
    pixels.data.fill(seed >>> 24, i, i + 3);
    pixels.data[i + 3] = 20;
  }
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}
const texture = grain();

function backdrop(ctx, style, w, h, phase) {
  ctx.fillStyle = style.sea;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = style.hatch;
  ctx.lineWidth = .72;
  ctx.beginPath();
  for (let i = -h - phase; i < w; i += 7) {
    ctx.moveTo(i, h);
    ctx.lineTo(i + h, 0);
  }
  ctx.stroke();
}

// Draw edges around the joined silhouette so a tile boundary never becomes a cliff.
// 地块合并后再勾勒外缘，避免把拼接缝画成断崖。
function silhouette(ctx, ground, palette, width, view) {
  const mask = new OffscreenCanvas(ground.width, ground.height), m = inkFor(mask, view);
  m.drawImage(ground, 0, 0);
  m.globalCompositeOperation = 'source-in';
  for (const [color, shift] of [[palette.ink, 1.65], [palette.rim, -.78]]) {
    m.fillStyle = color;
    m.fillRect(0, 0, mask.width, mask.height);
    const d = shift * width;
    ctx.drawImage(mask, d, d);
    ctx.drawImage(mask, d, 0);
    ctx.drawImage(mask, 0, d);
  }
  ctx.drawImage(ground, 0, 0);
}

// A flat square spanning an entire outdoor cell has no local detail. Keep it under rooms.
// 室外整块平面没有局部细节，铺在室内地面下方。
function flatCell(rings, lines) {
  if (lines.length || rings.length !== 1 || rings[0].length !== 5) return false;
  const ring = rings[0];
  return ring.slice(1).every(([x, y], i) => {
    const dx = Math.abs(x - ring[i][0]), dy = Math.abs(y - ring[i][1]);
    return Math.min(dx, dy) < .01 && Math.abs(Math.max(dx, dy) - cellSide) < .01;
  });
}

// Two separately antialiased fills leave a translucent seam over the bright rim.
// 相邻地块分别抗锯齿后，共边会变得半透明，露出下方的亮边。
function closeJoins(ink, view, tiles) {
  const cells = tiles.filter(t => t.kind === 'outside').map(({bounds: [l, t, r, b]}) =>
    [Math.floor((l + r) / (2 * cellSide)), Math.floor((t + b) / (2 * cellSide))]);
  if (cells.length < 2) return;
  const occupied = new Set(cells.map(cell => cell.join()));
  const {left, top, width, height, scale} = view;
  ink.resetTransform();
  ink.globalCompositeOperation = 'destination-over';
  ink.globalAlpha = 1;

  // Visit each shared edge once, from the cell below or to its right.
  // 每条共边只从下方或右侧的地块补绘一次。
  for (const vertical of [true, false]) {
    const [across, along] = vertical ? [width, height] : [height, width];
    const strip = new OffscreenCanvas(vertical ? 1 : width, vertical ? height : 1);
    const mask = inkFor(strip, view);
    for (const [col, row] of cells) {
      const neighbour = vertical ? [col - 1, row] : [col, row - 1];
      if (!occupied.has(neighbour.join())) continue;
      const x = (col * cellSide - left) * scale, y = (row * cellSide - top) * scale;
      const [edge, origin] = vertical ? [x, y] : [y, x];
      const pos = Math.floor(edge), start = Math.max(0, Math.floor(origin));
      const size = Math.min(along, Math.ceil(origin + cellSide * scale)) - start;
      if (edge === pos || pos < 1 || pos >= across - 1 || size <= 0) continue;
      const [sx, sy, w, h] = vertical ? [pos, start, 1, size] : [start, pos, size, 1];

      // Mask the original colour with ground on both sides to preserve holes and cliffs.
      // 用两侧地面裁剪共边的原色，保留孔洞和崖边的轮廓。
      for (const d of [0, -1, 1]) {
        mask.globalCompositeOperation = d ? 'destination-in' : 'copy';
        mask.drawImage(ink.canvas, vertical ? sx + d : sx, vertical ? sy : sy + d, w, h, 0, 0, w, h);
      }
      for (let i = 0; i < 2; i++) ink.drawImage(strip, 0, 0, w, h, sx, sy, w, h);
    }
  }
}

// Use the decoded outlines before applying the camera transform. A nearby floor
// may fill a missing footstep, but must never cover the selected floor.
// 在相机变换前直接核对已解码的轮廓。邻层只补上落脚点所在的坡面，不能遮挡当前层。
function slopeBand(ink, tile, layers, {floor, slope}) {
  const [x, y, adjacent] = slope;
  const contains = level => {
    const band = layers.find(b => b.level === level);
    return band && ink.isPointInPath(band.surface, x - tile.point[0], tile.point[1] - y, 'evenodd');
  };
  if (!contains(floor) && contains(adjacent)) return adjacent;
}

function drawGround(ctx, view, tiles, style, indoor, low, high, activeOnly = false) {
  if (!tiles.length) return;
  const {left, top, scale, width, height} = view;
  const ground = new OffscreenCanvas(width, height), ink = inkFor(ground, view);
  const pen = Math.min(1.6, Math.max(.68, scale / 4));
  const following = indoor && view.floor != null;
  const bands = [];
  for (const tile of tiles) {
    const layers = sheets.get(tile.sha256);
    const selected = following && tile.id === view.foreground;
    const slope = selected && view.slope ? slopeBand(ink, tile, layers, view) : undefined;
    for (const band of layers) {
      if (tile.kind === 'outside' && band.plain) continue;
      // Draw the current floor last even under an overlapping bridge or roof.
      // 最后绘制脚下这一层，防止上方的桥面或屋顶遮住它。
      const active = following ? selected && (band.level === view.floor || band.level === slope) :
        low == null || (band.level + bandHeight >= low - 6 && band.level <= high + 6);
      if (active || !activeOnly) bands.push({...band, tile, active, top: selected && band.level === view.floor});
    }
  }
  bands.sort((a, b) => Number(a.active) - Number(b.active) || Number(a.top) - Number(b.top) || a.level - b.level);
  const paint = !indoor && localInk(view, bands);
  for (const {level, rank, surface, contours, tile, active, grid, bounds} of bands) {
    const [x, y] = tile.point;
    if (bounds && (x + bounds[2] < left - 2 / scale || y - bounds[1] < top - 2 / scale ||
      x + bounds[0] > left + (width + 2) / scale || y - bounds[3] > top + (height + 2) / scale)) continue;
    ink.setTransform(scale, 0, 0, -scale, (x - left) * scale, (y - top) * scale);
    // Keep even the deepest selected room brighter than the silhouettes overhead.
    // 跟随时用色阶较亮的一半绘制脚下的地面，让最深处的房间也能从上方楼层的暗影中显出来。
    const pigment = indoor ? style.floors(following && active ? .5 + rank * .5 : rank) : landscape(level);
    // Keep a solid floor beneath the selected level, even when the levels do not overlap.
    // 先画其他楼层独有的地面，再用当前楼层覆盖重叠处。
    const illuminated = paint && active;
    ink.fillStyle = illuminated && grid ? wash(ink, grid, paint) :
      illuminated ? paint(level + bandHeight / 2).lit : active ? pigment.lit : pigment.shade;
    ink.globalAlpha = 1;
    ink.fill(surface, 'evenodd');
    if (following && !active) continue;
    ink.lineJoin = ink.lineCap = 'round';
    for (const [altitude, strokes] of contours) {
      const measured = paint && active && altitude != null;
      const major = measured && altitude % 10 === 0;
      ink.strokeStyle = measured ? paint(altitude).line : style.line;
      ink.globalAlpha = !active ? .26 : major ? .74 : .54;
      ink.lineWidth = pen * (major ? 1.35 : 1) / scale;
      ink.stroke(strokes);
    }
    if (indoor && active) {
      ink.lineWidth = pen / scale;
      ink.strokeStyle = style.rim;
      ink.globalAlpha = .65;
      ink.stroke(surface);
    }
  }
  if (!indoor && tiles.length > 1) closeJoins(ink, view, tiles);
  // Only the selected band needs its rim. Skip the composite outline of all other storeys.
  // 跟随时只保留当前层的描边，省去叠加所有楼层后生成的外轮廓。
  if (following) ctx.drawImage(ground, 0, 0);
  else silhouette(ctx, ground, style, pen, view);
  return Boolean(paint);
}

// A cutaway exposes real contours only. Never stretch either landing to fill a gap.
// 剖开处只显露原有轮廓，两个落点之间的空隙不做拉伸或补线。
function feather(ctx, x, y, radius) {
  const edge = ctx.createRadialGradient(x, y, radius * .54, x, y, radius);
  edge.addColorStop(0, '#000');
  edge.addColorStop(1, '#0000');
  ctx.fillStyle = edge;
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

function visibleRect(view, left, top, right, bottom) {
  const x = Math.max(0, Math.floor(left)), y = Math.max(0, Math.floor(top));
  const width = Math.min(view.width, Math.ceil(right)) - x;
  const height = Math.min(view.height, Math.ceil(bottom)) - y;
  if (width > 0 && height > 0) return [x, y, width, height];
}

function cutaway(ctx, view, win) {
  const {scale, tiles, cool} = view;
  const x = (win.center[0] - view.left) * scale, y = (win.center[1] - view.top) * scale;
  const radius = win.radius * scale;
  const rect = visibleRect(view, x - radius, y - radius, x + radius, y + radius);
  if (!rect) return;
  const [l, t, width, height] = rect;
  const patch = new OffscreenCanvas(width, height), ink = inkFor(patch, view);
  const crop = {width, height, scale, localRaster: view.localRaster, left: view.left + l / scale, top: view.top + t / scale};
  const adjacent = tiles.filter(tile => tile.id === win.scene);
  drawGround(ink, crop, adjacent, cool ? survey : paper, true, win.height - 6, win.height + 6, true);
  ink.globalCompositeOperation = 'destination-in';
  feather(ink, x - l, y - t, radius);
  ctx.drawImage(patch, l, t);
}

// The backing fills gaps between contours. Only the backing can fade into the atlas.
// 纸纹填充轮廓间的空隙，只有纸纹外沿可以淡入世界底图。
function backing(ctx, style, view) {
  const {left, top, scale, width, height, tiles} = view;
  const base = new OffscreenCanvas(width, height), brush = inkFor(base, view);
  const mask = new OffscreenCanvas(width, height), m = inkFor(mask, view);
  for (const tile of tiles) {
    const [l, t, r, b] = tile.bounds;
    const pad = tile.kind === 'scene' ? 24 : 2;
    m.fillRect((l - left - pad) * scale, (t - top - pad) * scale, (r - l + 2 * pad) * scale, (b - t + 2 * pad) * scale);
  }
  backdrop(brush, style, width, height, ((left + top) * scale - height) % 7);
  brush.fillStyle = paper.plain;
  brush.globalAlpha = .24;
  for (const tile of tiles) {
    if (tile.kind !== 'outside') continue;
    const [x, y] = tile.point;
    for (const band of sheets.get(tile.sha256)) {
      if (!band.plain) continue;
      brush.setTransform(scale, 0, 0, -scale, (x - left) * scale, (y - top) * scale);
      brush.fill(band.surface);
    }
  }
  brush.resetTransform();
  brush.globalAlpha = 1;
  brush.globalCompositeOperation = 'destination-in';
  brush.filter = 'blur(' + Math.min(22, Math.round(10 * scale)) + 'px)';
  brush.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = 'destination-over';
  ctx.drawImage(base, 0, 0);
}

// Clip the composite, never the geometry. Six pixels cover the stroke, shadow and filtering.
// 仅裁剪合成范围，保留完整轮廓。描边、投影和采样边缘共预留六个像素。
function roomClip(view, rooms) {
  const {left, top, scale} = view;
  const pad = 6 + .005 * scale; // Include half a centimetre of rounding. / 另留半厘米的坐标舍入余量。
  let clip;
  for (const {bounds: [l, t, r, b]} of rooms) {
    const rect = visibleRect(view, (l - left) * scale - pad, (t - top) * scale - pad,
      (r - left) * scale + pad, (b - top) * scale + pad);
    if (!rect) continue;
    clip ??= new Path2D();
    clip.rect(...rect);
  }
  return clip;
}

function underlay(ctx, view, rooms, style) {
  const clip = view.localRaster && roomClip(view, rooms);
  if (view.localRaster && !clip) return;
  const layer = new OffscreenCanvas(view.width, view.height), ink = inkFor(layer, view);
  if (clip) ink.clip(clip);
  drawGround(ink, view, rooms, style, true);
  ctx.save();
  if (clip) ctx.clip(clip);
  ctx.globalCompositeOperation = 'destination-over';
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}

function paint(view) {
  const {width, height, tiles, cool, low, high, indoor, foreground, windows = []} = view;
  const fields = tiles.filter(t => t.kind !== 'scene');
  const rooms = tiles.filter(t => t.kind === 'scene' && t.id !== foreground);
  const style = cool ? survey : paper;
  const canvas = new OffscreenCanvas(width, height), ctx = inkFor(canvas, view);
  const tinted = drawGround(ctx, view, fields, paper, false, indoor ? undefined : low, indoor ? undefined : high);

  // Source-atop limits each doorway to existing outdoor pixels. Behind that composite,
  // destination-over fills every uncovered room, including courtyards and distant floors.
  // 入口渐变只叠在已有的室外地面上。随后从背面补齐全部室内地面，包括天井和远处的楼层。
  ctx.globalCompositeOperation = 'source-atop';
  for (const win of windows) if (!win.outside) cutaway(ctx, view, win);
  if (rooms.length) underlay(ctx, view, rooms, style);
  if (foreground) {
    ctx.globalCompositeOperation = 'source-over';
    drawGround(ctx, view, tiles.filter(t => t.id === foreground), style, true, low, high);
  }
  backing(ctx, indoor || !fields.length ? style : paper, view);
  ctx.globalCompositeOperation = 'source-atop';
  ctx.globalAlpha = .65;
  ctx.fillStyle = ctx.createPattern(texture, 'repeat');
  ctx.fillRect(0, 0, width, height);
  return {bitmap: canvas.transferToImageBitmap(), tinted};
}

// Batch equal-height strokes and cull by their full extent, including open contours.
// 合并同高线条。绘制前按完整边界裁除视野外的地面，边界包括未闭合的等高线。
function sheet([level, rings, lines], data, rank) {
  const [samples, heights] = data ?? [];
  const groups = new Map();
  let bounds;
  if (data) {
    bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const rows of [rings, lines]) for (const row of rows) for (const [x, z] of row) {
      bounds[0] = Math.min(bounds[0], x);
      bounds[1] = Math.min(bounds[1], z);
      bounds[2] = Math.max(bounds[2], x);
      bounds[3] = Math.max(bounds[3], z);
    }
  }
  lines.forEach((line, index) => {
    const height = heights?.[index];
    if (!groups.has(height)) groups.set(height, []);
    groups.get(height).push(line);
  });
  const contours = Array.from(groups, ([height, rows]) => [height, path(rows, false)]);
  return {level, rank, plain: flatCell(rings, lines), surface: path(rings, true), contours,
    bounds, grid: samples && decodeGrid(samples, level, bounds)};
}

self.onmessage = ({data}) => {
  if (data.release) {
    sheets.delete(data.release);
  } else if (data.bytes) {
    const {layers, relief} = JSON.parse(new TextDecoder().decode(data.bytes));
    // Use the complete, ordered sheet even for a single floor or a doorway cutaway.
    // 选中单层或透过入口查看时，依旧按完整场景的高度顺序取色。
    sheets.set(data.key, layers.map((row, i) => sheet(row, relief?.[i],
      layers.length === 1 ? .5 : i / (layers.length - 1))));
    self.postMessage({ready: data.key});
  } else {
    const {bitmap, tinted} = paint(data);
    self.postMessage({bitmap, tinted, id: data.id}, [bitmap]);
  }
};

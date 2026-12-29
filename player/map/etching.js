// Only the drawing worker holds the decoded contours. Never feed a simplified ring to navigation.
// 只有绘图线程保留解码后的轮廓，简化过的闭环不参与寻路。
const sheets = new Map();
const paper = {
  sea: '#706c53', muted: '#8c896a', land: ['#9c9e76', '#c0b28b', '#d5c39e'], line: '#614c32',
  rim: '#f7e1b5', ink: '#403421', hatch: '#2824182b',
};
const survey = {
  sea: '#192e30', muted: '#3c5351', land: ['#485f59', '#586f67', '#76837a'], line: '#a5c3b6',
  rim: '#d4dbc0', ink: '#1b3532', hatch: '#e8e7b313',
};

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
  const side = 256;
  return ring.slice(1).every(([x, y], i) => {
    const dx = Math.abs(x - ring[i][0]), dy = Math.abs(y - ring[i][1]);
    return Math.min(dx, dy) < .01 && Math.abs(Math.max(dx, dy) - side) < .01;
  });
}

function drawGround(ctx, view, tiles, style, indoor, low, high, activeOnly = false) {
  if (!tiles.length) return;
  const {left, top, scale, width, height} = view;
  const ground = new OffscreenCanvas(width, height), ink = inkFor(ground, view);
  const pen = Math.min(1.6, Math.max(.68, scale / 4));
  const bands = [];
  for (const tile of tiles) {
    for (const band of sheets.get(tile.sha256)) {
      if (tile.kind === 'outside' && band.plain) continue;
      const active = low == null || (band.level + 12 >= low - 6 && band.level <= high + 6);
      if (active || !activeOnly) bands.push({...band, tile, active});
    }
  }
  bands.sort((a, b) => Number(a.active) - Number(b.active) || a.level - b.level);
  const levels = bands.filter(b => b.active).map(b => b.level);
  const min = Math.min(...levels), span = Math.max(12, Math.max(...levels) - min);
  for (const {level, surface, contours, tile, active} of bands) {
    const [x, y] = tile.point;
    ink.setTransform(scale, 0, 0, -scale, (x - left) * scale, (y - top) * scale);
    const index = Math.max(0, Math.min(2, Math.round(2 * (level - min) / span)));
    // Keep a solid floor beneath the selected level, even when the levels do not overlap.
    // 先画其他楼层独有的地面，再用当前楼层覆盖重叠处。
    ink.fillStyle = active ? style.land[index] : style.muted;
    ink.globalAlpha = 1;
    ink.fill(surface, 'evenodd');
    ink.lineWidth = pen / scale;
    ink.lineJoin = ink.lineCap = 'round';
    ink.strokeStyle = style.line;
    ink.globalAlpha = active ? .54 : .26;
    ink.stroke(contours);
    if (indoor && active) {
      ink.strokeStyle = style.rim;
      ink.globalAlpha = .65;
      ink.stroke(surface);
    }
  }
  silhouette(ctx, ground, style, pen, view);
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

function cutaway(ctx, view, win) {
  const {scale, tiles, cool} = view;
  const x = (win.center[0] - view.left) * scale, y = (win.center[1] - view.top) * scale;
  const radius = win.radius * scale;
  const l = Math.max(0, Math.floor(x - radius)), t = Math.max(0, Math.floor(y - radius));
  const width = Math.min(view.width, Math.ceil(x + radius)) - l;
  const height = Math.min(view.height, Math.ceil(y + radius)) - t;
  if (width <= 0 || height <= 0) return;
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
  brush.fillStyle = paper.land[0];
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

function paint(view) {
  const {width, height, tiles, cool, low, high, indoor, foreground, windows = []} = view;
  const fields = tiles.filter(t => t.kind !== 'scene');
  const rooms = tiles.filter(t => t.kind === 'scene' && t.id !== foreground);
  const style = cool ? survey : paper;
  const canvas = new OffscreenCanvas(width, height), ctx = inkFor(canvas, view);
  drawGround(ctx, view, fields, paper, false, indoor ? undefined : low, indoor ? undefined : high);

  // Source-atop limits each doorway to existing outdoor pixels. Behind that composite,
  // destination-over fills every uncovered room, including courtyards and distant floors.
  // 入口渐变只叠在已有的室外地面上。随后从背面补齐全部室内地面，包括天井和远处的楼层。
  ctx.globalCompositeOperation = 'source-atop';
  for (const win of windows) if (!win.outside) cutaway(ctx, view, win);
  if (rooms.length) {
    const layer = new OffscreenCanvas(width, height);
    drawGround(inkFor(layer, view), view, rooms, style, true);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.drawImage(layer, 0, 0);
  }
  if (foreground) {
    ctx.globalCompositeOperation = 'source-over';
    drawGround(ctx, view, tiles.filter(t => t.id === foreground), style, true, low, high);
  }
  backing(ctx, indoor || !fields.length ? style : paper, view);
  ctx.globalCompositeOperation = 'source-atop';
  ctx.globalAlpha = .65;
  ctx.fillStyle = ctx.createPattern(texture, 'repeat');
  ctx.fillRect(0, 0, width, height);
  return canvas.transferToImageBitmap();
}

self.onmessage = ({data}) => {
  if (data.release) {
    sheets.delete(data.release);
  } else if (data.bytes) {
    const {layers} = JSON.parse(new TextDecoder().decode(data.bytes));
    sheets.set(data.key, layers.map(([level, rings, lines]) => ({
      level, plain: flatCell(rings, lines), surface: path(rings, true), contours: path(lines, false),
    })));
    self.postMessage({ready: data.key});
  } else {
    const bitmap = paint(data);
    self.postMessage({bitmap, id: data.id}, [bitmap]);
  }
};

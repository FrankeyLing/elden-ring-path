// Only the drawing worker holds the decoded contours. Never feed a simplified ring to navigation.
// 只有绘图线程保留解码后的轮廓，简化过的闭环不参与寻路。
const sheets = new Map();
const paper = {
  sea: '#706c53', land: ['#9c9e76', '#c0b28b', '#d5c39e'], line: '#614c32',
  rim: '#f7e1b5', ink: '#403421', hatch: '#2824182b',
};
const survey = {
  sea: '#192e30', land: ['#485f59', '#586f67', '#76837a'], line: '#a5c3b6',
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
function silhouette(ctx, ground, palette, width) {
  const mask = new OffscreenCanvas(ground.width, ground.height), m = mask.getContext('2d');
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

function drawGround(ctx, {left, top, scale, width, height}, tiles, style, indoor, low, high, outlines = false) {
  const ground = new OffscreenCanvas(width, height), ink = ground.getContext('2d');
  const pen = Math.min(1.6, Math.max(.68, scale / 4));
  const bands = [];
  for (const tile of tiles) {
    for (const band of sheets.get(tile.sha256)) {
      const active = low == null || (band.level + 12 >= low - 6 && band.level <= high + 6);
      bands.push({...band, tile, active});
    }
  }
  bands.sort((a, b) => Number(a.active) - Number(b.active) || a.level - b.level);
  const levels = bands.filter(b => b.active).map(b => b.level);
  const min = Math.min(...levels), span = Math.max(12, Math.max(...levels) - min);
  for (const {level, surface, contours, tile, active} of bands) {
    const [x, y] = tile.point;
    ink.setTransform(scale, 0, 0, -scale, (x - left) * scale, (y - top) * scale);
    const index = Math.max(0, Math.min(2, Math.round(2 * (level - min) / span)));
    ink.fillStyle = style.land[index];
    if (outlines && !active) {
      // Other floors can cross the same point in plan. Retain their edges, never their fill.
      // 不同楼层可能在平面上重叠。其他楼层只留轮廓，以免遮住当前入口。
      ink.strokeStyle = style.land[0];
      ink.lineWidth = pen * 1.25 / scale;
      ink.globalAlpha = .56;
      ink.stroke(surface);
      continue;
    }
    ink.globalAlpha = active ? 1 : .17;
    ink.fill(surface, 'evenodd');
    ink.lineWidth = pen / scale;
    ink.lineJoin = ink.lineCap = 'round';
    ink.strokeStyle = style.line;
    ink.globalAlpha = active ? .54 : .06;
    ink.stroke(contours);
    if (indoor && active) {
      ink.strokeStyle = style.rim;
      ink.globalAlpha = .65;
      ink.stroke(surface);
    }
  }
  silhouette(ctx, ground, style, pen);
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
  const patch = new OffscreenCanvas(width, height), ink = patch.getContext('2d');
  const crop = {width, height, scale, left: view.left + l / scale, top: view.top + t / scale};
  const adjacent = tiles.filter(tile => win.ids.includes(tile.id));
  if (win.outside) drawGround(ink, crop, adjacent, paper, false, win.height - 6, win.height + 6);
  else drawGround(ink, crop, adjacent, cool ? survey : paper, true, win.height - 6, win.height + 6, true);
  ink.globalCompositeOperation = 'destination-in';
  feather(ink, x - l, y - t, radius);
  ctx.drawImage(patch, l, t);
}

function paint(view) {
  const {left, top, scale, width, height, cool, low, high, indoor, windows = []} = view;
  const tiles = view.tiles.filter(tile => (tile.kind === 'scene') === indoor);
  const style = indoor && cool ? survey : paper;
  const canvas = new OffscreenCanvas(width, height), ctx = canvas.getContext('2d');
  backdrop(ctx, style, width, height, ((left + top) * scale - height) % 7);
  // Keep the interior above the hillside when the active step crosses the threshold.
  // 步骤从门外切到门内时，洞室始终画在山坡上方。
  if (indoor) for (const win of windows) cutaway(ctx, view, win);
  drawGround(ctx, view, tiles, style, indoor, low, high, indoor && windows.length > 0);
  if (!indoor) for (const win of windows) cutaway(ctx, view, win);
  ctx.globalCompositeOperation = 'overlay';
  ctx.fillStyle = ctx.createPattern(texture, 'repeat');
  ctx.fillRect(0, 0, width, height);

  // Feather only the outside of the available coverage, including holes left by failed reads.
  // 只在已加载地块的外围渐隐，读取失败的地块下仍可见世界地图。
  const mask = new OffscreenCanvas(width, height), m = mask.getContext('2d');
  m.fillStyle = '#000';
  for (const {bounds: [l, t, r, b]} of tiles) {
    const pad = indoor ? 24 : 2;
    m.fillRect((l - left - pad) * scale, (t - top - pad) * scale, (r - l + 2 * pad) * scale, (b - t + 2 * pad) * scale);
  }
  for (const win of windows) {
    const x = (win.center[0] - left) * scale, y = (win.center[1] - top) * scale;
    feather(m, x, y, win.radius * scale);
  }
  ctx.globalCompositeOperation = 'destination-in';
  ctx.filter = 'blur(' + Math.min(22, Math.round(10 * scale)) + 'px)';
  ctx.drawImage(mask, 0, 0);
  return canvas.transferToImageBitmap();
}

self.onmessage = ({data}) => {
  if (data.release) {
    sheets.delete(data.release);
  } else if (data.bytes) {
    const {layers} = JSON.parse(new TextDecoder().decode(data.bytes));
    sheets.set(data.key, layers.map(([level, rings, lines]) => ({
      level, surface: path(rings, true), contours: path(lines, false),
    })));
    self.postMessage({ready: data.key});
  } else {
    const bitmap = paint(data);
    self.postMessage({bitmap, id: data.id}, [bitmap]);
  }
};

// Height samples belong to the ink, never to the route planner.
// 高度样本只用于绘图，不参与路线规划。
export const meadow = [
  [81, 110, 98], [127, 145, 104], [175, 166, 107], [208, 178, 113],
  [225, 193, 136], [239, 214, 161], [252, 235, 197],
];
const earth = [[35, 57, 53], [95, 71, 38], [123, 76, 42]];
const unit = 2;
const clamp = x => Math.max(0, Math.min(x, 1));

function blend(colors, position) {
  const x = position * (colors.length - 1);
  const i = Math.min(colors.length - 2, Math.floor(x));
  return colors[i].map((c, j) => Math.round(c + (colors[i + 1][j] - c) * (x - i)));
}

export function decodeGrid([x, z, width, height, bytes], base, bounds) {
  const raw = atob(bytes);
  if (raw.length !== width * height) throw new Error('Invalid elevation grid');
  const values = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) values[i] = raw.charCodeAt(i);

  // Extend colour by one texel beyond a shared edge. The original path clips the paper exactly.
  // 在共边外延展一个采样点的颜色。地面边界始终按原始轮廓裁切。
  const left = Math.min(-1, Math.floor((bounds[0] - x) / unit) - 1);
  const top = Math.min(-1, Math.floor((bounds[1] - z) / unit) - 1);
  const stride = Math.max(width + 1, Math.ceil((bounds[2] - x) / unit) + 2) - left;
  const rows = Math.max(height + 1, Math.ceil((bounds[3] - z) / unit) + 2) - top;
  const wash = new Uint8Array(stride * rows), light = new Int8Array(wash.length);
  for (let row = 0; row < rows; row++) {
    const y = Math.min(height - 1, Math.max(0, row + top));
    for (let col = 0; col < stride; col++) {
      const u = Math.min(width - 1, Math.max(0, col + left));
      const i = y * width + u, k = row * stride + col;
      const west = u ? values[i - 1] : 0, east = u + 1 < width ? values[i + 1] : 0;
      const north = values[i + width], south = values[i - width];
      const v = values[i] || west || east || north || south;
      wash[k] = v || 120;
      if (v) {
        const slope = (east || v) - (west || v) - (north || v) + (south || v);
        light[k] = Math.min(10, Math.max(-12, Math.round(slope * .78)));
      }
    }
  }
  return {x, z, width, height, values, base: base - 24, wash, light, stride, rows,
    transform: new DOMMatrix([unit, 0, 0, unit, x + unit * left - 1, z + unit * top - 1])};
}

// A smooth window lets a hillside enter gradually. Count ground area, not vertices or tile count.
// 用平滑权重让远处坡地逐渐进入色标。面积相同的地面权重相同，不受顶点密度或地块数影响。
function distribution(view, bands) {
  const radiusX = view.width / (2 * view.scale), radiusY = view.height / (2 * view.scale);
  const cx = view.left + radiusX, cy = view.top + radiusY;
  // Count only the topmost visible sample at each ground position, in reverse paint order.
  // 按绘制顺序从上到下遍历，重叠处只统计最上层的可见样本。
  const left = Math.floor(view.left / unit), top = Math.floor(view.top / unit);
  const stride = Math.ceil(2 * radiusX / unit) + 2, rows = Math.ceil(2 * radiusY / unit) + 2;
  const seen = new Uint8Array(stride * rows);
  const weights = new Map();
  for (let n = bands.length - 1; n >= 0; n--) {
    const {grid, tile, active} = bands[n];
    if (!grid || !active) continue;
    const {x, z, width, height, values, base} = grid;
    const dx = tile.point[0] + x - cx, dy = cy - tile.point[1] + z;
    const start = Math.max(0, Math.ceil((-radiusX - dx) / unit));
    const end = Math.min(width, Math.ceil((radiusX - dx) / unit));
    if (start >= end) continue;
    const startX = Math.round((tile.point[0] + x) / unit) - left;
    const startY = Math.round((tile.point[1] - z) / unit) - top;
    const counts = new Float64Array(256);
    for (let row = Math.max(0, Math.ceil((-radiusY - dy) / unit)); row < height; row++) {
      const v = (dy + row * unit) / radiusY;
      if (v >= 1) break;
      const w = (1 - v * v) ** 2;
      const offset = (startY - row) * stride + startX;
      for (let col = start; col < end; col++) {
        const value = values[row * width + col];
        if (!value || seen[offset + col]) continue;
        seen[offset + col] = 1;
        counts[value] += w * (1 - ((dx + col * unit) / radiusX) ** 2) ** 2;
      }
    }
    for (let i = 1; i < counts.length; i++) {
      if (!counts[i]) continue;
      const h = Math.round(base + i / 4);
      weights.set(h, (weights.get(h) ?? 0) + counts[i]);
    }
  }
  if (!weights.size) return;
  // Spread each metre over its neighbours. Narrow plains keep visible slopes without amplifying noise.
  // 每米高度的权重平滑分摊到附近高度，让缓坡显色，同时抑制细微测量误差。
  const low = Math.min(...weights.keys()) - 8, high = Math.max(...weights.keys()) + 8;
  const cumulative = new Float64Array(high - low + 1);
  for (const [height, weight] of weights) {
    for (let i = -7; i <= 7; i++) cumulative[height - low + i] += weight * (1 - (i / 8) ** 2) ** 2;
  }
  for (let i = 1; i < cumulative.length; i++) cumulative[i] += cumulative[i - 1];
  const mass = cumulative.at(-1);
  if (!mass) return;
  return h => {
    const x = Math.max(0, Math.min(cumulative.length - 2, h - low - .5));
    const i = Math.floor(x);
    const rank = (cumulative[i] + (x - i) * (cumulative[i + 1] - cumulative[i])) / mass;
    return clamp(.90 * rank + .1 * clamp(.48 + h / 1400));
  };
}

export function localInk(view, bands) {
  const rank = distribution(view.viewport ?? view, bands);
  if (!rank) return;
  const swatches = new Map();
  const paint = height => {
    if (!swatches.has(height)) {
      const r = rank(height);
      const fill = blend(meadow, r);
      swatches.set(height, {fill, lit: 'rgb(' + fill + ')', line: 'rgb(' + blend(earth, r) + ')'});
    }
    return swatches.get(height);
  };
  return paint;
}

// Paint at the sampling resolution once, then use the outline as the only coverage mask.
// 以采样分辨率着色一次，地面轮廓只填充一次，孔洞和悬崖保持原状。
export function wash(ink, grid, paint) {
  const {stride, rows, wash, light, base, transform} = grid;
  if (grid.pattern && grid.colors.every((color, i) => color === paint(base + i / 4).lit)) return grid.pattern;
  const canvas = new OffscreenCanvas(stride, rows);
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  const image = ctx.createImageData(stride, rows), pixels = image.data;
  const colors = [];
  for (let i = 0; i < wash.length; i++) {
    const v = wash[i], tint = colors[v] ??= paint(base + v / 4).fill;
    const k = i * 4, d = light[i];
    pixels[k] = tint[0] + d;
    pixels[k + 1] = tint[1] + d;
    pixels[k + 2] = tint[2] + d;
    pixels[k + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  const pattern = ink.createPattern(canvas, 'no-repeat');
  pattern.setTransform(transform);
  // Retain one pattern per grid until its sheet is evicted. Sparse indices are actual sampled heights.
  // 每个网格只留一份图案，随地块释放。稀疏数组的下标对应实际出现过的高度。
  grid.colors = colors.map((_, i) => paint(base + i / 4).lit);
  grid.pattern = pattern;
  return pattern;
}

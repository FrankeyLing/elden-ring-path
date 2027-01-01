// Project both views of the same doorway. A preview never grants travel in either direction.
// 同一入口可以从两侧看图，预览不会改变任何方向的通行条件。
import {distanceTo} from './sheets.js?route148_1';

// A 16 m span includes the 13.58 m study hall threshold. Only paired, local gates qualify.
// 利耶尼亚书斋门槛的两侧相距 13.58 米。16 米的范围只用于已成对登记的本地出入口。
const maxSpan = 16;
const radius = 48;
const adjoining = new Set(['loading', 'map_edge', 'encounter_gate']);
const labels = {
  loading: '入口', map_edge: '通道', stone_steps: '石阶', encounter_gate: '雾门',
  portal: '传送门', waygate: '传送门', event_lift: '升降机', paired_lift: '升降机', coffin: '石棺',
};

export function passages({tiles, passages}) {
  const scenes = new Map(tiles.map(tile => [tile.id, tile]));
  const byTile = new Map();
  if (!passages) return byTile;

  function add(link, side, kind, [from, x, y, level], [to, u, v, height]) {
    const origin = scenes.get(from), tile = scenes.get(to);
    if (!tile || !origin) return;
    // Use one symbol for the two faces of a narrow door. Preserve both measured points.
    // 窄门两侧共用一个门形标记，保留各自的实测落点。
    const distance = origin.layer === tile.layer ? Math.hypot(u - x, v - y) : Infinity;
    const narrow = distance <= 1;
    const center = [(x + u) / 2, (y + v) / 2];
    const anchor = narrow ? center : [x, y];
    const target = {scene: to, layer: tile.layer, height, anchor: [u, v], bounds: tile.bounds, narrow};
    const name = passages.names[to] ?? '室外';
    const label = labels[kind] + ' · 查看' + name;
    const pin = {id: 'passage:' + link + ':' + side, anchor, label, kind: 'passage', count: 1, primary: true, target};
    const boundary = origin.kind === 'outside' && tile.kind === 'scene' ||
      origin.kind === 'scene' && tile.kind === 'outside';
    if (boundary && adjoining.has(kind) && distance <= maxSpan && Number.isFinite(level) && Number.isFinite(height)) {
      pin.threshold = {link, from, level, center};
    }
    if (!byTile.has(from)) byTile.set(from, []);
    byTile.get(from).push(pin);
  }

  for (const [i, [kind, first, second]] of passages.links.entries()) {
    add(i, 'a', kind, first, second);
    add(i, 'b', kind, second, first);
  }
  return byTile;
}

// The window selects the facing floor only where two detailed surfaces overlap.
// 只有两种地面在平面上相交时，入口才用于选择另一侧的楼层。
export function doorwayView(tiles, markers, bounds, selected) {
  const visible = new Map(tiles.map(t => [t.id, t]));
  const windows = [];
  for (const {threshold, target} of markers) {
    if (!threshold) continue;
    const {link, from, level, center} = threshold;
    if (selected.low != null && (level < selected.low - 6 || level > selected.high + 6)) continue;
    if (distanceTo(center, bounds) > radius) continue;
    const other = visible.get(target.scene);
    if (!other || !visible.has(from)) continue;
    windows.push({link, center, radius, height: target.height, scene: other.id, outside: other.kind === 'outside'});
  }
  return windows;
}

// Retain a paired view only while crossing this exact opening, never between stacked doorways.
// 焦点跨过同一入口时暂留两侧地形，平面重叠的其他楼层不能借用这幅图。
export function crossesDoorway(previous, windows, [x, y]) {
  return previous.some(a => Math.hypot(x - a.center[0], y - a.center[1]) <= a.radius &&
    windows.some(b => b.link === a.link && b.outside !== a.outside));
}

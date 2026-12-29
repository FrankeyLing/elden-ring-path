// Project both views of the same doorway. A preview never grants travel in either direction.
// 同一入口可以从两侧看图，预览不会改变任何方向的通行条件。
const labels = {
  loading: '入口', map_edge: '通道', stone_steps: '石阶', encounter_gate: '雾门',
  portal: '传送门', waygate: '传送门', event_lift: '升降机', paired_lift: '升降机', coffin: '石棺',
};

export function passages({tiles, passages}) {
  const scenes = new Map(tiles.map(tile => [tile.id, tile]));
  const byTile = new Map();
  if (!passages) return byTile;

  function add(id, kind, [from, x, y], [to, u, v, height]) {
    const tile = scenes.get(to);
    if (!tile || !scenes.has(from)) return;
    // Use one symbol for the two faces of a narrow door. Preserve both measured points.
    // 窄门两侧共用一个门形标记，保留各自的实测落点。
    const narrow = scenes.get(from).layer === tile.layer && Math.hypot(u - x, v - y) <= 1;
    const anchor = narrow ? [(x + u) / 2, (y + v) / 2] : [x, y];
    const target = {scene: to, layer: tile.layer, height, anchor: [u, v], bounds: tile.bounds, narrow};
    const name = passages.names[to] ?? '室外';
    const label = labels[kind] + ' · 查看' + name;
    const pin = {id, anchor, label, kind: 'passage', count: 1, primary: true, target};
    if (!byTile.has(from)) byTile.set(from, []);
    byTile.get(from).push(pin);
  }

  for (const [i, [kind, first, second]] of passages.links.entries()) {
    add('passage:' + i + ':a', kind, first, second);
    add('passage:' + i + ':b', kind, second, first);
  }
  return byTile;
}

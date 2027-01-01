// Match the route's calibrated origin, not the nearest roof in the overhead image.
// 按路线坐标原点匹配场景，避免在经过地牢上方时切进地牢。
export function routeRelief(walk, active, plane) {
  const steps = walk.steps;
  const selected = steps[active]?.layer === plane ? steps[active] : undefined;
  const here = selected ?? steps.find(s => s.layer === plane && s.point);
  if (!here) return {};
  const {frame} = here;
  const parts = new Map();
  for (const s of steps) {
    if (s.layer !== plane || s.routeId !== here.routeId || s.part == null || !Number.isFinite(s.height)) continue;
    if (here.scene && s.scene && here.scene !== s.scene) continue;
    if (frame && s.frame && Math.hypot(s.frame[0] - frame[0], s.frame[1] - frame[1]) > 1) continue;
    if (!parts.has(s.part)) parts.set(s.part, {heights: [], part: s.part});
    parts.get(s.part).heights.push(s.height);
  }
  const ranges = [...parts.values()].map(({part, heights}, index) => ({
    name: '第 ' + (index + 1) + ' 段', low: Math.min(...heights), high: Math.max(...heights), part,
  }));
  return {frame, ranges, part: selected?.part, height: selected?.height, anchor: here.point,
    following: !!selected, ...(here.scene && {scene: here.scene}), ...(here.grace && {grace: here.grace})};
}

export function distanceTo([x, y], [l, t, r, b]) {
  return Math.hypot(Math.max(0, l - x, x - r), Math.max(0, t - y, y - b));
}

export function smooth(t) {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

export const fadeAt = scale => smooth(Math.log(scale / .85) / Math.log(2.2 / .85));

export function sheetsFor(tiles, plane, world) {
  // Only the Limgrave crater is a player-selected terrain change.
  // 只有宁姆格福陨石坑随玩家指定的地形状态切换。
  return tiles.filter(t => {
    if (t.layer !== plane) return false;
    if (t.id.startsWith('m60_45_36_')) return (world === 'crater') === (t.variant === 'alternate');
    return t.variant === 'base';
  });
}

export function localSheet(tiles, {frame, anchor, scene}, center) {
  if (!frame && !scene) return;
  let best, score = Infinity;
  for (const t of tiles) {
    if (t.kind === 'outside' || distanceTo(center, t.bounds) > 90) continue;
    const offset = frame ? Math.hypot(t.frame[0] - frame[0], t.frame[1] - frame[1]) : Infinity;
    if (frame ? offset > 2 : t.id !== scene) continue;
    // Leyndell and its sewers share a map origin within centimetres.
    // 王城和下水道的投影原点只相差几厘米，先用步骤所属的场景区分两者。
    if (t.id === scene) return t;
    const delta = offset === Infinity ? 0 : offset + distanceTo(anchor ?? center, t.bounds);
    if (delta < score) { best = t; score = delta; }
  }
  return best;
}

// A scene selects the foreground. It never limits which pieces of terrain we read.
// 场景只决定重叠处的前景。视野内所有地形都要读取。
export function visibleSheets(rows, [left, top, right, bottom], center, focus, scene) {
  // The two capitals describe different times at the same coordinates.
  // 王城和灰城共用坐标，同一时间只显示其中一座。
  const royal = 'm11_00_00_00', ashen = 'm11_05_00_00';
  const capital = [focus?.id, scene].find(id => id === royal || id === ashen);
  const omit = capital === ashen ? royal : ashen;
  const distance = tile => tile === focus ? -1 : distanceTo(center, tile.bounds);
  return rows.filter(({id, bounds: [l, t, r, b]}) =>
    id !== omit && l <= right && r >= left && t <= bottom && b >= top
  ).sort((a, b) => distance(a) - distance(b) || Number(a.kind === 'scene') - Number(b.kind === 'scene'));
}

export function heightOptions(context, sheet, tiles, interval = 12) {
  const options = [{id: 'all', name: '全览'}];
  const {height, ranges = [], part} = context;
  if (Number.isFinite(height) && (part != null || sheet)) {
    const following = context.following || part != null;
    const name = following ? '跟随' : context.scene && context.anchor ? '入口高度' : '赐福高度';
    if (sheet && following) {
      // Match the survey's half-open height bands, including floors below zero.
      // 制图时每层都含下界、不含上界。负高度也必须向下取整。
      const floor = Math.floor(height / interval) * interval;
      const high = floor + interval;
      const follow = {id: 'follow', name, floor, low: floor, high};
      // Within a metre of a band edge, a ramp's centre may lie across the boundary.
      // 落脚点靠近分层边界时，坡面中心可能落在邻层。仅在一米以内复核轮廓。
      if (context.anchor && Math.min(height - floor, high - height) <= 1)
        follow.slope = [...context.anchor, height - floor < high - height ? floor - interval : high];
      options.unshift(follow);
    } else {
      const range = ranges.find(r => r.part === part);
      options.unshift({id: 'follow', name, low: Math.min(height - 6, range?.low ?? height),
        high: Math.max(height + 6, range?.high ?? height)});
    }
  }
  if (sheet && ranges.length > 1) {
    for (const r of ranges) options.push({...r, id: 'leg-' + r.part});
  } else {
    const ground = sheet ? [sheet] : tiles;
    const low = ranges.length ? Math.min(...ranges.map(r => r.low)) : Math.min(...ground.map(t => t.height[0]));
    const high = ranges.length ? Math.max(...ranges.map(r => r.high)) : Math.max(...ground.map(t => t.height[1]));
    if (high - low >= 12) {
      const span = (high - low) / 3;
      for (const [i, name] of ['低处', '中段', '高处'].entries())
        options.push({id: 'band-' + i, name, low: low + span * i, high: low + span * (i + 1)});
    }
  }
  return options;
}

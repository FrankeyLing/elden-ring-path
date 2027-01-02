import {elevationData, trailView} from './geometry.js?well148_1_1';
import {heightFrame} from './height-frame.js';

function reference(place, heights) {
  const [floor, y] = heights?.[place.id] ?? [];
  if (typeof floor !== 'string' || !floor || !Number.isFinite(y)) return;
  return {floor, height: y};
}

// Keep local height and frame on the instruction. The graph's vertical axis is relative to departure.
// 指令保留场景原点与当地高度。曲线纵轴表示相对出发点的高差。
function mark(place, heights) {
  const ref = reference(place, heights);
  return {title: place.name, ...place.position, grace: place.id, height: ref?.height, scene: ref?.floor};
}

function directions(from, to, index) {
  return {index, from: from.name, to: to.name, text: from.directions, requires: from.requires};
}

export function walkingSteps(walk, origin, arrival, heights, index) {
  const {steps, lines} = walk;
  const leg = {index, from: origin.name, to: arrival.name, lines, count: steps.length};
  const scene = reference(origin, heights)?.floor;
  return steps.map((step, i) => ({
    ...step, leg, number: i + 1, grace: origin.id, scene: step.scene ?? scene,
  }));
}

// A shortened approach has no step guide. Preserve its surveyed bends and the two sides of each crossing.
// 衔接段没有独立攻略，沿用实线上的转弯点和每次跨层的两端。
function approachSteps(place, trail, trace, measured, reverse, heights, index) {
  const {lines, position} = trailView(place, trail, trace);
  const tip = {name: trail.landmark, position};
  const from = reverse ? tip : place, to = reverse ? place : tip;
  const leg = {index, from: from.name, to: to.name, trail: true};
  const steps = [], stops = [];
  const scene = reference(place, heights)?.floor;
  if (reverse) lines.reverse();
  for (const [i, line] of lines.entries()) {
    const {part, layer, routeId} = line;
    if (reverse) {
      line.points.reverse();
      line.world = [...line.world].reverse();
    }
    const run = measured.runs[part];
    if (!run || run.length !== line.points.length)
      return {tip, steps: [mark(from, heights), mark(to, heights)]};
    const last = line.points.length - 1;
    const exit = reverse ? last : trace.parts[part].points.length - 1;
    let previous;
    for (const [pointId, point] of line.points.entries()) {
      const stop = run[reverse ? last - pointId : pointId];
      const [x, height, z] = line.world[pointId];
      if (pointId > exit) continue;
      const crossing = pointId === exit && i + 1 < lines.length;
      if (crossing && previous && Math.abs(previous.distance - stop.distance) <= 2) continue;
      if (previous && pointId !== exit && Math.abs(previous.distance - stop.distance) < 24) continue;
      if (previous && previous.distance === stop.distance && previous.height === stop.height && !crossing) continue;
      const gap = crossing && trace.receipt?.gaps?.[reverse ? part - 1 : part];
      const ladder = gap?.reason === 'ladder';
      const action = ladder ? (height > lines[i + 1].world[0][1] ? '顺梯下行' : '沿梯上行') : '';
      const title = !steps.length ? from.name : action || '沿实线前往' + to.name;
      steps.push({point, layer, height, scene, grace: place.id, frame: [point[0] - x, point[1] + z],
        routeId, part, pointId, crossing, leg, number: steps.length + 1, title,
        hint: (!reverse && gap?.detail) || (action ? action + '，到达另一端后沿实线走。' : '沿实线前往「' + to.name + '」。')});
      stops.push(stop);
      previous = stop;
    }
  }
  if (steps.length < 2) return {tip, steps: [mark(from, heights), mark(to, heights)]};
  // Split highlights in display coordinates, after both lines and stops face the walking direction.
  // 线和路标都按行进方向排列后，在地图坐标中切出当前步的亮线。
  leg.lines = lines.map(({world, ...line}) => ({...line, first: 0}));
  leg.count = steps.length;
  const end = steps.at(-1);
  end.title = to.name;
  end.hint = '';
  measured.stops = reverse ? stops.reverse() : stops;
  return {tip, steps};
}

// Build each continuous stretch in its own coordinates. A grace at either end
// can place it on the common vertical scale, including a trail walked backwards.
// 每段实线先独立计算高差。两端任一赐福都能校准高度，反向走的衔接段也一样。
function stretch(first) {
  return {first, last: first, runs: [], stops: [], steps: [], meters: 0, rise: 0};
}

function append(span, data, steps, reverse = false) {
  const {runs, meters, stops} = data;
  const end = runs.at(-1).at(-1).height;
  const points = new Map();
  const ordered = rows => reverse ? rows.slice().reverse() : rows;
  for (const row of ordered(runs)) {
    const run = span.runs.length;
    span.runs.push(ordered(row).map(p => {
      const point = {run, distance: span.meters + (reverse ? meters - p.distance : p.distance),
        height: span.rise + p.height - (reverse ? end : 0)};
      if (p.foothold) point.foothold = true;
      points.set(p, point);
      return point;
    }));
  }
  for (const [i, stop] of ordered(stops).entries()) {
    if (!points.has(stop)) continue;
    span.stops.push(points.get(stop));
    span.steps.push(steps[i]);
  }
  span.meters += meters;
  span.rise += reverse ? -end : end;
}

function join(chart, span) {
  const a = chart.runs.at(-1).at(-1);
  // Use the nearest anchor on each side so a previous crossing cannot alter this drop.
  // 用缺口两侧最近的赐福校准，避免把上一次跨场景的换算误差计入这次落差。
  const exit = heightFrame(chart.exit.floor, span.entry.floor);
  const entry = heightFrame(span.entry.floor, chart.exit.floor);
  if (exit.group !== entry.group) return false;
  const delta = span.entry.base + entry.offset - (chart.exit.base + exit.offset);
  const start = chart.runs.length;
  for (const run of span.runs) for (const p of run) {
    p.run += start;
    p.height += delta;
    p.distance += chart.meters;
  }
  chart.gaps.push({a, b: span.runs[0][0], kind: span.gap});
  chart.steps.at(-1).gap = {kind: span.gap, ...span.directions};
  chart.runs.push(...span.runs);
  chart.steps.push(...span.steps);
  chart.stops.push(...span.stops);
  chart.meters += span.meters;
  chart.last = span.last;
  chart.exit = {floor: span.exit.floor, base: span.exit.base - delta};
  return true;
}

// A direct approach, a conditional preview and a detour all end at the pickup guide's grace.
// 无论前段是直达、待确认的路线还是绕行，都在当地攻略的出发赐福交接。
export function pickupPoints(access, pickup) {
  if (access.waypoints?.length) return access.waypoints;
  const {origin} = pickup.plan;
  const preview = access.legs?.length ? access.legs : access.preview;
  return [{...origin, walk: pickup.origin.id, preview}, pickup.origin];
}

// Index previews by the original edge object. A failed read must leave a gap
// at that edge even when later sections of the itinerary loaded successfully.
// 按行程里的原路段找预览。即使后面的轨迹已经载入，读取失败的位置也必须留空。
export function itineraryProfiles(points, loaded, heights, passages, pickup) {
  if (!points.length) return [];
  const charts = [];
  let span = stretch(points[0]);

  function anchor(place) {
    span.last = place;
    const ref = reference(place, heights);
    if (ref) {
      span.exit = {floor: ref.floor, base: ref.height - span.rise};
      span.entry ??= span.exit;
    }
  }

  function finish(next, gap, text) {
    if (!span.runs.length && span.entry) {
      const p = {height: 0, distance: 0, run: 0};
      span.runs.push([p]);
      span.stops.push(p);
      span.steps.push(mark(span.first, heights));
    }
    if (span.runs.length) {
      const previous = charts.at(-1);
      if (!previous?.exit || !span.entry || !join(previous, span)) charts.push({...span, gaps: []});
    }
    if (next) {
      span = stretch(next);
      span.gap = gap;
      span.directions = text;
      anchor(next);
    }
  }

  function approach(place, trail, reverse, index, gap, text) {
    const trace = loaded.get(trail);
    if (!trace) return;
    const measured = elevationData([{trace, section: {kind: 'walk'}}]);
    if (!measured) return;
    const {tip, steps} = approachSteps(place, trail, trace, measured, reverse, heights, index);
    const passage = reverse && passages?.get(index);
    if (passage && span.steps.at(-1)?.leg?.index === index && steps[0].leg) {
      // At each shared landing, show the outgoing instruction once and retain the incoming highlight.
      // 每处交接点只提示一次接下来的走法，前一步仍高亮到达这里的路线。
      const first = span.steps.length - span.steps.at(-1).leg.count;
      const incoming = span.steps.pop();
      span.stops.pop();
      const middle = passage.steps.map(step => ({...step}));
      middle[0] = {...middle[0], incoming, passage: index, requires: text.requires};
      append(span, passage.elevation, middle);
      const landing = span.steps.pop();
      span.stops.pop();
      steps[0] = {...steps[0], incoming: landing, hint: landing.hint, level: landing.level};

      // Number the entire leg once, including the approach and the walk beyond the door.
      // 从出发赐福到下一处赐福连续编号，下井和穿门时不重新计数。
      const connected = [...span.steps.slice(first), ...steps];
      const leg = {index, from: incoming.leg.from, to: steps[0].leg.to, count: connected.length,
        lines: [...incoming.leg.lines, ...passage.lines, ...steps[0].leg.lines], shortcut: middle[0].leg.shortcut};
      for (const [n, step] of connected.entries()) {
        step.leg = leg;
        step.number = n + 1;
        if (step.incoming) Object.assign(step.incoming, {leg, number: step.number});
      }
    } else if (reverse) finish(tip, gap, text);
    append(span, measured, steps, reverse);
    anchor(reverse ? place : tip);
    return true;
  }

  anchor(points[0]);
  for (const [i, from] of points.slice(0, -1).entries()) {
    const to = points[i + 1];
    if (from.walk && from.preview?.length) {
      for (const edge of from.preview) {
        const part = loaded.get(edge);
        if (part?.elevation) {
          append(span, part.elevation, walkingSteps(part, part.origin ?? from, part.arrival ?? to, heights, i));
          if (part.arrival) anchor(part.arrival);
        } else finish(part?.arrival ?? {id: edge.to, name: to.name}, 'missing');
      }
      anchor(to);
    } else if (from.directions) {
      const {before, after} = from.trails ?? {};
      const start = approach(from, before, false, i);
      const gap = before && !start ? 'missing' : 'directions';
      const text = directions(from, to, i);
      if (!approach(to, after, true, i, gap, text)) finish(to, after ? 'missing' : gap, text);
    } else finish(to, 'missing');
  }
  if (pickup?.elevation && points.at(-1).id === pickup.origin.id) {
    const {origin, arrival, elevation} = pickup;
    const steps = walkingSteps(pickup, origin, arrival, heights, points.length - 1);
    steps[0].leg.pickup = true;
    append(span, elevation, steps);
    span.last = arrival;
  }
  finish();
  return charts.filter(c => c.stops.length > 1).map(({first, last, steps, runs, stops, meters, gaps}) => {
    let low = Infinity, high = -Infinity;
    for (const row of runs) for (const {height} of row) {
      low = Math.min(low, height);
      high = Math.max(high, height);
    }
    return {first: first.name, last: last.name, steps, elevation: {runs, stops, meters, gaps, low, high}};
  });
}

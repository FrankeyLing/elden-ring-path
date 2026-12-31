import {elevationData, trailView} from './geometry.js';
import {heightFrame} from './height-frame.js';

function reference(place, heights) {
  const [floor, y] = heights?.[place.id] ?? [];
  if (typeof floor !== 'string' || !floor || !Number.isFinite(y)) return;
  return {floor, height: y};
}

function mark(place) {
  return {title: place.name, ...place.position};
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
  chart.runs.push(...span.runs);
  chart.steps.push(...span.steps);
  chart.stops.push(...span.stops);
  chart.meters += span.meters;
  chart.last = span.last;
  chart.exit = {floor: span.exit.floor, base: span.exit.base - delta};
  return true;
}

// Index previews by the original edge object. A failed read must leave a gap
// at that edge even when later sections of the itinerary loaded successfully.
// 按行程里的原路段找预览。即使后面的轨迹已经载入，读取失败的位置也必须留空。
export function itineraryProfiles(points, loaded, heights) {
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

  function finish(next, gap) {
    if (!span.runs.length && span.entry) {
      const p = {height: 0, distance: 0, run: 0};
      span.runs.push([p]);
      span.stops.push(p);
      span.steps.push(mark(span.first));
    }
    if (span.runs.length) {
      const previous = charts.at(-1);
      if (!previous?.exit || !span.entry || !join(previous, span)) charts.push({...span, gaps: []});
    }
    if (next) {
      span = stretch(next);
      span.gap = gap;
      anchor(next);
    }
  }

  function approach(place, trail, reverse, gap) {
    const trace = loaded.get(trail);
    if (!trace) return;
    const measured = elevationData([{trace, section: {kind: 'walk'}}]);
    if (!measured) return;
    const tip = {name: trail.landmark, position: trailView(place, trail, trace).position};
    if (reverse) finish(tip, gap);
    append(span, measured, (reverse ? [tip, place] : [place, tip]).map(mark), reverse);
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
          append(span, part.elevation, part.steps);
          if (part.arrival) anchor(part.arrival);
        } else finish(part?.arrival ?? {id: edge.to, name: to.name}, 'missing');
      }
      anchor(to);
    } else if (from.directions) {
      const {before, after} = from.trails ?? {};
      const start = approach(from, before, false);
      const gap = before && !start ? 'missing' : 'directions';
      if (!approach(to, after, true, gap)) finish(to, after ? 'missing' : gap);
    } else finish(to, 'missing');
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

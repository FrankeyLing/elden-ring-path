import {anchor} from './landmarks.js';
import {returnPlan} from '../map/marks.js';
import {atlasOffset} from '../../core/dist/catalog/atlas.js';
import {gateFor} from '../../core/dist/journey/index.js';

// A route frame is relative to the uncropped map. Catalog pins already use the displayed image.
// 路段原点相对于裁切前的底图。目录标记已经使用显示图坐标，不能再平移。
export function displayPart({points, frame}, assets) {
  if (!frame) return {points};
  const {layer, point: [x, y]} = frame;
  // The frame origin may lie outside the patch occupied by this walking segment.
  // 路段所在的拼接区块可能不含坐标原点，所以用实际落脚点定位。
  const [u, , v] = points[0];
  const [dx, dy] = atlasOffset(layer, assets[layer], x + u, y - v);
  return {points, frame: {layer, point: [x + dx, y + dy]}};
}

export function mapProjection(source, start) {
  return ([x, , z]) => [source.point[0] + x - start[0], source.point[1] - z + start[2]];
}

export function projectionAnchor(route, {origin, site}) {
  const source = origin.position;
  if (!source || source.layer !== site.position.layer || route.receipt?.crossMap) return null;
  return route.receipt?.bridgeStop?.grace === origin.id ? route.receipt.start : route.parts[0].points[0];
}

// Extend the drawing only. Step anchors and the routing graph keep their original indices.
// 只在绘图时补上落脚点，步骤和路网仍使用原有点号。
function drawingPoints({parts, receipt}, index) {
  const {points, frame} = parts[index];
  const gap = receipt?.gaps?.[index];
  if (gap?.footholds === undefined) return points;
  const next = parts[index + 1];
  const landings = gap.footholds;
  if (gap.reason !== 'stone_steps' || !next || !Array.isArray(landings) || !landings.length ||
      frame?.layer !== next.frame?.layer || frame?.point.some((v, i) => v !== next.frame.point[i]) ||
      !landings.every(p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)) ||
      !landings.at(-1).every((v, i) => v === next.points[0][i])) throw new Error('Invalid footholds');
  return points.concat(landings);
}

function groundView(route, selection) {
  const {parts} = route;
  const {origin} = selection;
  const source = origin.position;
  const start = projectionAnchor(route, selection);
  const project = start && mapProjection(source, start);
  // Cross-map parts carry independent anchors. A reward may be in a different frame from the last step.
  // 跨图路线逐段使用自己的底图原点，奖励坐标系可能与末段站位不同。
  const views = parts.map(({frame}) => frame
    ? {layer: frame.layer, project: mapProjection(frame, [0, 0, 0])}
    : project && {layer: source.layer, project});
  const lines = [];
  for (const part of parts.keys()) {
    const points = drawingPoints(route, part);
    const view = views[part];
    if (view && points.length > 1) lines.push({routeId: route.id, part, layer: view.layer,
      world: points, points: points.map(view.project)});
  }
  return {source, project, views, lines};
}

export function walkView(route, selection) {
  const {origin} = selection;
  if (!route) return {steps: [], lines: []};
  const {parts, receipt, guide} = route;
  if (!guide || !Array.isArray(guide.steps)) throw new Error('Missing steps');
  const {source, project, views, lines} = groundView(route, selection);
  const card = selection.featured;
  const labels = card?.guide.landmarkLabels ?? guide.labels;
  if (project && card?.return) {
    for (const leg of card.return) {
      if (leg.length > 1) lines.push({kind: 'return', layer: source.layer, world: leg, points: leg.map(project)});
    }
  }
  const steps = guide.steps.map(([part, point, level, title, hint, next, lost, marker], i) => {
    const here = parts[part]?.points[point];
    if (i === 0 && route.notice) hint += ' ' + route.notice;
    if (route.returning) {
      if (i === 0) {
        title = title.replace(/^返程/, '');
        lost = lost?.replace('返程箭头', '路线箭头');
      }
      if (i === guide.steps.length - 1) {
        title = '抵达「' + selection.site.name + '」';
        next = '抵达后可以休息。';
      }
    }
    if (!here || !title) throw new Error('Invalid step');
    const gate = marker === '衔接' && gateFor(receipt?.gaps?.[part]);
    const crossing = marker === '衔接';
    const rise = crossing && route.links ? route.links[part]?.rise : undefined;
    if (crossing && receipt?.crossMap && !Number.isFinite(rise)) throw new Error('Missing crossing height');
    // Both controls belong to the tower. Existing ascent records omit the direction.
    // 两根拉杆都在塔内。旧版上行记录省略了方向。
    const lift = crossing && receipt?.gaps?.[part]?.mechanism;
    const down = lift?.ascend === false;
    const recall = lift?.recall && views[down ? part : part + 1]?.project(lift.recall);
    const recallLabel = recall && (down ? '上层召回拉杆' : '下层召回拉杆');
    const entered = point === 0 && receipt?.gaps?.[part - 1]?.mechanism?.recall;
    const arrival = entered && guide.steps[i - 1]?.[3];
    const label = recall ? (down ? '上层登梯处' : '井口登梯处') : arrival || labels[i];
    return {gate, anchor: anchor(route.id, part, point, here), height: here[1], rise,
      routeId: route.id, pointId: point, part, title, hint, next, lost, level: guide.levels[level], label, recall, recallLabel,
      point: views[part]?.project(here) ?? null, layer: views[part]?.layer, crossing};
  });
  const routeView = returnPlan(lines);
  const markers = routeView.forks.map((point, i) => ({
    point, layer: source.layer, label: '回程岔口 ' + (i + 1), kind: 'fork', id: 'fork:' + i,
  }));
  if (routeView.turn) markers.unshift({point: routeView.turn, layer: source.layer, label: '折返点', kind: 'return', id: 'turn'});
  return {steps, lines: routeView.lines, markers};
}

// Only confirmed progress moves the arrow. Browsing ahead must not change its direction.
// 箭头跟随已经确认的进度，翻看后面的步骤不会改变行进方向。
export function guidedLines(walk, run) {
  const before = walk.steps[run.last], after = walk.steps[run.next];
  if (!run.frequency || !before || !after || run.last >= run.next) return walk.lines;
  return walk.lines.flatMap(line => {
    const {routeId, part, first, points} = line;
    if (line.kind === 'return' || routeId !== after.routeId || part !== after.part) return line;
    const start = before.routeId === routeId && before.part === part ? Math.max(before.pointId - first, 0) : 0;
    const end = Math.min(after.pointId - first, points.length - 1);
    if (end <= start) return line;
    const result = [];
    if (start) result.push({...line, points: points.slice(0, start + 1)});
    result.push({...line, kind: 'active', first: first + start, points: points.slice(start, end + 1)});
    if (end < points.length - 1) result.push({...line, first: first + end, points: points.slice(end)});
    return result;
  });
}

// A lift at the end of a trip can leave the arrival layer with no route to show.
// 行程以升降梯结束时，终点层上可能没有路标或轨迹。
export function itineraryLayer(points, preferred) {
  if (!points?.length || points[0].position?.layer === preferred) return preferred;
  const layers = new Set(itineraryOverlay(points).pins.map(pin => pin.layer));
  for (const point of points) {
    if (point.preview?.length && point.position) layers.add(point.position.layer);
  }
  return layers.has(preferred) ? preferred : layers.values().next().value ?? preferred;
}

// Keep the gap between two measured approaches visible, even if one download fails.
// 文字段两端可以分别接入实线。任一端下载失败时，另一端仍按实测位置显示。
export function itineraryOverlay(points, loaded = new Map()) {
  const lines = [], pins = [];
  function endpoint(place, trail, reverse) {
    const route = loaded.get(trail);
    if (!route) return place;
    const {lines: ground} = groundView(route, {origin: place, site: place});
    const last = ground.at(-1);
    if (!last || last.part !== trail.part || last.layer !== place.position.layer)
      throw new Error('Missing trail endpoint');
    const position = {layer: last.layer, point: last.points.at(-1)};
    if (reverse) {
      ground.reverse();
      for (const line of ground) {
        line.points.reverse();
        line.world = [...line.world].reverse();
      }
    }
    lines.push(...ground);
    return {name: trail.landmark, position};
  }
  let position, number = 0;
  for (const [index, point] of points.entries()) {
    position = point.position ?? position;
    if (!point.directions) continue;
    const next = points[index + 1];
    number++;
    if (!position || !next) continue;
    const start = endpoint(point, point.trails?.before, false);
    const end = endpoint(next, point.trails?.after, true);
    const label = number + ' · ' + start.name + ' → ' + end.name;
    pins.push({id: 'directions:' + index, kind: 'directions', count: number,
      label: start.position ? label : label + '（从上一处标记接续）', ...(start.position ?? position)});
    if (start.position && end.position?.layer === start.position.layer)
      lines.push({kind: 'directions', layer: start.position.layer, points: [start.position.point, end.position.point]});
  }
  return {lines, pins};
}

export function pathView(plan, detail) {
  const lines = [], steps = [], markers = [];
  for (const {trace, origin, arrival, section} of plan.parts) {
    if (section.kind === 'travel') {
      steps.push({title: '在地图上快速旅行', hint: section.action, label: arrival.name, crossing: true,
        routeId: section.ref.routeId, part: 0, pointId: 0, level: arrival.area, layer: arrival.position?.layer, point: arrival.position?.point});
      continue;
    }
    const part = walkView(trace, {origin, site: arrival ?? detail.site,
      featured: trace && trace.id === detail.featured?.routeId ? detail.featured : undefined});
    lines.push(...part.lines);
    if (part.markers) markers.push(...part.markers);
    steps.push(...part.steps);
  }
  return {steps, lines, markers, plan, origin: plan.parts[0]?.origin};
}

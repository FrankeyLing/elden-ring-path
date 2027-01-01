import {anchor} from './landmarks.js';
import {well} from './well.js?well148_1_1';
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
  const start = route.projectionAnchor ?? projectionAnchor(route, selection);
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
        if (selection.fromPickup) {
          hint = hint.replace(/^从终点出发/, '从取物点出发');
          lost = lost?.replace(/^请退回目标位置/, '请退回取物点');
        }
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
    const frame = views[part]?.project([0, 0, 0]);
    return {gate, frame, anchor: anchor(route.id, part, point, here), height: here[1], rise,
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

// A running guide owns the arrow. A preview may highlight a step without recording any progress.
// 开始引导后箭头跟随已确认的进度，预览高亮只用于读图。
export function guidedLines(walk, run, preview) {
  const last = run ? run.last : preview, next = run ? run.next : preview + 1;
  const before = walk.steps[last], after = walk.steps[next]?.incoming ?? walk.steps[next];
  if ((run && !run.frequency) || !before || !after || last >= next) return walk.lines;
  return walk.lines.flatMap(line => {
    const {routeId, part, first, points} = line;
    if (line.kind === 'return' || line.span !== after.span || routeId !== after.routeId || part !== after.part) return line;
    const start = before.span === line.span && before.routeId === routeId && before.part === part ? Math.max(before.pointId - first, 0) : 0;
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

// An entrance preview ends on the same surveyed point as an itinerary approach.
// 入口预览与行程中的衔接路段使用同一处实测落脚点。
export function trailView(place, trail, route) {
  const {lines} = groundView(route, {origin: place, site: place});
  const last = lines.at(-1);
  if (!last || last.part !== trail.part || last.layer !== place.position.layer)
    throw new Error('Missing trail endpoint');
  return {lines, position: {layer: last.layer, point: last.points.at(-1)}};
}

// A surveyed passage fills only the interval between two verified trail tips.
// 两端的衔接轨迹都核对成功后，才用实测通道填入中间一段。
function surveyedPassage(survey, from, to, loaded, start, end) {
  const {before, after} = from.trails ?? {};
  if (from.id !== survey.from || to.id !== survey.to || before?.anchor !== survey.entry ||
      after?.anchor !== survey.exit || start.position?.layer !== 'M00' || end.position?.layer !== 'M00') return;
  const tips = [before, after].map(t => loaded.get(t)?.parts[t.part]?.points[t.point]);
  const first = survey.parts[0][0], last = survey.parts.at(-1).at(-1);
  const same = (p, q) => p?.length === 3 && p.every((v, i) => v === q[i]);
  if (!same(tips[0], first) || !same(tips[1], last)) return;

  // Grace pins are rounded independently. Reject a mismatched map frame instead of stretching the path.
  // 两端赐福分别取整。投影偏差超过取整范围时，保留原有路标，避免拉伸轨迹。
  const frames = [start, end].map(({position}, i) => ({
    layer: position.layer, point: mapProjection(position, tips[i])([0, 0, 0]),
  }));
  if (frames[0].point.some((v, i) => Math.abs(v - frames[1].point[i]) > 0.11)) return;
  const parts = survey.parts.map((points, i) => ({points, frame: i === survey.parts.length - 1 ? frames[1] : frames[0]}));
  const steps = survey.stops.map(([part, point, level, title, hint, next]) => {
    const ladder = part + 1 < parts.length && point === parts[part].points.length - 1;
    return [part, point, level, title, hint, next, undefined, ladder ? '衔接' : undefined];
  });
  const guide = {steps, levels: survey.levels, labels: steps.map(step => step[3])};
  const trace = {id: survey.id, parts, guide, projectionAnchor: first};
  const view = walkView(trace, {origin: start, site: end});
  const elevation = elevationData([{trace, section: {kind: 'walk'}}]);
  const leg = {from: start.name, to: end.name, lines: view.lines, count: steps.length, shortcut: survey.shortcut};
  const stops = view.steps.map((step, i) => ({
    ...step, scene: survey.scenes[steps[i][2]], leg, number: i + 1,
  }));
  return {steps: stops, lines: view.lines, elevation};
}

// Keep the gap between two measured approaches visible, even if one download fails.
// 文字段两端可以分别接入实线。任一端下载失败时，另一端仍按实测位置显示。
export function itineraryOverlay(points, loaded = new Map()) {
  const lines = [], pins = [];
  const passages = new Map();
  function endpoint(place, trail, reverse) {
    const route = loaded.get(trail);
    if (!route) return place;
    const {lines: ground, position} = trailView(place, trail, route);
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
    const pin = {id: 'directions:' + index, kind: 'directions', count: number,
      label: start.position ? label : label + '（从上一处标记接续）', ...(start.position ?? position)};
    pins.push(pin);
    const passage = surveyedPassage(well, point, next, loaded, start, end);
    if (passage) {
      passages.set(index, passage);
      lines.push(...passage.lines);
      continue;
    }
    if (start.position && end.position?.layer === start.position.layer) {
      const line = {kind: 'directions', layer: start.position.layer, points: [start.position.point, end.position.point]};
      lines.push(line);
      // A failed download leaves a coarse bearing. Never zoom in on a substituted endpoint.
      // 下载失败时只保留概略方向，避免把临时代用的端点当成精确位置放大。
      const {before, after} = point.trails ?? {};
      if ((!before || loaded.has(before)) && (!after || loaded.has(after)))
        pin.gap = {line, end: end.name, index};
    }
  }
  return passages.size ? {lines, pins, passages} : {lines, pins};
}

// The profile shares the map's surveyed footholds. A link carries the change in height
// between frames, while its travel cost is independent of that height.
// 高差图与地图共用实测落脚点。跨图时按连接记录换算高度，行程里程单独计算。
export function elevationData(parts, pickup) {
  let pickupMeters;
  const runs = [], stops = [];
  let meters = 0, height = 0, low = Infinity, high = -Infinity;
  for (const {section, trace} of parts) {
    if (section.kind === 'travel') {
      stops.push(null);
      height = 0;
      continue;
    }
    if (!trace) continue;
    const start = runs.length;
    const origin = trace.parts[0].points[0][1];
    // Only a complete walking pickup can recover its fractional length. Reproduce
    // the published total first so a shortened preview never replaces a surveyed distance.
    // 完整取物步道按各段取整后必须能复现公布里程，以免用简化的预览线缩短行程。
    let measured = pickup?.level === 'walk' && section.kind === 'walk' && section.ref?.sectionId === 'pickup' &&
      section.ref.routeId === trace.id && pickup.routeId === trace.id && pickup.meters === section.walkingMeters &&
      trace.guide?.length === pickup.meters && trace.receipt?.gaps?.length === trace.parts.length - 1;
    let published = 0;
    let distance = 0, offset = Number.isFinite(origin) ? height - origin : NaN;
    const rows = trace.parts.map((part, i) => {
      const link = trace.links?.[i - 1];
      if (link) {
        const before = trace.parts[i - 1].points.at(-1)[1], after = part.points[0][1];
        offset += [before, after, link.rise].every(Number.isFinite) ? before + link.rise - after : NaN;
        distance += link.meters ?? 0;
        published += link.meters ?? 0;
      } else if (i && trace.receipt?.crossMap) {
        offset = NaN;
      }
      const initial = distance;
      let run;
      const row = drawingPoints(trace, i).map(([x, y, z], j, points) => {
        // A link already includes the crossing. Extra footholds only draw its shape.
        // 衔接动作已经计入了这段里程，绘图补上的落脚点只用于显示起伏。
        if (j && j < part.points.length) {
          const [u, v, w] = points[j - 1];
          distance += Math.hypot(x - u, Number.isFinite(y) && Number.isFinite(v) ? y - v : 0, z - w);
        }
        if (!Number.isFinite(y) || !Number.isFinite(offset)) {
          measured = false;
          run = null;
          return null;
        }
        if (!run) {
          run = [];
          runs.push(run);
        }
        height = y + offset;
        low = Math.min(low, height);
        high = Math.max(high, height);
        const point = {distance, height, run: runs.length - 1};
        if (j >= part.points.length) point.foothold = true;
        run.push(point);
        return point;
      });
      published += Math.round(distance - initial);
      return row;
    });
    // Grace routes retain their published scale, including any simplified ground segments.
    // 赐福路线可能简化过地面轨迹，所以横轴沿用公布里程。
    const exact = measured && published === pickup.meters;
    if (exact) pickupMeters = distance;
    const length = exact ? distance : trace.guide?.length ?? distance;
    for (const run of runs.slice(start)) for (const p of run)
      p.distance = meters + (distance ? length * p.distance / distance : 0);
    meters += length;
    // A clipped approach has two surveyed endpoints and no independent step guide.
    // 截取的衔接段没有独立攻略，高差图只标出两端的落脚点。
    if (trace.guide) {
      for (const [part, point] of trace.guide.steps) stops.push(rows[part][point]);
    } else stops.push(rows[0][0], rows.at(-1).at(-1));
  }
  if (!(meters > 0) || stops.filter(Boolean).length < 2) return;
  return {runs, stops, meters, low, high, ...(pickupMeters != null && {pickupMeters})};
}

// A fork is one instruction with two references. Follow the incoming line up to
// the fork, then follow the new line away from it, even when the same trail recurs.
// 岔口只报一次。抵达时沿来路高亮，出发时沿新路高亮，同一条路出现多次也按本次经过的位置区分。
function joinSteps(part, steps, span, stops) {
  for (const line of part.lines) line.span = span;
  const previous = steps.at(-1), first = part.steps[0];
  if (previous?.junction && first?.point && previous.layer === first.layer &&
      previous.height === first.height && previous.point?.every((v, i) => v === first.point[i])) {
    first.incoming = steps.pop();
    stops?.splice(steps.length, 1);
  }
  const offset = steps.length;
  const renumber = text => text?.replace(/第 (\d+) 个标记/g, (_, n) => '第 ' + (offset + Number(n)) + ' 个标记');
  for (const step of part.steps) {
    step.span = span;
    if (offset) {
      step.hint = renumber(step.hint);
      step.next = renumber(step.next);
      step.lost = renumber(step.lost);
    }
  }
}

export function pathView(plan, detail) {
  const lines = [], steps = [], markers = [];
  const elevation = elevationData(plan.parts, detail.site?.access);
  if (elevation?.pickupMeters != null) {
    // Keep the original plan for sharing. Only the rendered copy follows the measured axis.
    // 分享保留原行程，显示副本和高差图共用实测里程。
    plan = {...plan, meters: Math.round(elevation.meters), pickupMeters: elevation.pickupMeters};
  }
  for (const [span, {trace, origin, arrival, section}] of plan.parts.entries()) {
    if (section.kind === 'travel') {
      steps.push({title: '在地图上快速旅行', hint: section.action, label: arrival.name, crossing: true,
        routeId: section.ref.routeId, part: 0, pointId: 0, level: arrival.area, layer: arrival.position?.layer, point: arrival.position?.point});
      continue;
    }
    const part = walkView(trace, {origin, site: arrival ?? detail.site,
      fromPickup: detail.fromSite && !steps.length,
      featured: trace && trace.id === detail.featured?.routeId ? detail.featured : undefined});
    if (detail.fromSite) {
      joinSteps(part, steps, span, elevation?.stops);
      if (section.junction) part.steps.at(-1).junction = true;
    }
    lines.push(...part.lines);
    if (part.markers) markers.push(...part.markers);
    steps.push(...part.steps);
  }
  return {steps, lines, markers, plan, origin: plan.parts[0]?.origin, elevation};
}

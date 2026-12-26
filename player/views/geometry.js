import {anchor} from './landmarks.js';
import {gateFor} from '../../core/dist/journey/index.js';

export function mapProjection(source, start) {
  return ([x, , z]) => [source.point[0] + x - start[0], source.point[1] - z + start[2]];
}

export function projectionAnchor(route, {origin, site}) {
  const source = origin.position;
  if (!source || source.layer !== site.position.layer || route.receipt?.crossMap) return null;
  return route.receipt?.bridgeStop?.grace === origin.id ? route.receipt.start : route.parts[0].points[0];
}

// Each span has its own point list. The gap between spans has no drawable geometry.
// 每段都有独立的点列，段与段之间的缺口不画线。
export function walkView(route, selection) {
  const {origin} = selection;
  if (!route) return {steps: [], lines: []};
  const {parts, receipt, guide} = route;
  if (!guide || !Array.isArray(guide.steps)) throw new Error('Missing steps');
  const source = origin.position;
  const start = projectionAnchor(route, selection);
  const coherent = !!start;
  const project = mapProjection(source, start);
  const lines = coherent ? parts.filter(p => p.points.length > 1).map(part => ({points: part.points.map(project)})) : [];
  const card = selection.featured;
  const labels = card?.guide.landmarkLabels ?? guide.labels;
  if (coherent && card?.return) {
    for (const leg of card.return) {
      if (leg.length > 1) lines.push({kind: 'return', points: leg.map(project)});
    }
  }
  const steps = guide.steps.map(([part, point, level, title, hint, next, lost, marker], i) => {
    const here = parts[part]?.points[point];
    if (!here || !title) throw new Error('Invalid step');
    const gate = marker === '衔接' && gateFor(receipt?.gaps?.[part]);
    const crossing = marker === '衔接';
    const rise = crossing && route.links ? route.links[part]?.rise : undefined;
    if (crossing && receipt?.crossMap && !Number.isFinite(rise)) throw new Error('Missing crossing height');
    return {gate, anchor: anchor(route.id, part, point, here), height: here[1], rise,
      routeId: route.id, pointId: point, part, title, hint, next, lost, level: guide.levels[level], label: labels[i],
      point: coherent ? project(here) : null, crossing};
  });
  return {steps, lines};
}

export function pathView(plan, detail) {
  const lines = [], steps = [];
  for (const {trace, origin, arrival, section} of plan.parts) {
    if (section.kind === 'travel') {
      steps.push({title: '在地图上快速旅行', hint: section.action, label: arrival.name, crossing: true,
        routeId: section.ref.routeId, part: 0, pointId: 0, level: arrival.area, point: arrival.position?.point});
      continue;
    }
    const part = walkView(trace, {origin, site: arrival ?? detail.site,
      featured: trace && trace.id === detail.featured?.routeId ? detail.featured : undefined});
    lines.push(...part.lines);
    steps.push(...part.steps);
  }
  return {steps, lines, plan, origin: plan.parts[0]?.origin};
}

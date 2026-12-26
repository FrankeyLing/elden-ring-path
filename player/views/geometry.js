// Each span has its own point list. The gap between spans has no drawable geometry.
// 每段都有独立的点列，段与段之间的缺口不画线。
export function walkView(route, selection) {
  const {site, origin} = selection;
  if (!route) return {steps: [], lines: []};
  const {parts, receipt, guide} = route;
  if (!guide || !Array.isArray(guide.steps)) throw new Error('Missing steps');
  const source = origin.position;
  const start = receipt?.bridgeStop?.grace === origin.id ? receipt.start : parts[0].points[0];
  const coherent = source && source.layer === site.position.layer && !receipt?.crossMap;
  const project = ([x, , z]) => [source.point[0] + x - start[0], source.point[1] - z + start[2]];
  const lines = coherent ? parts.filter(p => p.points.length > 1).map(part => ({points: part.points.map(project)})) : [];
  const steps = guide.steps.map(([part, point, level, title, hint, next, lost, marker], i) => {
    const here = parts[part]?.points[point];
    if (!here || !title) throw new Error('Invalid step');
    return {part, title, hint, next, lost, level: guide.levels[level], label: guide.labels[i],
      point: coherent ? project(here) : null, crossing: marker === '衔接'};
  });
  const keys = receipt?.gaps?.some(gap => gap.mechanism?.stoneswordKeys > 0);
  return {steps, lines, keys};
}

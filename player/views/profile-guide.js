import {routeRelief} from '../map/sheets.js?route148_1';
import {guidedLines} from './geometry.js?well148_1_1';
import {elevationControl} from './elevation.js?route148_1';
import {node} from './elements.js?route148_1';
import {readingLines} from './comparison.js?guide148_1_3';
import {instruction} from './panel.js?guide148_1_3';

const pinId = i => 'profile:' + i;

// Scope each preview to this occurrence of the walk. A later visit can reuse the same route in reverse.
// 只显示当前这次经过的步道。同一条路线在后面的行程中可能反向出现。
export function profileView(chart, i) {
  const {steps} = chart;
  const here = steps[i], next = steps[i + 1]?.incoming ?? steps[i + 1];
  const {gap, leg, layer, point} = here;
  if (!point || !layer) return;
  const pins = [], id = pinId(i);
  const across = gap?.kind === 'directions';
  const add = (step, index, label) => pins.push({
    id: pinId(index), point: step.point, label,
    kind: across ? (index === i ? 'start' : 'end') : step.crossing ? 'level' : 'landmark',
    stepNumber: across ? undefined : step.number ?? index + 1,
  });
  const onward = next?.point && next.layer === layer &&
    (across || (!gap && leg && next.leg === leg));
  const range = [point];
  add(here, i, here.title);
  if (onward) {
    range.push(next.point);
    add(next, i + 1, next.label || next.title);
  }
  const relief = routeRelief(chart, i, layer);
  if (gap) {
    const lines = across && onward ? [{layer, points: range, kind: 'directions'}] : [];
    return {id, pins, range, lines, relief};
  }

  // The next floor can overlap this one. Show its landing pin without drawing its corridors.
  // 下一层可能就在脚下。换层时只标出落脚点，等玩家选到该层再画走廊。
  const lines = leg?.lines?.filter(line => line.layer === layer && line.part === here.part &&
    line.routeId === here.routeId && line.kind !== 'return') ?? [];
  let visible = lines;
  if (onward && here.part === next.part) {
    visible = guidedLines({lines, steps}, null, i);
    for (const line of visible) if (line.kind === 'active') range.push(...line.points);
  }
  return {id, pins, range, lines: visible, relief};
}

function describe(steps, i) {
  const step = steps[i], {leg, gap} = step;
  const next = steps[i + 1];
  const text = gap?.kind === 'directions';
  const path = gap?.from ? gap : leg;
  const row = node('div', '', 'profile-instruction');
  if (path) row.append(node('div', path.from + ' → ' + path.to, 'profile-leg'));
  const progress = text ? '按文字走' : gap ? '缺少轨迹' : leg ?
    (leg.pickup ? '取物' : leg.trail ? '实线接续' : '步行') + ' · 第 ' + step.number + ' / ' + leg.count + ' 步' : '途经地点';
  const level = step.level && step.level !== '沿途地形' ? step.level.replace('·沿途地形', '') :
    step.part != null && !leg?.trail ? '第 ' + (step.part + 1) + ' 段' : '';
  row.append(node('div', [progress, !gap && level].filter(Boolean).join('　'), 'profile-number'));
  if (gap) {
    row.append(node('h2', text ? step.title + ' → ' + next.title : step.title));
    for (const condition of gap.requires ?? []) row.append(node('p', condition, 'callout warn'));
    if (!text) row.append(node('p', '此处的轨迹不完整，请核对行程中的路标。'));
    if (gap.text) row.append(node('p', readingLines(gap.text), 'profile-text'));
  } else {
    for (const condition of step.requires ?? []) row.append(node('p', condition, 'callout warn'));
    row.append(instruction(step));
    if (next && next.leg !== leg) row.append(node('p', '下一步 · ' + next.title, 'profile-next'));
  }
  return row;
}

function action(label, click) {
  const control = node('button', label);
  control.type = 'button';
  control.onclick = click;
  return control;
}

export function profileGuide(chart, {map, waypoint, world, open, report}) {
  const {steps} = chart;
  const pickup = steps.at(-1).leg?.pickup;
  let current;
  const group = node('section', '', 'profile-guide');
  const cursor = elevationControl(chart, null, chart.first, chart.last, select);
  const start = action('逐步查看路线', () => cursor.select(0));
  const back = action('回到全程', () => inspect());
  const prev = action('上一步', () => cursor.select(current - 1));
  const next = action('下一步', () => cursor.select(current + 1));
  const nav = node('div', '', 'profile-nav');
  nav.append(back, prev, next);
  const detail = node('div');
  detail.setAttribute('aria-live', 'polite');
  const shortcuts = steps.flatMap((step, index) => {
    if (step.leg?.pickup && step.number === 1)
      return [action('从「' + step.leg.from + '」开始取物', () => cursor.select(index))];
    if (step.passage == null) return [];
    const control = action(step.leg.shortcut, () => cursor.select(index));
    control.dataset.passage = String(step.passage);
    return [control];
  });
  group.append(cursor.box, start, ...shortcuts, nav, detail);
  const control = {box: group, select: cursor.select, reset};
  reset();

  function reset() {
    cursor.reset();
    detail.replaceChildren();
    start.hidden = false;
    for (const shortcut of shortcuts) shortcut.hidden = false;
    nav.hidden = true;
    current = undefined;
    delete group.dataset.step;
  }

  function select(i) {
    if (steps[i]) return inspect(i);
  }

  async function inspect(i) {
    const step = steps[i];
    try {
      await waypoint.inspect(control, step?.layer ?? map.camera().plane, step && (() => {
        const view = profileView(chart, i);
        current = i;
        group.dataset.step = String(i);
        start.hidden = true;
        for (const shortcut of shortcuts) shortcut.hidden = true;
        nav.hidden = false;
        prev.disabled = i === 0;
        next.disabled = i === steps.length - 1;
        detail.replaceChildren(describe(steps, i));
        if (pickup) detail.prepend(node('div', '全程第 ' + (i + 1) + ' / ' + steps.length + ' 步', 'secondary'));
        open(group);
        if (view) {
          map.setRelief({world: world(), ...view.relief});
          map.setLines(view.lines);
          map.setPins(view.pins);
          map.highlight(view.id);
          map.fit(view.range, {padding: 68, maxZoom: 12});
        } else {
          map.setLines([]);
          map.setPins([]);
          detail.prepend(node('p', '这个位置没有地图坐标。', 'callout'));
        }
      }));
    } catch (error) {
      if (error.name === 'AbortError') return;
      cursor.reset(current);
      report(error);
    }
  }
  return group;
}

import {node} from './elements.js';

function shape(tag, attributes) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}

function readout(point) {
  if (!point) return '此步无高程记录';
  const delta = Math.round(point.height);
  const label = delta > 0 ? '升高' : delta < 0 ? '下降' : '高差';
  return Math.round(point.distance) + ' 米 · ' + label + ' ' + Math.abs(delta) + ' 米';
}

// A small gap separates both ends of a lift even when it costs zero walking meters.
// 升降机不计步行里程时，也要在登梯处和落脚处之间留出空隙。
export function elevationChart(data) {
  const {runs, meters, low, high, stops} = data;
  const gaps = runs.length - 1;
  const space = Math.min(6, 54 / Math.max(1, gaps));
  const x = p => 6 + p.run * space + (288 - gaps * space) * p.distance / meters;
  const y = p => 34 - 46 * (p.height - (high + low) / 2) / Math.max(1, high - low);
  const marks = stops.flatMap((p, i) => p ? [{i, x: x(p), y: y(p)}] : []);
  const paths = runs.map(run => ({
    line: 'M' + run.map(p => x(p).toFixed(2) + ',' + y(p).toFixed(2)).join('L'),
    ends: (run.length === 1 ? run : [run[0], run.at(-1)]).map(p => ({cx: x(p), cy: y(p)})),
  }));
  return {marks, paths};
}

export function elevation(walk, active, start, end, choose) {
  const {elevation: data, steps} = walk;
  const {marks, paths} = elevationChart(data);
  const box = node('section', '', 'elevation');
  const header = node('div'), value = node('span');
  header.append(node('strong', '沿途高差'), value);
  const chart = shape('svg', {viewBox: '0 0 300 68', preserveAspectRatio: 'none',
    tabindex: 0, role: 'slider', 'aria-label': '沿途高差，按方向键选择步骤',
    'aria-valuemin': 1, 'aria-valuemax': steps.length});
  chart.append(shape('path', {class: 'grid', d: 'M6 11H294M6 34H294M6 57H294'}));
  for (const {line, ends} of paths) {
    chart.append(shape('path', {class: 'fill', d: line + 'V64H' + ends[0].cx + 'Z'}),
      shape('path', {class: 'ridge', d: line}));
    for (const point of ends) chart.append(shape('circle', {...point, r: 2.4}));
  }
  const cursor = shape('g', {class: 'cursor'});
  cursor.append(shape('path', {d: 'M0 4V64'}), shape('circle', {r: 4.6}));
  chart.append(cursor);
  const ends = node('div');
  ends.append(node('span', start), node('span', end));
  box.append(header, chart, ends);

  let index;
  function preview(i) {
    index = i;
    const point = marks.find(mark => mark.i === i);
    cursor.setAttribute('visibility', point ? 'visible' : 'hidden');
    if (point) {
      cursor.setAttribute('transform', 'translate(' + point.x + ' 0)');
      cursor.lastChild.setAttribute('cy', point.y);
    }
    value.textContent = readout(data.stops[i]);
    chart.setAttribute('aria-valuenow', i + 1);
    chart.setAttribute('aria-valuetext', '第 ' + (i + 1) + ' 步，' + steps[i].title + '，' + value.textContent);
  }
  // Scrub locally. Committing once keeps the map, history and current step in sync.
  // 拖动时只预览，松手再切换步骤，让地图和历史记录跟随同一次操作。
  const initial = active ?? marks[0].i;
  preview(initial);
  function seek(event) {
    const rect = chart.getBoundingClientRect();
    const x = (event.clientX - rect.left) * 300 / rect.width;
    const nearest = marks.reduce((a, b) => Math.abs(a.x - x) < Math.abs(b.x - x) ? a : b);
    if (nearest.i !== index) preview(nearest.i);
  }
  chart.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    chart.setPointerCapture(event.pointerId);
    seek(event);
  };
  chart.onpointermove = event => {
    if (chart.hasPointerCapture(event.pointerId)) seek(event);
  };
  chart.onpointercancel = () => preview(initial);
  chart.onpointerup = event => {
    if (!chart.hasPointerCapture(event.pointerId)) return;
    seek(event);
    chart.releasePointerCapture(event.pointerId);
    if (index !== active) choose(index);
  };
  chart.onkeydown = async event => {
    const next = {ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
      Home: 0, End: steps.length - 1}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    if (!steps[next] || next === active) return;
    const page = box.parentElement;
    await choose(next);
    page.querySelector('.elevation svg')?.focus();
  };
  return box;
}

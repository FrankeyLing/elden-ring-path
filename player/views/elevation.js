import {node} from './elements.js?route148_1';

function shape(tag, attributes) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}

function change(height) {
  const delta = Math.round(height);
  const label = delta > 0 ? '升高' : delta < 0 ? '下降' : '高差';
  return label + ' ' + Math.abs(delta) + ' 米';
}

function readout(point, gaps) {
  if (!point) return '此步无高程记录';
  const distance = Math.round(point.distance);
  const label = gaps?.length ? (distance ? '实线 ' + distance + ' 米 · ' : '') : distance + ' 米 · ';
  return label + change(point.height);
}

// A small gap separates both ends of a lift even when it costs zero walking meters.
// 升降机不计步行里程时，也要在登梯处和落脚处之间留出空隙。
export function elevationChart(data) {
  const {runs, meters, low, high, stops} = data;
  const gaps = data.gaps ?? [];
  const breaks = new Set(gaps.map(g => g.b.run));
  // Separate consecutive landings, but draw a shared landing and the next start at the same x.
  // 连续落脚点要分开绘制。若下一段从同一落脚点开始，就共用图上的位置。
  const offsets = new Map();
  let extra = 0;
  const starts = runs.map((run, index) => {
    if (index && !breaks.has(index)) {
      const a = runs[index - 1].at(-1), b = run[0];
      if (!(a.foothold || b.foothold) || a.distance !== b.distance || a.height !== b.height) extra++;
    }
    const start = extra;
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1], b = run[i];
      if ((a.foothold || b.foothold) && a.distance === b.distance) extra++;
      if (extra > start) offsets.set(b, extra - start);
    }
    return start;
  });
  const space = Math.min(6, 54 / Math.max(1, extra));
  // Text occupies a visual break only. All measured spans share one scale.
  // 文字段只在图上留出间隔，所有已测路段共用同一里程比例。
  const measured = 288 - extra * space;
  const width = Math.min(meters ? 32 : measured, (meters ? 96 : measured) / Math.max(1, gaps.length));
  const scale = meters ? (measured - gaps.length * width) / meters : 0;
  let margin = 6;
  const left = starts.map((start, i) => {
    if (breaks.has(i)) margin += width;
    return margin + start * space;
  });
  const x = p => left[p.run] + scale * p.distance + (offsets.get(p) ?? 0) * space;
  const y = p => 34 - 46 * (p.height - (high + low) / 2) / Math.max(1, high - low);
  const marks = stops.flatMap((p, i) => p ? [{i, x: x(p), y: y(p)}] : []);
  const paths = runs.map(run => ({
    line: 'M' + run.map(p => x(p).toFixed(2) + ',' + y(p).toFixed(2)).join('L'),
    ends: (run.length === 1 ? run : [run[0], run.at(-1)]).map(p => ({cx: x(p), cy: y(p)})),
  }));
  const bands = gaps.map(({a, b, kind}) => ({
    kind, x: x(a), width: x(b) - x(a), rise: b.height - a.height,
    line: 'M' + x(a) + ' ' + y(a) + 'L' + x(b) + ' ' + y(b),
  }));
  return {marks, paths, bands};
}

export function elevation(...args) {
  return elevationControl(...args).box;
}

export function elevationControl(walk, active, start, end, choose) {
  const {elevation: data, steps} = walk;
  const {marks, paths, bands} = elevationChart(data);
  const box = node('section', '', 'elevation');
  const header = node('div'), value = node('span');
  header.append(node('strong', '沿途高差'), value);
  const chart = shape('svg', {viewBox: '0 0 300 68', preserveAspectRatio: 'none',
    tabindex: 0, role: 'slider', 'aria-label': data.gaps ? '沿途高差，按方向键查看沿途位置' : '沿途高差，按方向键选择步骤',
    'aria-valuemin': 1, 'aria-valuemax': steps.length});
  chart.append(shape('path', {class: 'grid', d: 'M6 11H294M6 34H294M6 57H294'}));
  for (const {kind, x, width, rise, line} of bands) {
    const band = shape('rect', {class: 'profile-break', x, y: 4, width, height: 60, rx: 2});
    const label = shape('title', {});
    label.textContent = '两端' + change(rise) + '，中间路程未知';
    band.append(label);
    chart.append(band);
    if (kind === 'directions') chart.append(shape('path', {class: 'profile-delta', d: line}));
  }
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
  if (bands.length) {
    const simple = bands.length === 1 && bands[0].kind === 'directions';
    const note = simple ? '文字指引段' + change(bands[0].rise) + '，里程未知' : '阴影处仅标两端高度，里程未知';
    box.append(node('small', note, 'profile-note'));
  }

  let index;
  function preview(i) {
    index = i;
    const point = marks.find(mark => mark.i === i);
    cursor.setAttribute('visibility', point ? 'visible' : 'hidden');
    if (point) {
      cursor.setAttribute('transform', 'translate(' + point.x + ' 0)');
      cursor.lastChild.setAttribute('cy', point.y);
    }
    value.textContent = readout(data.stops[i], data.gaps);
    chart.setAttribute('aria-valuenow', i + 1);
    const prefix = data.gaps ? '' : '第 ' + (i + 1) + ' 步，';
    chart.setAttribute('aria-valuetext', prefix + steps[i].title + '，' + value.textContent);
  }
  // Scrub locally. Committing once keeps the map, history and current step in sync.
  // 拖动时只预览，松手再切换步骤，让地图和历史记录跟随同一次操作。
  const home = active ?? (data.gaps ? marks.at(-1).i : marks[0].i);
  let initial = home;
  function select(i) {
    if (data.gaps) {
      initial = i;
      preview(i);
    }
    return choose(i);
  }
  preview(initial);
  function seek(event) {
    const rect = chart.getBoundingClientRect();
    const x = (event.clientX - rect.left) * 300 / rect.width;
    // A written instruction starts on the near bank, including clicks close to the other end.
    // 点虚线内部时，从文字段的出发侧开始读。两端的圆点仍可各自选中。
    const gap = bands.findIndex(b => b.kind === 'directions' && x > b.x + 2 && x < b.x + b.width - 2);
    if (gap >= 0) {
      const at = data.stops.lastIndexOf(data.gaps[gap].a);
      if (at >= 0) return preview(at);
    }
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
    if (index !== active) select(index);
  };
  chart.onkeydown = async event => {
    const next = {ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
      Home: 0, End: steps.length - 1}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    if (!steps[next] || next === active) return;
    const page = box.parentElement;
    await select(next);
    if (!box.isConnected) page.querySelector('.elevation svg')?.focus();
  };
  return {box, select, reset(i = home) {
    initial = i;
    preview(i);
  }};
}

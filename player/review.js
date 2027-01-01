import {node} from './views/elements.js?route148_1';

function link(text, query = {}) {
  const anchor = node('a', text);
  const suffix = new URLSearchParams(query).toString();
  anchor.href = suffix ? './?' + suffix : './';
  return anchor;
}

function control(text, run) {
  const button = node('button', text);
  button.addEventListener('click', run);
  return button;
}

// Each viewport renders the actual player at its native size. Only the outer frame scales.
// 两个视口按真实尺寸运行玩家页面，缩放只作用在外框上。
function viewport(name, width, height) {
  const box = node('div', '', 'device');
  const canvas = node('div');
  const frame = node('iframe');
  frame.title = name + '版演示';
  frame.inert = true;
  frame.width = width;
  frame.height = height;
  canvas.append(frame);
  box.append(node('small', name + ' · ' + width + ' × ' + height), canvas);
  new ResizeObserver(([{contentRect: rect}]) => {
    const scale = Math.min(rect.width / width, rect.height / height);
    frame.style.transform = 'translate(-50%, -50%) scale(' + scale + ')';
  }).observe(canvas);
  return {box, frame};
}

export function review(key) {
  const switcher = node('div', '', 'switcher');
  const screens = node('div', '', 'screens');
  const caption = node('div');
  const counter = node('small', '正在载入两幅地图');
  const action = node('h1', '双屏演示');
  caption.append(counter, action);
  document.body.className = 'theatre';
  document.body.replaceChildren(switcher, screens, caption);
  switcher.append(link('‹ 玩家地图'));
  document.title = '双屏演示 · 交界地行路图';
  const devices = [viewport('电脑', 1280, 720), viewport('手机', 390, 844)];
  const ready = new Map();
  let timer, deadline;
  const fail = () => {
    clearTimeout(deadline);
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    document.body.replaceChildren(node('h1', '无法打开双屏演示'), link('返回玩家地图'));
  };
  if (window !== parent || !key || key.length > 128) return fail();
  let pos = 0, playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const before = control('上一步', () => seek(pos - 1));
  const after = control('下一步', () => seek(pos + 1));
  const playback = control('', () => {
    playing = !playing;
    draw(playing && pos === titles.length - 1 ? 0 : pos);
  });
  playback.className = 'primary';
  const ticks = node('div', '', 'ticks');
  let titles, name;
  function seek(index) {
    playing = false;
    draw(index);
  }
  function draw(index) {
    clearTimeout(timer);
    const last = titles.length - 1;
    if (index < 0 || index > last) return;
    pos = index;
    if (pos === last) playing = false;
    before.disabled = pos === 0;
    after.disabled = pos === last;
    playback.textContent = playing ? '暂停' : pos === last ? '重播' : '继续';
    counter.textContent = name + ' · 第 ' + (pos + 1) + ' / ' + titles.length + ' 步';
    action.textContent = titles[pos];
    ticks.querySelector('[aria-current]')?.removeAttribute('aria-current');
    ticks.children[pos].setAttribute('aria-current', 'step');
    ticks.children[pos].scrollIntoView({block: 'nearest', inline: 'nearest'});
    for (const child of ready.keys()) child.postMessage({kind: 'guide-review-step', key, pos}, location.origin);
    if (playing) timer = setTimeout(() => draw(pos + 1), 5400);
  }
  function receive({origin, source, data}) {
    if (origin !== location.origin || data?.key !== key ||
        !devices.some(({frame}) => frame.contentWindow === source)) return;
    if (data.kind === 'guide-review-error') return fail();
    if (data.kind !== 'guide-review-ready' || ready.has(source)) return;
    ready.set(source, data);
    if (ready.size < devices.length) return;
    clearTimeout(deadline);
    const [first, second] = ready.values();
    if (first.version !== second.version || first.name !== second.name ||
        !first.titles.length || JSON.stringify(first.titles) !== JSON.stringify(second.titles)) return fail();
    ({titles, name} = first);
    for (const route of first.featured) {
      const anchor = link(route.name, {review: route.id});
      if (key === route.id) anchor.setAttribute('aria-current', 'page');
      switcher.append(anchor);
    }
    switcher.append(link('亲自试走 ↗', {guide: key}));
    const controls = node('div', '', 'transport');
    controls.append(before, playback, after);
    caption.append(controls);
    titles.forEach((title, i) => {
      const tick = control(String(i + 1), () => seek(i));
      tick.setAttribute('aria-label', '跳到第' + (i + 1) + '步');
      tick.title = title;
      ticks.append(tick);
    });
    document.body.append(ticks);
    draw(0);
  }
  window.addEventListener('message', receive);
  deadline = setTimeout(fail, 30000);
  for (const {box, frame} of devices) {
    frame.src = './?' + new URLSearchParams({guide: key, paired: '1'});
    screens.append(box);
  }
}

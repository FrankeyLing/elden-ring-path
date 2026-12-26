import {bearing} from '../map/marks.js';
import {node, button, actions, title} from './elements.js';

const stateText = value => value == null ? '未登记' : value ? '已点亮' : '已取消';
const planes = {M00: '地表', M01: '地下', M10: '幽影之地'};
const origins = {catalog: '旧目录', declared: '地点记录', postBattle: '战后状态'};

// Keep labels stable across search pages, filters and grouped map pins.
// 搜索翻页、切换筛选和展开聚合标记时，同名赐福的说明保持一致。
function nearby(grace, graces) {
  const {point, layer} = grace.position;
  let best = Infinity, result;
  for (const place of graces) {
    if (place.name === grace.name || place.area !== grace.area || place.position?.layer !== layer) continue;
    const [x, y] = place.position.point;
    const distance = Math.hypot(x - point[0], y - point[1]);
    if (distance >= best) continue;
    best = distance;
    result = '「' + place.name + '」' + bearing(place.position.point, point);
  }
  return result;
}

export function graceDescriptions(graces, counts) {
  const names = new Set(), repeated = new Set();
  const groups = new Map(), labels = new Map();
  for (const g of graces) {
    if (names.has(g.name)) repeated.add(g.name);
    names.add(g.name);
    const key = JSON.stringify([g.name, g.area, g.position?.layer]);
    const rows = groups.get(key) ?? [];
    rows.push(g);
    groups.set(key, rows);
  }
  // A landmark describes the mapped entry only. Refer to it by name without borrowing its position.
  // 附近地标只描述已定位的赐福。同名记录可以引用这段说明，坐标仍各自独立。
  const landmarks = new Map();
  for (const g of graces) {
    if (g.position && repeated.has(g.name)) landmarks.set(g.id, g.note?.landmark ?? nearby(g, graces));
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => (a.position?.point[1] - b.position?.point[1]) ||
      (a.position?.point[0] - b.position?.point[0]) || a.id.localeCompare(b.id));
    for (const [i, g] of rows.entries()) {
      const order = rows.length === 1 ? '' : g.position ? '从北数第 ' + (i + 1) + ' 处' : '记录 ' + (i + 1);
      const layer = g.position?.layer ?? g.note?.layer;
      const details = [g.area, planes[layer], order];
      if (!g.position) {
        const other = landmarks.get(g.note?.seeAlso);
        const area = g.note?.seeAlsoArea;
        details.push(origins[g.note?.kind], g.note?.landmark, '位置待核对',
          other && '可定位的同名赐福在' + (area ? area + '（' + other + '）' : other), '仅供登记');
      } else if (repeated.has(g.name)) {
        details.push(landmarks.get(g.id),
          counts[g.id] ? '可从这里出发 · ' + counts[g.id] + ' 组来源' : '可定位 · 暂无当地取法');
      }
      labels.set(g.id, details.filter(Boolean).join(' · '));
    }
  }
  return g => labels.get(g.id);
}

export function graceDirectory({page, progress, graces, counts, map, request, session, locate, report}) {
  const byId = new Map(graces.map(g => [g.id, g]));
  const hint = graceDescriptions(graces, counts);
  const areas = [...new Set(graces.map(g => g.area).filter(Boolean))].sort(new Intl.Collator('zh-CN').compare);
  const term = node('input');
  term.type = 'search';
  term.placeholder = '按名称查找赐福';
  term.setAttribute('aria-label', term.placeholder);
  const area = node('select');
  area.add(new Option('全部地区', ''));
  area.setAttribute('aria-label', '赐福地区');
  for (const name of areas) area.add(new Option(name, name));
  const walkable = button('有步行路线', 'served');
  const filters = node('div', '', 'grace-filters');
  filters.append(term, area, walkable);
  const summary = node('p', '', 'secondary');
  summary.setAttribute('role', 'status');
  const undo = button('撤销', 'undo-graces');
  const batch = actions(button('全选', 'select'), button('全部取消', 'clear'), button('反选', 'invert'), undo);
  const list = node('div');
  let rows = [], revision = 0, typing;

  function updateMarks() {
    const lit = rows.filter(row => progress.value('grace', row.id) === true).length;
    summary.textContent = (area.value || '全部地区') + ' · 共 ' + rows.length + ' 处，已点亮 ' + lit + ' 处';
    for (const el of list.querySelectorAll('[data-action="lit"]')) {
      const current = progress.value('grace', el.dataset.id);
      el.textContent = stateText(current);
      el.setAttribute('aria-checked', current == null ? 'mixed' : String(current));
    }
    const state = progress.store.state;
    for (const el of batch.children) el.disabled = state.busy || !rows.length;
    undo.disabled = state.busy || !state.view.undo.graces;
  }

  async function load() {
    clearTimeout(typing);
    const {location, view} = session.current;
    const query = {term: term.value, area: area.value, walkable: view.walkable, from: location.depart};
    const token = ++revision;
    for (const el of batch.children) el.disabled = true;
    const matches = await request('graces', query);
    if (token !== revision || session.current.location.page !== 'graces') return;
    rows = matches;
    const fragment = document.createDocumentFragment();
    for (const {id, connected} of rows) {
      const g = byId.get(id);
      const el = node('div', '', 'grace-row');
      const label = g.name + '，' + hint(g);
      const mark = button('', 'lit', id);
      mark.setAttribute('role', 'checkbox');
      mark.setAttribute('aria-label', label + '，点亮状态');
      const primary = button('', query.from ? 'destination' : 'origin', id);
      primary.disabled = !g.position;
      if (!query.from && g.position) primary.setAttribute('aria-keyshortcuts', 'ArrowRight');
      primary.append(node('strong', g.name), node('small', hint(g)));
      const pin = button('定位', 'locate', id);
      pin.setAttribute('aria-label', '定位' + label);
      pin.disabled = !g.position;
      el.append(mark, primary, pin);
      if (connected && !query.from) {
        const walk = button('步行到…', 'depart', id);
        walk.setAttribute('aria-label', '从' + label + '步行到其他赐福');
        el.append(walk);
      }
      fragment.append(el);
    }
    list.replaceChildren(fragment);
    if (!rows.length) list.append(node('p', '没有匹配的赐福。'), button('清除筛选', 'reset-area'));
    updateMarks();
    syncMap();
  }

  function syncMap() {
    const layer = map.camera()?.plane;
    const pins = rows.map(row => byId.get(row.id)).filter(g => g.position && g.position.layer === layer)
      .map(g => ({id: g.id, kind: 'grace', label: g.name, point: g.position.point}));
    map.setPins(pins);
    const selected = session.current.view.focusId;
    map.highlight(pins.some(pin => pin.id === selected) ? selected : null);
  }

  async function show({view, location}) {
    const from = byId.get(location.depart);
    const target = view.approach ? '选择出发点，先走到「' + view.approach + '」，再接上当地攻略。' :
      location.itemId ? '选中名称后，回到原目标比较走法。' : '点名称设为起点。勾选只会登记本周目点亮的赐福。';
    page.replaceChildren(...title(from ? '从' + from.name + '步行' : '地区赐福', '本周目  /  赐福',
      from ? '选择有完整步行记录的目的地。' : target), filters, summary, batch, list);
    walkable.hidden = !!from;
    walkable.setAttribute('aria-pressed', String(!!view.walkable));
    term.value = view.term ?? '';
    area.value = view.area ?? '';
    await load();
  }

  function filter(walk = session.current.view.walkable) {
    if (session.current.location.page !== 'graces') return;
    session.remember({term: term.value, area: area.value, walkable: walk, scrollTop: 0});
    walkable.setAttribute('aria-pressed', String(!!walk));
    return load();
  }
  area.addEventListener('change', () => filter());
  list.addEventListener('focusin', event => {
    const id = event.target.dataset.id;
    if (id && byId.get(id)?.position?.layer === map.camera()?.plane) map.highlight(id);
  });
  list.addEventListener('focusout', event => {
    if (!event.relatedTarget?.closest('.erm-pin')) map.highlight(session.current.view.focusId ?? null);
  });
  term.addEventListener('input', e => {
    clearTimeout(typing);
    ++revision;
    for (const el of batch.children) el.disabled = true;
    if (!e.isComposing) typing = setTimeout(() => filter(), 150);
  });

  async function act(action, id) {
    if (action === 'reset-area') {
      term.value = area.value = '';
      return filter(false);
    }
    if (action === 'served') return filter(!session.current.view.walkable);
    if (action === 'locate' || action === 'lit') {
      if (action === 'lit') report((await progress.change('grace', id)).status);
      if (session.current.location.page !== 'graces') return;
      session.remember({focusId: id});
      const g = byId.get(id);
      if (g.position) await locate(g);
      map.highlight(id);
    } else if (action === 'undo-graces') report((await progress.undo('graces')).status);
    else if (['select', 'clear', 'invert'].includes(action)) {
      // Freeze the entire visible query before the first asynchronous write.
      // 写入前固定本次筛选的全部编号，包含未滚动到的行。
      const ids = rows.map(row => row.id);
      report((await progress.markGraces(ids, action)).status);
    }
    updateMarks();
  }
  return {show, act, syncMap, updateMarks, hint};
}

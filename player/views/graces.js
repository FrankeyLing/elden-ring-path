import {entranceFor} from '../platform/passages.js';
import {entranceNote} from './comparison.js?guide148_1_3';
import {bearing} from '../map/marks.js';
import {node, button, actions, title, itinerary, planes, itemChoice} from './elements.js?route148_1';

const stateText = value => value == null ? '未登记' : value ? '已点亮' : '已取消';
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

// Keep a zero-distance local start for a pickup, but never count a grace as its own destination.
// 取物时保留当地起点。同一处赐福不能计为从这里步行可达的另一处赐福。
export function walkingChoices(matches, reach, options) {
  return selectionRows(matches, reach, options).rows;
}

export function selectionRows(matches, reach, {fixed, tail = 0, only, overland, term}) {
  let omitted = 0;
  const rows = [];
  const filter = (only || overland) && reach.complete;
  for (const row of matches) {
    const cost = reach.costs.get(row.id);
    if (row.id === fixed) {
      if (!filter) rows.push({...row, same: true});
      continue;
    }
    const conditional = !cost && reach.conditional.has(row.id);
    const guidedPreview = !cost && !conditional && reach.guidedPreview?.has(row.id);
    const guided = guidedPreview || (!cost && !conditional && reach.guided?.has(row.id));
    if (filter && !cost && !conditional && !(overland && guided)) {
      if (guided) omitted++;
      continue;
    }
    const transfer = !filter && reach.transfers?.get(row.id);
    const choice = {...row};
    if (cost) choice.meters = cost.meters + tail;
    if (conditional) choice.conditional = true;
    if (guided) choice.guided = true;
    if (guidedPreview) choice.guidedPreview = true;
    if (transfer) choice.transfer = {...transfer, meters: transfer.meters + tail};
    rows.push(choice);
  }
  const rank = row => row.meters != null || row.transfer ? 0 : row.guided || row.conditional ? 1 : 2;
  const walk = row => row.meters ?? Number.MAX_SAFE_INTEGER;
  const shortest = row => Math.min(walk(row), row.transfer?.meters ?? Infinity);
  if (!term) rows.sort((a, b) => rank(a) - rank(b) || shortest(a) - shortest(b) || walk(a) - walk(b));
  return {rows, omitted};
}

// A narrowed search can hide valid starts. Consult the unfiltered range before explaining an entrance.
// 搜索与分区可能会隐藏有效起点，解释入口前先核对完整范围。
export function originEntrance(id, reach, options) {
  if (!reach?.complete || reach.conditional.size || reach.guided?.size || reach.guidedPreview?.size) return;
  for (const key of reach.costs.keys()) if (key !== id) return;
  return entranceFor(id, options);
}

export function graceDirectory({page, progress, waypoint, graces, counts, map, request, session, locate, report, search, available}) {
  const byId = new Map(graces.map(g => [g.id, g]));
  const hint = graceDescriptions(graces, counts);
  const layers = node('div', '', 'grace-layers');
  layers.setAttribute('role', 'group');
  layers.setAttribute('aria-label', '赐福分区');
  for (const [id, name] of Object.entries({all: '全部', ...planes})) layers.append(button(name, 'grace-layer', id));
  const area = node('select');
  area.setAttribute('aria-label', '赐福地区');
  const walkable = button('', 'served');
  const overland = button('不用传送', 'overland');
  overland.title = '包括全程步行和分段走法。部分路段需要骑马或先开门。';
  const items = node('section', '', 'pickup-options');
  const filters = node('div', '', 'grace-filters');
  filters.append(layers, area, walkable, overland);

  function region(layer, selected) {
    for (const tab of layers.children) tab.setAttribute('aria-pressed', String(tab.dataset.id === layer));
    const relevant = graces.filter(g => layer === 'all' || (g.position?.layer ?? g.note?.layer) === layer);
    const areas = new Set(relevant.map(g => g.area).filter(Boolean));
    area.replaceChildren(new Option('全部地区', ''));
    for (const name of [...areas].sort(new Intl.Collator('zh-CN').compare)) area.add(new Option(name, name));
    area.value = areas.has(selected) ? selected : '';
  }

  const summary = node('p', '', 'secondary');
  summary.setAttribute('role', 'status');
  const undo = button('撤销', 'undo-graces');
  const batch = actions(button('全选', 'select'), button('全部取消', 'clear'), button('反选', 'invert'), undo);
  const list = node('div', '', 'grace-list');
  let rows = [], revision = 0, anchor, reach, layer, preparing;

  // Invalidate old rows before a map download or route query can yield.
  // 下载底图或查询路线前先让旧列表失效，避免异步返回时覆盖新选择。
  function invalidate() {
    ++revision;
    preparing = true;
    list.inert = filters.inert = batch.inert = true;
  }
  const selection = () => {
    const {itemId, origin, destination, depart} = session.current.location;
    if (depart) return 'destination';
    return origin && !itemId && !destination ? 'end' : 'origin';
  };

  function paintMarks() {
    const lit = rows.filter(row => progress.value('grace', row.id) === true).length;
    summary.replaceChildren(area.value || '全部地区', ' · ', node('span', '共 ' + rows.length + ' 处'),
      '，', node('span', '已点亮 ' + lit + ' 处'));
    if (reach) {
      const known = rows.filter(row => row.meters != null).length;
      const conditional = rows.filter(row => row.conditional).length;
      const transfers = rows.filter(row => row.transfer).length;
      const guided = rows.filter(row => row.guided).length;
      const pending = conditional + rows.filter(row => row.guidedPreview).length;
      if (guided && reach.complete) {
        const solid = known + conditional;
        if (solid) summary.append(' · ', node('span', '全程步行 ' + solid + ' 处'));
        summary.append(' · ', node('span', '分段走法 ' + guided + ' 处'));
        if (pending) summary.append('，', node('span', '其中 ' + pending + ' 处需确认条件'));
      } else {
        if (known || !reach.complete)
          summary.append(' · ', node('span', (reach.complete ? '可步行 ' : '已查到可步行 ') + known + ' 处'));
        if (guided) summary.append(' · ', node('span', '已查到分段走法 ' + guided + ' 处'));
        if (pending) summary.append(' · ', node('span', '需确认条件 ' + pending + ' 处'));
      }
      if (transfers) summary.append(' · ', node('span', '可接传送 ' + transfers + ' 处'));
    }
    for (const el of list.querySelectorAll('[data-action="lit"]')) {
      const current = progress.value('grace', el.dataset.id);
      el.textContent = stateText(current);
      el.setAttribute('aria-checked', current == null ? 'mixed' : String(current));
    }
    const state = progress.store.state;
    for (const el of batch.children) el.disabled = state.busy || !rows.length;
    undo.disabled = state.busy || !state.view.undo.graces;
  }

  function range(location) {
    if (!anchor) return;
    const pickingEnd = selection() === 'end';
    const action = pickingEnd ? 'walking-destinations' : 'walking-origins';
    const id = anchor.grace.id;
    const endpoint = pickingEnd ? {from: id} : {to: id};
    const pickup = anchor.site?.access.routeId;
    const allowed = available?.() ?? false;
    // A new trip inherits saved gates, never the current trip's temporary checks.
    // 换起点或终点时只沿用周目记录。返回原行程后仍可使用当次确认。
    const opened = progress.marked('mechanism');
    const key = JSON.stringify([action, id, location.world, pickup, progress.store.state.view.revision, allowed, opened]);
    return session.load(key, signal => request(action, {...endpoint, world: location.world, pickup,
      lit: progress.marked('grace'), opened, available: allowed}, signal));
  }

  // A newly lit grace can move its own row. Keep the same control under the player's finger.
  // 点亮赐福后，新的传送路线可能改变排序。刷新时保持原按钮在屏幕上的位置。
  function keepPosition() {
    const active = document.activeElement;
    if (!list.contains(active)) return;
    const {action, id} = active.dataset;
    if (!id) return;
    const top = active.getBoundingClientRect().top;
    return () => {
      const control = list.querySelector('[data-id="' + CSS.escape(id) + '"][data-action="' + action + '"]');
      if (!control) return;
      control.focus({preventScroll: true});
      page.scrollTop += control.getBoundingClientRect().top - top;
    };
  }

  function updateMarks() {
    if (anchor && !preparing) return load(true);
    paintMarks();
  }

  async function load(refresh = false) {
    const {location, view} = session.current;
    const action = selection();
    const query = {term: search.value, area: area.value, opened: progress.marked('mechanism'),
      layer: layer === 'all' ? undefined : layer,
      walkable: !anchor && !walkable.hidden && view.walkable, from: location.depart};
    const token = ++revision;
    if (!refresh) {
      list.inert = true;
      for (const el of batch.children) el.disabled = true;
    }
    const text = query.term.trim();
    const [matches, result, catalog] = await Promise.all([request('graces', query), range(location),
      text && !query.from ? request('search', {text, offset: 0}) : undefined]);
    if (token !== revision || session.current.location.page !== 'graces') return;
    const restore = refresh && keepPosition();
    const options = catalog?.rows.filter(({entry}) => entry.kind !== 'grace') ?? [];
    items.replaceChildren();
    if (options.length) {
      items.append(node('h2', action === 'origin' ? '从取物点出发' : '前往取物点'));
      for (const choice of options.slice(0, 5)) items.append(itemChoice(choice, '选地点 ›', choice.entry.en));
    }
    if (catalog && (options.length > 5 || catalog.total > catalog.rows.length))
      items.append(button('查看全部搜索结果', 'full-search', text, 'link'));
    reach = result;
    walkable.disabled = overland.disabled = !!reach && !reach.complete;
    walkable.setAttribute('aria-pressed', String(!walkable.disabled && !!view.walkable));
    overland.setAttribute('aria-pressed', String(!overland.disabled && !!view.overland));
    walkable.textContent = walkable.disabled ? '查询未完成' : anchor ? '全程步行' : '有直达其他赐福的路';
    list.inert = false;
    const resultRows = reach ? selectionRows(matches, reach, {fixed: anchor.site ? undefined : anchor.grace.id,
      tail: anchor.site?.access.meters, only: view.walkable, overland: view.overland, term: query.term}) : {rows: matches, omitted: 0};
    rows = resultRows.rows;
    const fragment = document.createDocumentFragment();
    for (const {id, connected, same, conditional, meters, transfer, guided, guidedPreview} of rows) {
      const g = byId.get(id);
      const el = node('div', '', 'grace-row');
      const label = g.name + '，' + hint(g);
      const mark = button('', 'lit', id);
      mark.setAttribute('role', 'checkbox');
      mark.setAttribute('aria-label', label + '，点亮状态');
      const primary = button('', action, id);
      primary.classList.add('grace-main');
      const gates = conditional ? reach?.gateHints?.get(id) : undefined;
      primary.disabled = !g.position;
      if (!query.from && g.position) primary.setAttribute('aria-keyshortcuts', 'ArrowRight');
      primary.append(node('strong', g.name), node('small', hint(g)));
      if (g.position) {
        if (reach) {
          if (same) primary.append(node('small', action === 'end' ? '当前起点' : '当前终点'));
          else if (meters != null) primary.append(node('small', '步行 ' + meters + ' 米', 'distance'));
          else if (conditional) {
            if (gates) {
              primary.append(node('small', '直达需确认 · ' + (gates.length === 1 ? gates[0] : gates.length + ' 项'), 'distance'));
              if (gates.length > 1) {
                el.classList.add('several-gates');
                for (const gate of gates) primary.append(node('small', gate, 'gate-condition'));
              }
            } else primary.append(node('small', '步行前需确认通行条件'));
          } else if (guided) primary.append(node('small',
            guidedPreview ? '分段走法 · 需确认通行条件' : '分段走法 · 不用快速旅行', 'distance'));
          else if (!transfer) primary.append(node('small', reach.complete ? '暂无完整步行路线' : '步行待核实'));
          if (transfer) primary.append(node('small', (reach.allowed ? '' : '允许后可') +
            '传送 ' + transfer.transfers + ' 次 · 步行 ' + transfer.meters + ' 米', 'via-travel'));
        }
        const label = action === 'origin' ? '从这里出发' : action === 'destination' ? '步行到这里' : '选作终点';
        primary.append(node('span', label + ' ›', 'grace-choice'));
      }
      const pin = button('定位', 'locate', id);
      pin.setAttribute('aria-label', '定位' + label);
      pin.disabled = !g.position;
      if (gates?.length > 1) el.append(primary, mark, pin);
      else el.append(mark, primary, pin);
      const unbound = !location.itemId && !location.destination && action === 'origin';
      if (unbound && g.position) {
        const end = button('设为终点', 'set-end', id);
        end.setAttribute('aria-label', '将' + label + '设为终点');
        el.append(end);
      }
      if (unbound && connected) {
        const walk = button('查看直达', 'depart', id);
        walk.setAttribute('aria-label', '从' + label + '步行到其他赐福');
        el.append(walk);
      }
      fragment.append(el);
    }
    waypoint.clear();
    list.replaceChildren(fragment);
    if (resultRows.omitted && !rows.some(row => row.meters != null)) {
      const more = button('查看分段走法 · ' + resultRows.omitted + ' 处 ›', 'overland');
      more.classList.add('guide-alternative');
      list.prepend(more);
    } else if (!rows.length) {
      const filtered = reach?.complete && (view.walkable || view.overland);
      const note = filtered && action === 'origin' && !anchor.site && !query.term && !query.area &&
        (!query.layer || query.layer === anchor.grace.position.layer) &&
        originEntrance(anchor.grace.id, reach, {from: location.origin, opened: query.opened});
      if (note) list.append(entranceNote(note, byId));
      else list.append(node('p', filtered ? '当前范围内暂未收录符合条件的走法。' : '没有匹配的赐福。'));
    }
    if (!rows.length) list.append(button('清除筛选', 'reset-area'));
    paintMarks();
    syncMap();
    if (restore) restore();
    return true;
  }

  function syncMap() {
    const layer = map.camera()?.plane;
    const pins = rows.filter(row => !row.same).map(row => byId.get(row.id))
      .filter(g => g.position && g.position.layer === layer)
      .map(g => ({id: g.id, kind: 'grace', label: g.name, point: g.position.point}));
    if (anchor) {
      const position = (anchor.site ?? anchor.grace).position;
      const kind = selection() === 'end' ? 'start' : 'end';
      if (position.layer === layer) pins.push({id: kind, kind, label: (anchor.item ?? anchor.grace).name, point: position.point});
    }
    map.setPins(pins);
    const selected = session.current.view.focusId;
    map.highlight(pins.some(pin => pin.id === selected) ? selected : null);
  }

  function regionFor({location, view}, detail) {
    const start = byId.get(location.depart ?? location.origin);
    const local = detail?.state === 'grace' ? detail.item : detail?.origin;
    return view.layer ?? local?.position?.layer ?? start?.position?.layer ?? 'all';
  }

  async function show({view, location}, detail, selectedLayer) {
    rows = [];
    list.replaceChildren();
    const from = byId.get(location.depart);
    const origin = byId.get(location.origin);
    const item = detail?.item;
    const pickingEnd = selection() === 'end';
    const local = pickingEnd ? origin : detail?.state === 'resolved' ? detail.origin :
      detail?.state === 'grace' ? item : undefined;
    anchor = local?.position && {grace: local, item, site: detail?.site};
    reach = undefined;
    layer = selectedLayer;
    region(layer, view.area);
    const head = item ? itinerary(origin, item, {picking: true, note: detail.site?.name ?? hint(item)}) : null;
    const intro = anchor?.site ? '从「' + local.name + '」再走 ' + anchor.site.access.meters + ' 米到领取点。可在上方搜索物品或赐福作为起点。' :
      '在上方搜索物品或赐福，也可以点地图上的赐福。勾选可登记本周目点亮的赐福。';
    const heading = from ? '从' + from.name + '步行' : pickingEnd ? '选择终点' : '选择起点';
    const guide = from ? '选择有直达步行记录的赐福。' : pickingEnd ?
      '从「' + origin.name + '」出发。选定终点后可查看步行路线、快速旅行和附近物品。' : intro;
    if (head) page.replaceChildren(head, node('p', guide, 'subtitle'));
    else page.replaceChildren(...title(heading, '本周目  /  赐福', guide));
    const scope = node('div', '', 'grace-scope');
    scope.append(summary);
    if (item) {
      const manage = button('批量点亮', 'manage-graces');
      manage.setAttribute('aria-expanded', 'false');
      scope.append(manage);
    }
    batch.hidden = !!item;
    items.replaceChildren();
    page.append(items, filters, scope, batch, list);
    walkable.hidden = !!from || ((!!item || pickingEnd) && !anchor);
    overland.hidden = !anchor || walkable.hidden;
    preparing = filters.inert = batch.inert = false;
    if (search.value !== (view.term ?? '')) session.remember({term: search.value});
    const applied = await load();
    if (applied && reach && !view.camera) {
      const points = rows.filter(row => row.meters != null || row.conditional || row.transfer || row.guided)
        .map(row => byId.get(row.id).position)
        .filter(position => position?.layer === map.camera()?.plane).map(position => position.point);
      const fixed = (anchor.site ?? anchor.grace).position;
      if (fixed.layer === map.camera()?.plane) points.push(fixed.point);
      if (points.length) map.fit(points, {maxZoom: 1.6, padding: 48});
    }
  }

  function filter(change = {}) {
    if (preparing || session.current.location.page !== 'graces') return;
    session.remember({term: search.value, area: area.value, ...change, scrollTop: 0, focusId: undefined});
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
  async function act(action, id) {
    if (action === 'manage-graces') {
      batch.hidden = !batch.hidden;
      const control = page.querySelector('[data-action="manage-graces"]');
      control.setAttribute('aria-expanded', String(!batch.hidden));
      control.textContent = batch.hidden ? '批量点亮' : '收起操作';
      return;
    }
    if (action === 'reset-area') {
      search.value = '';
      layer = 'all';
      region(layer);
      session.remember({layer});
      return filter({walkable: false, overland: false});
    }
    if (action === 'served') return filter({walkable: !session.current.view.walkable, overland: false});
    if (action === 'overland') return filter({overland: !session.current.view.overland, walkable: false});
    if (action === 'locate' || action === 'lit') {
      if (action === 'lit') report((await progress.change('grace', id)).status);
      if (session.current.location.page !== 'graces') return;
      session.remember({focusId: id});
      const g = byId.get(id);
      if (g.position && action === 'locate') await locate(g);
      map.highlight(id);
    } else if (action === 'undo-graces') report((await progress.undo('graces')).status);
    else if (['select', 'clear', 'invert'].includes(action)) {
      // Freeze the entire visible query before the first asynchronous write.
      // 写入前固定本次筛选的全部编号，包含未滚动到的行。
      const ids = rows.map(row => row.id);
      report((await progress.markGraces(ids, action)).status);
    }
    if (action !== 'locate') return updateMarks();
  }
  function searchTerm() {
    page.scrollTop = 0;
    return filter();
  }
  const selectable = id => !list.inert && rows.some(row => row.id === id);
  return {show, act, syncMap, updateMarks, hint, selection, searchTerm, regionFor, invalidate, selectable};
}

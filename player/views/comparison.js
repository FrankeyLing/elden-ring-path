import {academyKey, entranceFor, gapApproach, passagePrompt} from '../platform/passages.js';
import {trailView} from './geometry.js?well148_1_1';
import {actions, button, node} from './elements.js?route148_1';

const locations = new WeakMap();
const summaries = new WeakMap();

function indicate(control, selected) {
  const {caption, label} = locations.get(control);
  control.textContent = selected ? '返回' : caption;
  control.setAttribute('aria-label', selected ? '返回行程地图' : label);
  control.setAttribute('aria-pressed', String(selected));
}

function locator(place, caption = '定位', trail) {
  if (!place.position) return;
  const control = button('', 'waypoint', place.id);
  const label = trail ? caption : '在地图上定位「' + place.name + '」';
  locations.set(control, {place, caption, label, trail});
  indicate(control, false);
  return control;
}

// Previewing a landmark changes only the map. History keeps the original route and camera.
// 查看途经地点时只切换地图，浏览记录保留原行程和原视野。
export function waypointPreview({page, map, setPlane, readTrail, world}) {
  let active, saved, profile, sequence = 0;
  function clear(restore = true) {
    sequence++;
    if (active) indicate(active, false);
    profile?.reset();
    profile = undefined;
    if (restore && saved && saved.view.plane === map.camera()?.plane) saved.restore();
    active = saved = undefined;
  }
  // A profile and a waypoint share one overview, even when the next step changes planes.
  // 曲线与途经点共用同一份全程视野，跨位面选步后也可以返回。
  async function inspect(control, layer, show) {
    const task = ++sequence;
    const original = saved ?? map.bookmark();
    await setPlane(show ? layer : original.view.plane);
    if (task !== sequence || !page.contains(control.box)) return;
    if (!show) return clear();
    if (profile !== control) clear(false);
    saved = original;
    profile = control;
    show();
  }

  function showGaps(block, {pins, lines, passages}) {
    summaries.get(block)?.(passages?.size ?? 0);
    // Rows follow the itinerary, including legs without a map marker.
    // 列表按行程排列，没有地图标记的路段也保留原来的行号。
    const rows = block.querySelector('ol').children;
    for (const [index, passage] of passages ?? []) {
      const row = rows[index];
      if (row?.dataset.leg !== String(index)) continue;
      const [before, after] = row.querySelectorAll('.trail-note');
      const {from, to} = passage.steps[0].leg;
      if (before) before.textContent = from + ' → ' + to + ' · 步行约 ' + Math.round(passage.elevation.meters) + ' 米';
      if (after) after.hidden = true;
    }
    for (const pin of pins) {
      if (!pin.gap) continue;
      const row = rows[pin.gap.index];
      if (!row || row.dataset.leg !== String(pin.gap.index)) continue;
      let control = row.querySelector('.gap-preview');
      const current = locations.get(control);
      if (current?.pin === pin && current.lines === lines) continue;
      if (!control) {
        control = button('', 'waypoint', pin.id, 'gap-preview');
        row.append(control);
      }
      locations.set(control, {pin, lines, caption: '放大这段虚线', label: '放大第 ' + pin.count + ' 段虚线'});
      indicate(control, control === active);
    }
  }
  async function toggle(control) {
    const target = locations.get(control);
    if (!target || !page.contains(control)) return;
    const layer = target.pin?.layer ?? target.place.position.layer;
    const task = ++sequence;
    const original = saved ?? map.bookmark();
    const returning = control === active;
    let approach;
    if (target.trail && !returning) {
      const route = await readTrail(target.place.id, target.trail);
      if (task !== sequence || !page.contains(control)) return;
      approach = trailView(target.place, target.trail, route);
    }
    await setPlane(returning ? original.view.plane : layer);
    if (task !== sequence || !page.contains(control)) return;
    clear(false);
    if (returning) return original.restore();
    saved = original;
    active = control;
    indicate(active, true);
    if (target.pin) {
      // Fit the very same line as the overview. Keep its approaches visible for orientation.
      // 直接用总览的虚线两端取景，保留附近的实线供玩家辨认方向。
      const {gap, id} = target.pin;
      const end = {id: 'waypoint:' + id, kind: 'end', label: gap.end, point: gap.line.points[1]};
      map.setLines(target.lines.filter(line => line.layer === layer));
      map.setPins([target.pin, end]);
      map.highlight(id);
      map.fit(gap.line.points, {padding: 68, maxZoom: 42});
      return;
    }
    const {id, name, position} = target.place;
    const pin = 'waypoint:' + id;
    // A preview must use its own terrain until the original map bookmark is restored.
    // 预览时按定位点选择地形，退出后由地图书签恢复原来的图层。
    map.setRelief({grace: id, world: world()});
    if (approach) {
      const lines = approach.lines.filter(line => line.layer === layer);
      map.setLines(lines);
      map.setPins([
        {id: pin, kind: 'start', label: name, point: position.point},
        {id: pin + ':end', kind: 'end', label: target.trail.landmark, point: approach.position.point},
      ]);
      map.fit([position.point, ...lines.flatMap(line => line.points)], {padding: 58, maxZoom: 8});
      return;
    }
    const kind = target.place.kind === 'grace' ? 'grace' : 'landmark';
    map.setLines([]);
    map.setPins([{id: pin, label: name, kind, point: position.point}]);
    map.highlight(pin);
    map.focus(position.point, 1.8);
  }
  return {toggle, clear, showGaps, inspect, selectStep: i => profile?.select(i), camera: () => saved?.view ?? map.camera(), locating: () => !!saved};
}

const reasons = {
  'unlit-arrival': '请确认落点赐福已点亮',
  'unlit-departure': '请确认出发赐福已点亮',
  'departure': '尚未核实此处可传送出发',
  'arrival': '尚未核实此处可传送落地',
  'condition': '请确认游戏当前允许传送',
  'terrain': '请先核对当地地形',
  'seal': '请先核对当地封印',
  waygate: '需在途中使用传送门，详见当地攻略',
  'missing-approach': '缺少完整前段，可以改看当地攻略',
  'no-transfer': '未找到可用传送',
  same: '已在当地出发赐福',
  rules: '当前资料缺少传送规则',
  budget: '尚未算完，请重试',
};

function change(section, planes) {
  const from = planes[section.from.layer], to = planes[section.to.layer];
  if (from && to && from !== to) return from + ' → ' + to + ' · ' + section.action;
  if (section.kind === 'travel') return section.action;
}

// Split only directed changes before the pickup. Count repeated crossings separately.
// 仅比较到达当地赐福前的有向换层。即使经过同一处多次，也逐次匹配。
function differences(answers, planes) {
  const notices = mode => (answers[mode].path?.sections ?? []).slice(0, -1).flatMap(section => {
    const text = change(section, planes);
    const {routeId, direction} = section.ref;
    return text ? [{routeId, direction, text}] : [];
  });
  const walk = [], travel = notices('travel'), common = [];
  for (const crossing of notices('walk')) {
    const i = travel.findIndex(v => v.routeId === crossing.routeId && v.direction === crossing.direction);
    if (i < 0) walk.push(crossing);
    else common.push(...travel.splice(i, 1));
  }
  return {walk, travel, common};
}

function preparation(plan, common, {steps, opened, planes, keys}) {
  const {trace, section} = plan.parts.at(-1);
  const list = node('ol', '', 'passages');
  const extra = node('ol', '', 'passages');
  for (const item of common) list.append(node('li', item.text));

  // walkView already matched each crossing to its receipt and resolved permanent gates with gateFor.
  // walkView 已按路段把衔接步骤对应到凭据，并用 gateFor 识别可记录的机关。
  const gaps = trace?.receipt.gaps ?? [];
  for (const step of steps) {
    const gap = gaps[step.part];
    if (!step.crossing || step.routeId !== trace?.id || !gap) continue;
    const done = opened(step.gate);
    const location = trace.receipt.crossMap ? step.title : step.label || step.title;
    const text = step.gate ? step.gate.label + (done ? '已打开' : '') : location;
    const compact = gaps.length > 4 && !gap.mechanism && ['native_transfer', 'stone_steps'].includes(gap.reason);
    (compact ? extra : list).append(node('li', text, done ? 'confirmed' : ''));
  }
  const from = planes[section.from.layer], to = planes[section.to.layer];
  const shift = from && to && from !== to;
  if (!list.childElementCount && !extra.childElementCount && !shift && !keys) return;
  const both = plan.answers.walk.path && plan.answers.travel.path;
  const block = node('div', '', 'preparation');
  const heading = node('div', both ? '两条路都经过' : '沿途必经', 'line');
  if (keys) heading.append(keys);
  block.append(heading);
  if (shift) block.append(node('span', '末段换层 · ' + from + ' → ' + to));
  if (list.childElementCount) block.append(list);
  if (extra.childElementCount) {
    const details = node('details');
    details.append(node('summary', '查看 ' + extra.childElementCount + ' 处落脚点和台阶'), extra);
    block.append(details);
  }
  return block;
}

function option(mode, label, plan, notices) {
  const result = plan.answers[mode];
  const card = button('', 'mode', mode, 'option');
  card.setAttribute('aria-pressed', String(plan.mode === mode));
  card.disabled = result.state !== 'available';
  card.append(node('strong', label));
  if (card.disabled) {
    const waiting = result.reason === 'missing-approach' && ['terrain', 'locked'].includes(plan.access?.state);
    const guided = mode === 'walk' && plan.access?.waypoints?.some(p => p.directions || p.walk);
    const detour = guided && plan.access.state === 'locked';
    const permission = mode === 'travel' && plan.confirm && !plan.confirm.missing.length;
    card.append(node('small', detour ? '可按上方指引绕行' : guided ? '下方有分段走法' : permission ? '请确认游戏当前允许传送' :
      waiting ? '请先确认沿途通行条件' :
      result.reason === 'missing-approach' && plan.access?.legs?.length ? '取物段含未核实的通行点' :
      reasons[result.reason] ?? '暂时无法连接'));
    return card;
  }
  for (const {text} of notices) card.append(node('small', text));
  if (!notices.length) {
    const local = result.path.sections.at(-1).from;
    if (local.name && local.nodeId !== plan.origin.id) card.append(node('small', '经「' + local.name + '」'));
  }
  const {sections, walkingMeters, transfers} = result.path;
  const last = sections.at(-1);
  const measured = plan.pickupMeters != null && last.ref?.sectionId === 'pickup' &&
    last.ref.routeId === plan.parts.at(-1).trace?.id;
  const meters = measured ? Math.round(walkingMeters - last.walkingMeters + plan.pickupMeters) : walkingMeters;
  const cost = node('span', '', 'cost');
  cost.append(node('span', '步行 ' + meters + ' 米'), node('span', '传送 ' + transfers + ' 次'));
  card.append(cost);
  return card;
}

export const terrainLabels = {intact: '陨石坑未出现', crater: '陨石坑已出现'};
export const craterHint = '击败「碎星」拉塔恩后，雾林南侧会出现陨石坑。请按本周目看到的地形选路。';

// A mixed route can require a terrain choice without a measured total.
// 混合行程有时只能确认适用地形，无法计算完整里程。
export function terrainChoices(costs, tail = 0) {
  const choices = [];
  for (const [key, label] of Object.entries(terrainLabels)) {
    const meters = costs[key];
    if (meters !== undefined) choices.push([key, meters === null ? label : label + ' · ' + (meters + tail) + ' 米']);
  }
  return choices;
}

export function prerequisites(page, access, tail = 0) {
  if (access?.state === 'locked' && access.waypoints)
    page.append(node('strong', '另一条路线 · 通行条件'));
  if (access?.state === 'terrain') {
    const options = actions(...terrainChoices(access.costs, tail).map(([key, label]) => button(label, 'world', key)));
    if (access.guided)
      page.append(node('p', '请选择地形查看分段走法。部分路段有文字指引，全程距离未知。', 'secondary'));
    const both = options.childElementCount === 2;
    page.append(node('p', both ? craterHint : '这条路线适用于下方标出的地形。' + craterHint, 'callout'), options);
  }
  for (const gate of access?.gates ?? []) {
    const {text, action} = passagePrompt(gate);
    if (gate.warning) page.append(node('p', gate.warning, 'callout warn'));
    if (!gate.warning || gate.leg) page.append(node('p', gate.leg ? gate.leg + ' · ' + text : text, 'secondary'));
    page.append(button(action, 'seal', gate.id, gate.open ? 'link' : 'primary'));
  }
}

function permission(allowed, pending) {
  const label = pending ? '只确认当前允许传送' : '游戏当前允许传送';
  const control = button(allowed ? '本次允许传送 · 取消' : label, 'availability');
  control.setAttribute('aria-pressed', String(allowed));
  return control;
}

function confirmTravel(parent, {from, to, missing, allowed, before = 0, after = 0}, pickupMeters) {
  const names = [from, to].filter(g => missing.includes(g.id)).map(g => '「' + g.name + '」');
  const scope = names.length === 2 ? '两端' : names[0];
  const label = scope ? '确认' + scope + '已点亮' + (allowed ? '' : '并允许传送') : '确认游戏当前允许传送';
  const info = node('div', '', 'travel-confirm');
  const start = before ? '步行 ' + before + ' 米至「' + from.name + '」，' : '';
  const remaining = after + (pickupMeters ?? 0);
  const end = remaining ? '，再走 ' + remaining + ' 米' : '';
  info.append(node('div', start + '传送至「' + to.name + '」' + end, 'travel-preview'));
  if (names.length) info.append(node('small', '确认后会把' + names.join('和') + '登记为本周目已点亮。'));
  else {
    const meters = before + remaining;
    info.append(node('small', '本周目已点亮 · ' + (meters ? '步行 ' + meters + ' 米 · 传送 1 次' : '可直接传送')));
  }
  const authorize = !names.length && pickupMeters != null;
  info.append(button(label, authorize ? 'availability' : 'confirm-travel', null, 'primary'));
  parent.append(info);
}

export function graceTravel(page, travel) {
  if (!travel) return;
  const block = node('section', '', 'grace-travel');
  block.dataset.travel = travel.state;
  block.append(node('strong', '快速旅行'));
  if (travel.state === 'available') {
    for (const {kind, from, to, meters} of travel.steps) {
      const jump = kind === 'travel';
      const leg = node('div', '', jump ? 'transfer-leg' : 'walking-leg');
      const text = node('div', '从「');
      text.append(node('span', from.name, 'waypoint-name'), jump ? '」传送至「' : '」步行至「',
        node('span', to.name, 'waypoint-name'), jump ? '」' : '」 · ' + meters + ' 米');
      leg.append(text);
      const controls = actions();
      if (!jump) {
        const walk = button('查看这段步行', 'travel-walk');
        walk.dataset.from = from.id;
        walk.dataset.to = to.id;
        controls.append(walk);
      }
      for (const control of [locator(from, '定位出发地'), locator(to, jump ? '定位落点' : '定位终点')]) {
        if (control) controls.append(control);
      }
      if (controls.childElementCount) leg.append(controls);
      block.append(leg);
    }
    block.append(permission(true));
  } else if (travel.confirm) {
    confirmTravel(block, travel.confirm);
    if (travel.confirm.allowed) block.append(permission(true));
  } else {
    block.append(node('small', reasons[travel.reason ?? travel.state] ?? '未找到可用传送'));
  }
  page.append(block);
}

// Keep the route text intact in storage. Break long directions only at sentence boundaries.
// 路线数据保留原文，手册只在句末为长段走法换行。
export function readingLines(text) {
  if (text.length <= 140) return text;
  const lines = [];
  for (const sentence of text.split(/(?<=[。！？])/u)) {
    const previous = lines.at(-1);
    if (previous && previous.length + sentence.length <= 76) lines[lines.length - 1] += sentence;
    else lines.push(sentence);
  }
  return lines.join('\n');
}

export function mechanism(block, rule, progress, blocked = false) {
  const {text, action, blocked: reason, receipt} = passagePrompt({id: rule.flag, open: rule.active});
  if (rule.active) block.append(node('p', blocked ? reason : text, 'passage-condition'));
  // A receipt directly confirms the switch. Undo the receipt instead of writing a conflicting mark.
  // 领取记录可以直接确认机关状态。玩家须从领取处撤销，以免两种记录冲突。
  if (progress.value('claim', rule.claim)) block.append(node('p', receipt, 'trail-note'));
  else block.append(button(action, 'mechanism', rule.flag, 'link'));
}

function waypoints(page, points, crossing, progress) {
  const block = node('section', '', 'waypoints');
  // A waypoint describes the leg leaving it. The last waypoint is only the arrival.
  // 每个途经点描述从该处出发的路段，终点没有下一段。
  const legs = points.slice(0, -1);
  const missing = legs.filter(point => !point.directions && !point.walk).length;
  const complete = missing === 0;
  const conditions = [...new Set(points.flatMap(point => point.requires ?? []))];
  block.append(node('strong', complete ? '沿途走法 · 不用传送' : '途经地点参考'));
  if (missing < legs.length) {
    const walks = legs.filter(point => point.walk).length;
    const mixed = legs.filter(point => point.trails).length;
    const instructions = legs.filter(point => point.directions && !point.trails).length;
    const summary = node('small', '', 'passage-summary');
    const key = node('div', '', 'passage-key');
    if (walks || mixed) key.append(node('span', '沿金色实线走', 'passage-walk'));
    const legend = node('span', '点编号看走法，虚线仅示方向', 'passage-text');
    if (instructions || mixed) key.append(legend);
    function describe(surveyed) {
      const partial = mixed - surveyed;
      summary.textContent = [walks && walks + ' 段可跟线走', surveyed && surveyed + ' 段可逐步查看',
        partial && partial + ' 段有实线和文字路标', instructions && instructions + ' 段按文字走',
        missing && missing + ' 段缺少走法'].filter(Boolean).join(' · ');
      legend.hidden = !partial && !instructions;
    }
    describe(0);
    if (mixed) summaries.set(block, describe);
    block.append(summary, key);
    if (!page.querySelector('.profile-slot')) block.append(node('div', '', 'profile-slot'));
    for (const condition of conditions) block.append(node('p', condition, 'passage-condition'));
    const switches = new Map();
    for (const point of legs) if (point.switch) switches.set(point.switch.flag, point.switch);
    for (const rule of switches.values()) mechanism(block, rule, progress);
    block.append(node('small', crossing + (complete ? '按顺序前往下列地点。' : '标有「走法未核实」的路段可能无法通行。') +
        (walks ? '点“查看这段步行”可展开逐步指引。' : '')));
  } else block.append(node('small', crossing + '沿途只有地点记录，尚未核实能否按这个方向通行。'));
  const list = node('ol');
  let number = 0;
  for (const [index, point] of points.entries()) {
    const row = node('li');
    row.dataset.leg = String(index);
    const role = index === 0 ? '出发' : index === points.length - 1 ? '到达' : '途经';
    row.append(node('span', role, 'waypoint-role'), node('span', point.name, 'waypoint-name'));
    const control = locator(point);
    if (control) row.append(control);
    if (index < legs.length && !point.walk && !point.directions) {
      const next = points[index + 1];
      const approach = gapApproach(point.id, next.id);
      const warning = '前往「' + next.name + '」的走法未核实。';
      row.append(node('small', warning + (approach?.text ?? ''), 'unverified'));
      if (approach && point.position) {
        const preview = locator(point, '查看实线 · ' + approach.trail.landmark, approach.trail);
        preview.className = 'approach-preview';
        row.append(preview);
      }
    }
    if (point.directions) {
      const {before, after} = point.trails ?? {};
      if (before) row.append(node('small', '实线到' + before.landmark + '。', 'trail-note'));
      const text = node('p', readingLines(point.directions), 'directions');
      text.dataset.number = String(++number);
      row.tabIndex = -1;
      row.append(text);
      if (after) row.append(node('small', '从' + after.landmark + '沿实线走到' + points[index + 1].name + '。', 'trail-note'));
    }
    if (point.walk) {
      const walk = button('查看这段步行', 'travel-walk');
      walk.dataset.from = point.id;
      walk.dataset.to = point.walk;
      row.append(walk);
    }
    list.append(row);
  }
  block.append(list);
  page.append(block);
}

export function entranceNote(note, graces) {
  const box = node('div', '', 'callout');
  box.append(node('strong', note.title), note.text);
  const place = graces?.get(note.start);
  if (place?.position) {
    if (note.trail) box.append(locator(place, '查看路线 · ' + note.trail.landmark, note.trail));
    box.append(locator(place, '定位「' + place.name + '」'));
  }
  return box;
}

function academyRoute(stages, graces) {
  const box = node('section', '', 'grace-travel');
  const leaving = stages[0].inside;
  box.append(node('strong', '学院封印 · 需要传送'),
    node('small', '带上结晶森林西南侧的学院辉石钥匙。在自己的世界结束联机和匹配，下马站直后选择「调查封印」。'));
  if (!leaving) {
    const key = button('查看入校钥匙的位置', 'item', academyKey.item, 'link');
    key.dataset.source = academyKey.source;
    box.append(key);
  }
  for (const [index, stage] of stages.entries()) {
    const {id, name, from, to, inside, conditional, guided, meters} = stage;
    const row = node('div', '', inside ? 'walking-leg' : 'transfer-leg');
    const controls = actions(locator(graces.get(id), '定位' + name));
    if (from !== to) controls.prepend(button('查看这段路线', 'passage-leg', index));
    if (inside) {
      row.append(node('span', leaving ? '出校前 · 学院正门口' : '入校后 · 学院正门口', 'waypoint-name'));
    } else {
      const direction = leaving ? '从' + name + '出校' : '从' + name + '入校';
      const hint = conditional ? '须核对通行条件' : guided ? '分段指引' :
        meters !== undefined ? '校外步行 ' + meters + ' 米' : leaving ? '终点' : '起点';
      row.append(node('span', direction + ' · ' + hint, 'waypoint-name'),
        node('small', leaving ? stage.leave : stage.enter));
    }
    row.append(controls);
    box.append(row);
  }
  return box;
}

export function coverage(page, access, from, to, {crossing = '', transfer = false, graces, progress} = {}) {
  if (access?.otherCapital) {
    page.append(node('p', '所选地点与本周目记录的王城阶段不符。请核对王城化灰进度。', 'callout warn'),
      button('本周目', 'cycle'));
    return;
  }
  if (access?.blockedBy) mechanism(page, access.blockedBy, progress, true);
  else if (access?.waypoints?.length) waypoints(page, access.waypoints, crossing, progress);
  else if (access?.passage && graces) page.append(academyRoute(access.passage, graces));
  else {
    const note = graces && entranceFor(to.id, {
      from: from.id, isolated: Boolean(access?.isolated), opened: progress?.opened(),
    });
    if (note) {
      page.append(entranceNote(note, graces));
      return;
    }
    const missing = access?.isolated ? '尚未收录通往「' + to.name + '」的步行路段。' :
      '暂未收录从「' + from.name + '」步行到「' + to.name + '」的完整路线。';
    page.append(node('p', crossing + missing, transfer ? 'callout warn alternate' : 'callout warn'));
  }
}

export function approaches(page, plan, context) {
  const {walk, travel, common} = differences(plan.answers, context.planes);
  const shared = preparation(plan, common, context);
  const local = plan.parts.at(-1).origin;
  if (plan.confirm) confirmTravel(page, plan.confirm, context.pickupMeters);
  if (shared) page.append(shared);
  const group = node('div', '', 'comparison');
  group.append(option('walk', '全程步行', plan, walk), option('travel', '快速旅行', plan, travel));
  page.append(group);
  const controls = actions();
  if (!plan.confirm || plan.confirm.missing.length) controls.append(permission(plan.available, !!plan.confirm));
  controls.append(button('当地攻略', 'mode', 'local'));
  page.append(controls);
  if (plan.access?.state === 'blocked') {
    const layers = [plan.origin, local].map(g => context.planes[g.position?.layer]);
    const crossing = layers.every(Boolean) && layers[0] !== layers[1] ? layers.join(' → ') + ' · ' : '';
    coverage(page, plan.access, plan.origin, local, {crossing, progress: context.progress, transfer: plan.answers.travel.state === 'available'});
    page.append(button('查看能步行到此处的起点', 'walking-origins', null, 'link'));
  }
}

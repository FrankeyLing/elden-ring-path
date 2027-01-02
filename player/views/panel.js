import {bearing} from '../map/marks.js';
import {beluratStairs, confirmedGate, routeGrant, tripChecks} from '../platform/passages.js';
import {actions, button, itinerary, node, planes, row, title, itemChoice} from './elements.js?route148_1';
export * from './elements.js?route148_1';
import {nextButton, todo} from './continuation.js?well148_1_1';
import {sharePanel, sharedNotice} from './share.js?route148_1';
import {consequences, departure, prepare, receipt, showDeparture, taskPanel} from './methods.js?route148_1';
import {guidance, profile} from './landmarks.js';
import {elevation} from './elevation.js?route148_1';
import {approaches, coverage, graceTravel, mechanism, prerequisites, terrainLabels, craterHint} from './comparison.js?guide148_1_3';

const kinds = {weapon: '武器', armor: '防具', accessory: '护符', item: '物品', spell: '魔法与祷告',
  ash_of_war: '战灰', grace: '赐福'};

function departureLabel(origin) {
  const name = origin.name.includes('「') ? origin.name : '「' + origin.name + '」';
  return '从' + name + '出发' + (origin.itemName ? ' · ' + origin.itemName : '');
}

export function explore(page, routes, origin) {
  if (origin?.site) {
    page.replaceChildren(...title(origin.name, origin.itemName ? '起点 · ' + origin.itemName : '从取物点出发', '请在地图上选一处赐福，或搜索想去的取物地点。'),
      button('取消起点', 'reset-origin', null, 'link'));
  } else if (origin) {
    page.replaceChildren(itinerary(origin, null, {edit: button('换起点', 'graces')}),
      button('取消起点', 'reset-origin', null, 'link'));
  } else {
    page.replaceChildren(...title('从哪里出发？', '交界地  /  探索', '搜索想拿到的物品，或先在地图上选一处赐福。'),
      actions(button('选择起点', 'graces', null, 'primary'), button('赐福间步行', 'walks')));
  }
  page.append(node('h2', '常用查找'));
  for (const item of ['锻造石【４】', '黄金种子', '石剑钥匙']) page.append(row(item, '查地点 ›', '', 'query', item));
  const featured = node('details');
  featured.append(node('summary', '精选路线'));
  for (const {name, id} of routes) featured.append(row(name, '查看 ›', '', 'featured', id));
  page.append(featured, button('比较开局装备', 'classes', null, 'link'));
}

function startButton(id, grace) {
  return button('设为起点', grace ? 'origin' : 'from-site', id, 'primary');
}

function endpointButtons(id, arrival, grace = false) {
  const options = actions(startButton(id, grace),
    button('设为终点', 'set-end', id));
  options.classList.add('endpoint-buttons');
  if (arrival) options.prepend(node('small', '设为起点后前往「' + arrival.name + '」'));
  return options;
}

export function grace(page, detail, origin, hint, progress, graces, arrival) {
  const {item, approach} = detail;
  const mark = button(progress.value('grace', item.id) ? '取消点亮' : '登记为已点亮', 'toggle-grace', item.id, 'link');
  if (!origin) {
    page.replaceChildren(...title(item.name, hint(item) + '  /  赐福', item.en));
    if (item.position) {
      page.append(endpointButtons(item.id, arrival, true));
      if (detail.connected) page.append(button('步行到其他赐福', 'depart', item.id, 'link'));
    } else page.append(node('p', '这处赐福尚无可靠的地图位置。'));
  } else {
    page.replaceChildren(itinerary(origin, item, {edit: button('换起点', 'graces'), note: hint(item)}));
    if (arrival) page.append(endpointButtons(item.id, arrival, true));
    if (approach?.legs?.length || (approach?.preview?.length && !approach.waypoints))
      page.append(node('div', '', 'profile-slot'));
    if (approach?.state === 'locked') {
      if (approach.waypoints) coverage(page, approach, origin, item, {progress});
      prerequisites(page, approach);
    } else if (approach?.state === 'terrain' && approach.guided) {
      prerequisites(page, approach);
    } else if (approach?.state === 'available' || approach?.state === 'terrain') {
      const label = approach.state === 'terrain' ? '确认地形并查看步行路线' :
        '步行到这里 · ' + approach.meters + ' 米';
      const checks = approach.gates?.filter(gate => tripChecks.has(gate.id));
      if (checks?.length) prerequisites(page, {gates: checks});
      page.append(actions(button(label, 'destination', item.id, 'primary')));
    } else if (approach?.state !== 'blocked') {
      const info = origin.id === item.id ? '这里就是起点，可以直接选附近的物品。' :
        !item.position ? '这处赐福尚无可靠的地图位置。' :
        approach?.state === 'budget' ? '步行路线尚未算完。' :
        '尚未收录步行路线。';
      page.append(node('p', info, 'secondary'));
    }
    if (approach?.state === 'blocked') {
      coverage(page, approach, origin, item, {progress, graces, transfer: detail.travel?.state === 'available'});
      if (approach.departures > 0)
        page.append(button('查看可步行的终点 · ' + approach.departures + ' 处', 'reachable', null, 'link'));
    }
    graceTravel(page, detail.travel);
  }
  page.append(mark);
}

export function results(page, response, hint, origin, places = []) {
  const {text, total, rows, offset} = response;
  const counts = [total && '共 ' + total + ' 项', places.length && '地标 ' + places.length + ' 处'];
  page.replaceChildren(...title(text, '搜索结果', counts.filter(Boolean).join(' · ') ||
    '没有找到匹配项，可以试试物品名、地名或英文别名。'));
  if (origin?.site) page.prepend(node('p', departureLabel(origin), 'callout'));
  else if (origin) page.prepend(itinerary(origin, null, {edit: button('换起点', 'graces')}));
  const placeRow = site => row(site.name, '地图定位 ›', planes[site.layer] + ' · ' + site.en, 'landmark', site.row);
  for (const site of places) if (site.exact) page.append(placeRow(site));
  for (const {entry, field, label, form} of rows) {
    const info = entry.kind === 'grace' ? [hint(entry)] :
      form ? [form.en] : [entry.en, field === 'alias' ? '别名 · ' + label : ''];
    const kind = origin && entry.kind === 'grace' && entry.position ? '选作终点 ›' : kinds[entry.kind];
    page.append(itemChoice({entry, form}, field === 'category' ? label : kind, info.filter(Boolean).join(' · ')));
  }
  for (const site of places) if (!site.exact) page.append(placeRow(site));
  const turns = [];
  if (offset) turns.push(button('上一页', 'offset', Math.max(0, offset - 30)));
  if (total > offset + rows.length) turns.push(button('下一页', 'offset', offset + rows.length));
  if (turns.length) page.append(actions(...turns));
}

export function locations(page, result, context) {
  const {view, progress} = context;
  const preview = view.previewId;
  const {item, choices, tasks, total, offset, departure} = result;
  if (departure) {
    const selected = choices.find(c => c.site.siteId === preview);
    page.replaceChildren(itinerary(departure, item, {
      edit: button('取消起点', 'drop-origin'),
      note: selected?.site.name ?? (total ? '选定领取地点后查看走法' : item.en),
    }));
  } else page.replaceChildren(...title(item.name, kinds[item.kind], item.en));
  if (result.forms?.length > 1) {
    const label = node('label', '实际奖励', 'selection variant');
    const select = node('select');
    select.dataset.field = 'form';
    select.add(new Option('全部款式与等级', ''));
    for (const {name} of result.forms) select.add(new Option(name, name, false, name === result.form));
    label.append(select);
    page.append(label);
  }
  if (result.mismatch) page.append(node('p', '原地点提供的是「' + result.mismatch +
    '」。下方只列出「' + item.name + '」的取法。', 'callout warn'));
  else if (result.state === 'withdrawn') page.append(node('p', '原地点已撤回，请重新选择。', 'callout warn'));
  else if (result.state === 'missing' && choices.length) page.append(node('p', '旧地点无法还原，请重新选择。', 'callout warn'));
  todo(page, item, progress);
  collection(page, result, progress);
  const first = task => task.sourceId === result.selectedTask || task.method === '制作';
  for (const task of tasks) if (first(task)) taskPanel(page, item, task, context);
  if (result.count) {
    const buttons = actions();
    if (!departure) buttons.append(button(result.from ? '起点 · ' + result.from.name : '选择起点', 'graces'));
    buttons.classList.add('filter');
    const filters = [['unclaimed', '未登记'], ['guided', departure ? '当地有指引' : '完整指引']];
    if (result.from) filters.push(['origins', '仅从此处出发']);
    for (const [id, name] of filters) {
      const control = button(name, 'filter', id);
      control.setAttribute('aria-pressed', String(!!view[id]));
      buttons.append(control);
    }
    page.append(buttons);
    if (!total) {
      const recover = filters.filter(([id]) => view[id] && result.recovered?.[id]);
      page.append(node('p', '按当前筛选没有找到领取地点。'));
      for (const [id, name] of recover) page.append(button('取消“' + name + '”可找回 ' +
        result.recovered[id] + ' 处', 'filter', id, 'link'));
      if (!recover.length) page.append(button('清除地点筛选', 'filter', 'all'));
    }
  }
  if (total) page.append(node('h2', (item.sequence ? '取得与恢复' : '选择领取地点') + ' · ' + total));
  if (total > choices.length) {
    const order = departure ? '按当地赐福到领取地点的距离排列。' : result.from ? '按全程步行距离排列。' : '按当地路程排列。';
    const range = context.keepGuide ? '地图保留原行程，点选地点即可预览。' :
      '地图标出本页第 ' + (offset + 1) + ' 至 ' + (offset + choices.length) + ' 处，';
    page.append(node('p', range + order, 'secondary'));
  } else if (departure && total) page.append(node('p', '当地里程从各处赐福算起。', 'secondary'));
  for (const {target, site, title, origin, method, approach, hint, recordId, form, alternatives, terrain} of choices) {
    const stage = item.sequence?.findIndex(step => step.source === target.sourceId);
    const meters = site.access.meters;
    const prefix = approach ? '前段 ' + approach.meters + ' 米' +
      (approach.transfers ? '，传送 ' + approach.transfers + ' 次' : '') : result.from ? '前段待核对' : null;
    const distance = approach ? (approach.meters + meters) + ' 米' : '当地 ' + meters + ' 米';
    const used = site.mausoleumId && progress.value('mausoleum', recordId);
    const mark = used ? '本周目已使用 · ' + progress.name(used) : recordId && progress.value('claim', recordId) ? '已领取' : '';
    const side = origin.position?.layer === site.position.layer ?
      bearing(origin.position.point, site.position.point) : '';
    const from = (departure || terrain || result.from ? '当地赐福 · ' + origin.name : origin.name + '出发') +
      (side && !site.name.includes(side) ? '，目标在赐福' + side : '');
    const scenes = alternatives && '同一地点有 ' + (alternatives.length + 1) + ' 条走法';
    const subtitle = [mark, scenes, form, item.sequence && site.name, hint, prefix, approach && '当地 ' + meters + ' 米', from,
      site.area, method, title].filter(Boolean).join(' · ');
    const name = item.sequence ? stageLabel(item.sequence[stage], stage) : site.name;
    const line = row(name, distance, subtitle, 'preview', site.siteId);
    line.setAttribute('aria-current', String(site.siteId === preview));
    line.setAttribute('aria-keyshortcuts', 'ArrowRight');
    page.append(line);
    if (site.siteId !== preview) continue;
    if (site.access.level !== 'recorded') page.append(endpointButtons(preview, view.arrival));
    const primary = departure ? '查看到这里的走法' : '查看这里的攻略';
    if (terrain || alternatives?.some(alt => alt.terrain)) page.append(node('p', craterHint, 'secondary'));
    page.append(actions(button(terrain ? terrainLabels[terrain] + ' · ' + primary : primary, 'choose', preview, 'primary')));
    for (const alt of alternatives ?? []) {
      const taken = alt.recordId && progress.value('claim', alt.recordId);
      const detail = ['当地赐福 · ' + alt.origin.name, taken && '已领取'].filter(Boolean).join(' · ');
      page.append(row(alt.terrain ? terrainLabels[alt.terrain] + ' · 同一地点的另一条路线' : '同一地点的另一条路线', '当地 ' + alt.site.access.meters + ' 米', detail,
        'choose', alt.site.siteId));
    }
  }
  if (total > 30) {
    const turns = [];
    if (offset > 0) turns.push(button('上一页', 'sites', offset - 30));
    if (offset + 30 < total) turns.push(button('下一页', 'sites', offset + 30));
    page.append(actions(...turns));
  }
  for (const task of tasks) if (!first(task)) taskPanel(page, item, task, context);
}

export function instruction(step, includeHelp = true) {
  const group = node('div', '', 'step');
  group.append(node('h2', step.title), node('p', step.hint));
  if (step.next) group.append(node('p', step.next, step.crossing ? 'callout warn' : 'callout'));
  if (includeHelp && step.lost) {
    const help = node('details');
    help.append(node('summary', '找不到路？'), node('p', step.lost));
    group.append(help);
  }
  return group;
}

function navigateStep(page, steps, active, run) {
  const step = steps[active];
  page.append(node('div', '第 ' + (active + 1) + ' / ' + steps.length + ' 步 · ' + step.level, 'eyebrow'),
    instruction(step, !run));
  const buttons = [button('全部步骤', 'all')];
  if (active) buttons.push(button('上一步', 'step', active - 1));
  if (active + 1 < steps.length) buttons.push(button('下一步', 'step', active + 1, run?.frequency ? '' : 'primary'));
  page.append(actions(...buttons));
}

function stepList(page, steps, start = 0, end = steps.length) {
  for (let i = start; i < end; i++) {
    const step = steps[i];
    page.append(row((i + 1) + '  ·  ' + step.title, '查看 ›', step.hint, 'step', i));
  }
}

function pickupRequirement(page, detail) {
  if (detail.requirement) page.append(node('p', detail.requirement, 'callout'));
}

function onwardControls(page, detail, arrival) {
  if (!detail.fromSite || detail.branch) return;
  const {site, item} = detail;
  const links = actions(button('换起点', 'graces'), button('换终点', 'from-site', detail.origin.id));
  if (site?.position && site.access?.level !== 'recorded') {
    if (arrival) page.append(endpointButtons(site.siteId ?? item.id, arrival, !site.siteId));
    else links.prepend(startButton(site.siteId ?? item.id, !site.siteId));
  }
  page.append(links);
}

export function interrupted(page, detail, progress, arrival) {
  const {origin, item, continuation, site, reason} = detail;
  page.replaceChildren(...title(item.name, departureLabel(origin), detail.blockedBy ? '' : reason));
  onwardControls(page, detail, arrival);
  if (detail.blockedBy) coverage(page, detail, origin, item, {progress});
  pickupRequirement(page, detail);
  const local = origin.site.access.origin;
  if (!detail.noReturn && site.id !== local) page.append(button('查询能否返回出发赐福', 'item', local));
  if (continuation) page.append(button('查看终点的当地攻略', 'continue-item'));
  page.append(button('取消起点', 'reset-origin', null, 'link'));
}

export function terrain(page, detail, progress, arrival) {
  page.replaceChildren(...title(detail.item.name, detail.fromSite ? '从取物点出发' : '赐福间步行', departureLabel(detail.origin)));
  onwardControls(page, detail, arrival);
  pickupRequirement(page, detail);
  if (detail.waypoints) coverage(page, detail, detail.origin, detail.item, {progress});
  prerequisites(page, detail);
}

export function march(page, detail, walk, active, choose, arrival) {
  const {origin, item, meters, then, continuation} = detail;
  const {steps} = walk;
  const heading = detail.branch ? '沿路标步行' : detail.fromSite ? '从取物点出发' : '赐福间步行';
  page.replaceChildren(...title(item.name, heading + '  /  ' + (detail.site.area ?? item.area),
    departureLabel(origin) + '  ·  ' + meters + ' 米  ·  ' + steps.length + ' 步'));
  if (active == null) onwardControls(page, detail, arrival);
  if (active == null || active + 1 === steps.length) pickupRequirement(page, detail);
  // Keep the profile and next action in reach on a phone. Warnings stay above the action.
  // 手机上先展示高差曲线和出发操作，风险提示紧邻出发按钮上方。
  if (walk.elevation) page.append(elevation(walk, active, origin.itemName ?? origin.name, item.name, choose));
  if (steps[active]) navigateStep(page, steps, active);
  else {
    const checks = detail.gates ?? [];
    prerequisites(page, {gates: checks.filter(gate => gate.warning || !gate.open)});
    page.append(actions(button('开始引导', 'step', 0, 'primary'), button('查看最后一步', 'step', steps.length - 1)));
    prerequisites(page, {gates: checks.filter(gate => !gate.warning && gate.open)});
  }
  if (active == null || active + 1 === steps.length) {
    if (then && !continuation) page.append(node('p', '原链接中的后续目标无法从这里接上，请重新选择。', 'callout warn'));
    if (continuation) page.append(actions(button('继续查看物品攻略', 'continue-item')));
    if (detail.fromSite && continuation) {
      if (active != null) page.append(endpointButtons(continuation.siteId, arrival));
    } else if (!detail.branch) page.append(actions(button('从这里步行到其他赐福', 'depart', item.id)));
    if (detail.branch) page.append(actions(button('返回整趟行程', 'back')));
  }
  if (active == null) stepList(page, steps);
}

function confirmAt(page, steps, active, run, view) {
  const current = steps[active];
  const here = node('div', '正在查看 · ' + (current.label || current.title), 'eyebrow');
  page.append(here);
  if (run.last >= 0) {
    const last = steps[run.last];
    page.append(button('上次确认 · ' + (last.label || last.title), 'step', run.last, 'link'));
  }
  const graph = profile(steps, active);
  if (graph) {
    graph.view.dataset.anchor = steps[graph.end].anchor;
    graph.view.open = active <= graph.end && view.folded !== graph.view.dataset.anchor;
    page.append(graph.view);
  }
  if (run.frequency) {
    const controls = actions();
    if (active !== run.next) controls.append(button('返回当前步', 'step', run.next));
    if (current.anchor && active !== run.last && (run.frequency === 'each' || run.keys.includes(active) || run.resuming && run.next === active))
      controls.append(button('确认已到这里', 'arrive', current.anchor, 'primary'));
    controls.append(button(run.frequency === 'each' ? '改按关键地标' : '改为每一步', 'guide',
      run.frequency === 'each' ? 'landmarks' : 'each'), button('结束引导', 'stop-guide'));
    page.querySelector('.step').after(controls);
  }
  const help = node('details');
  help.append(node('summary', '我走错了'));
  const before = run.keys.filter(i => i < active).at(-1) ?? 0;
  const after = run.keys.find(i => i > active);
  for (const i of [before, after]) {
    if (i == null || i === active) continue;
    const mark = steps[i];
    help.append(row(mark.label || mark.title, mark.level, '查看经过此处的走法', 'step', i));
  }
  help.append(node('p', current.lost || '请在地图上核对起点与入口，按原方向重新接入。'));
  page.append(help);
}

function startGuide(page, steps, run) {
  if (run.next == null) return;
  const selector = node('details', '', 'start-guide');
  selector.append(node('summary', run.resuming || run.last >= 0 ? '接着走' : '开始引导'),
    node('p', '选择何时确认到达。可以随时翻看其他步骤。', 'secondary'),
    actions(button('按关键地标', 'guide', 'landmarks', 'primary'), button('每一步', 'guide', 'each')));
  page.append(selector, actions(button('预览第一步', 'step', 0), button('查看最后一步', 'step', steps.length - 1)));
  const keyPoints = node('details', '', 'landmarks');
  keyPoints.open = run.keys.length <= 6;
  keyPoints.append(node('summary', '沿途地标 · ' + run.keys.length + ' 处'));
  let start = 0;
  for (const i of run.keys) {
    const {label, title, level} = steps[i];
    keyPoints.append(row(label || title, '第 ' + (i + 1) + ' 步', [level, title !== label && title].filter(Boolean).join(' · '), 'step', i));
    if (start < i) {
      const first = start;
      const turns = node('details', '', 'turns');
      turns.append(node('summary', '第 ' + (start + 1) + ' 至 ' + (i + 1) + ' 步的走法'));
      turns.addEventListener('toggle', () => {
        if (turns.open && turns.childElementCount === 1) stepList(turns, steps, first, i + 1);
      });
      keyPoints.append(turns);
    }
    start = i + 1;
  }
  page.append(keyPoints);
}

function collection(page, detail, progress, access) {
  const {featured, item, set} = detail;
  if (set) {
    const group = actions();
    group.classList.add('kit');
    let owned = 0;
    for (const member of set.members) {
      const marked = member.records.some(id => progress.value('claim', id));
      if (marked) owned++;
      const control = button((marked ? '✓ ' : '') + member.name, 'member', member.id);
      control.setAttribute('aria-pressed', String(member.id === item.id));
      group.append(control);
    }
    page.append(node('h2', set.name + ' · ' + owned + ' / ' + set.members.length), group);
  }
  if (!featured) return;
  const card = featured.guide;
  if (card.summary) page.append(node('p', card.summary, 'secondary'));
  const covered = detail.switch && (access?.blockedBy?.flag === detail.switch.flag ||
    access?.waypoints?.some(point => point.switch?.flag === detail.switch.flag));
  if (card.gate && !covered && !detail.switch?.active) page.append(node('p', card.gate, 'callout warn'));
  if (detail.switch && !covered) mechanism(page, detail.switch, progress);
  if (featured.return) page.append(node('p', '回程分 ' + featured.return.length + ' 段。青色线标出返程，重合路段以双向箭头标明。', 'callout'));
}

function stageLabel(step, index) {
  return '第 ' + (index + 1) + ' 阶段 · ' + step.action;
}

function stageLinks(page, detail, progress) {
  for (const [index, entry] of detail.stages.entries()) {
    const here = entry.siteId === detail.site.siteId;
    const done = !detail.shared && progress.value('claim', entry.recordId);
    const label = stageLabel(entry, index) + (done ? ' · 已登记' : '');
    if (here) page.append(node('h2', label));
    else if (!detail.shared) {
      const link = button(label + ' ›', 'source', entry.siteId, 'link');
      link.dataset.item = detail.item.id;
      page.append(link);
    }
  }
}

export function guide(page, detail, walk, active, progress, view, choose) {
  const opened = gate => gate && progress.value('mechanism', gate.id) === true;
  const {item, site, origin} = detail;
  const steps = walk.steps.map(s => opened(s.gate) ? {...s, ...confirmedGate(s.gate)} : s);
  const keysOnRoute = steps.filter(s => s.routeId === steps.at(-1).routeId && s.gate?.key).map(s => s.gate.key);
  const {grant, reward} = routeGrant(detail, keysOnRoute);
  const needed = new Map();
  const pending = new Map(steps.filter(s => s.gate?.key && !opened(s.gate)).map(s => [s.gate.id, s.gate]));
  for (const {key, keys} of pending.values()) {
    const count = needed.get(key.itemId)?.count ?? 0;
    needed.set(key.itemId, {...key, count: count + keys});
  }
  const run = guidance(steps, progress.value('journey', site.siteId), view.frequency);
  const where = [site.area, planes[site.position.layer], grant.method].join('  /  ');
  // A restored step must not resume the fall before the player has checked the staircase again.
  // 恢复旧步骤时必须重新确认楼梯完好，才能继续下行指引。
  const access = walk.plan.access?.local ?? walk.plan.access;
  const pickupMeters = Math.round(walk.plan.pickupMeters ?? site.access.meters);
  if (!detail.shared && access?.gates?.some(gate => gate.id === beluratStairs && !gate.open)) {
    page.replaceChildren(...title(item.name, where, site.name), endpointButtons(site.siteId, view.arrival));
    prerequisites(page, access, pickupMeters);
    page.append(button('更改出发赐福', 'graces', null, 'link'), node('h2', '从下层取物点继续探索'));
    receipt(page, item, grant, reward, detail.recordId, progress);
    nextButton(page, detail);
    return;
  }
  const compare = walk.plan.origin && !detail.shared;
  const localOnly = compare && walk.plan.mode === 'local';
  if (compare && active == null) {
    page.replaceChildren(itinerary(walk.plan.origin, item, {
      edit: button('换起点', 'graces'), note: site.name,
    }), node('div', where, 'eyebrow'));
    const access = walk.plan.access;
    if (walk.overview) {
      page.append(node('div', '全程预览 · 经「' + origin.name + '」取物', 'eyebrow'),
        node('div', '', 'profile-slot'));
      if (access.state === 'locked' && access.waypoints)
        coverage(page, access, walk.plan.origin, origin, {progress});
      prerequisites(page, access.local ?? access, pickupMeters);
    } else if (localOnly && walk.plan.origin.id !== origin.id) {
      page.append(node('div', '下方显示当地攻略，从「' + origin.name + '」开始，不含前段路程。', 'secondary'));
      if (access?.legs?.length || access?.preview?.length || access?.waypoints?.length)
        page.append(button('查看全程', 'route-overview', null, 'link'));
    }
  } else page.replaceChildren(...title(item.name, where, site.name));
  if (!detail.shared && active == null && site.access.level !== 'recorded')
    page.append(endpointButtons(site.siteId, view.arrival));
  if (detail.stages && (active == null || active + 1 === steps.length)) stageLinks(page, detail, progress);
  const preview = !!detail.shared?.reasons.length;
  if (detail.shared) sharedNotice(page, detail.shared);
  else {
    if (view.replanned) page.append(actions(button('已重新规划 · 返回原路线', 'back')));
    if (active == null) {
      todo(page, item, progress);
      collection(page, detail, progress, walk.plan.access);
    }
  }
  const start = (walk.origin ?? origin).name;
  const chart = (active != null || !walk.overview) && walk.elevation &&
    elevation(walk, active, start, item.name, choose);
  if (active != null && steps[active]) {
    if (chart) page.append(chart);
    navigateStep(page, steps, active, run);
    if (active === 0) showDeparture(page, departure(grant));
    consequences(page, grant, progress);
    if (!preview) confirmAt(page, steps, active, run, view);
    if (!detail.shared) collection(page, detail, progress);
    if (!detail.shared && active === run.last)
      page.append(button('更改出发赐福', 'graces', null, 'link'));
  } else {
    const gaps = steps.filter(step => step.crossing);
    const costs = [...needed.values()].map(key => key.count + ' 把' + key.name);
    const keys = costs.length ? node('strong', '准备 ' + costs.join('、'), 'key-count') : null;
    if (!detail.shared) {
      if (!walk.overview) prerequisites(page, access, pickupMeters);
      if (site.sameSpot && access?.state === 'terrain')
        page.append(button('重新选择当地路线', 'item', item.id, 'link'));
    }
    if (compare) approaches(page, walk.plan, {steps, opened, planes, progress, keys, pickupMeters});
    page.append(node('p', (localOnly ? '当地路段 · ' : '') + '从「' + start + '」出发  ·  ' + walk.plan.meters +
      ' 米  ·  ' + steps.length + ' 步', 'callout'));
    if (chart) page.append(chart);
    if (!detail.shared && !compare) page.append(button('先去这个赐福', 'graces', 'approach', 'link'));
    showDeparture(page, departure(grant));
    prepare(page, grant, reward);
    if (gaps.length) {
      page.append(node('h2', '出发前确认'));
      for (const step of gaps) {
        const part = node('div', '', opened(step.gate) ? 'callout confirmed' : 'callout warn');
        part.append(node('strong', step.title), node('span', step.hint));
        if (step.gate && !preview) part.append(button(opened(step.gate) ? '撤销开门记录' : '本周目已打开',
          'gate', step.gate.id, 'link'));
        page.append(part);
      }
    }
    if (keys && !compare) page.append(keys);
    consequences(page, grant, progress);
    if (walk.overview) page.append(node('h2', '当地取物步骤 · 从「' + start + '」出发'));
    if (!preview) startGuide(page, steps, run);
  }
  for (const key of needed.values())
    page.append(button('查看' + key.name + '的取法', 'prepare', key.itemId, 'link'));
  if (active == null && !detail.shared) sharePanel(page, {...detail, grant, reward}, walk);
  if (!preview && (active == null || active + 1 === steps.length)) {
    page.append(node('h2', '领取方式'));
    receipt(page, item, grant, reward, detail.recordId, progress);
    if (!detail.shared) nextButton(page, detail, active != null);
  }
  if (active == null) {
    stepList(page, steps);
  }
}

import {guidance, profile} from './landmarks.js';

const kinds = {weapon: '武器', armor: '防具', accessory: '护符', item: '物品', spell: '魔法与祷告',
  ash_of_war: '战灰', grace: '赐福'};
const planes = {M00: '地表', M01: '地下', M10: '幽影之地'};

export function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function button(label, action, id, className) {
  const el = node('button', label, className);
  el.type = 'button';
  el.dataset.action = action;
  if (id != null) el.dataset.id = id;
  return el;
}

export function actions(...children) {
  const el = node('div', '', 'actions');
  el.append(...children);
  return el;
}

export function row(title, note, detail, action, id) {
  const el = button('', action, id, 'row');
  const line = node('div', '', 'line');
  line.append(node('strong', title), node('i', note));
  el.append(line);
  if (detail) el.append(node('small', detail));
  return el;
}

export function title(name, label, sub) {
  return [node('div', label, 'eyebrow'), node('h1', name), node('p', sub, 'subtitle')];
}

export function explore(page, routes, origin) {
  page.replaceChildren(...title('从哪里出发？', '交界地  /  探索', '搜索想拿到的物品，或先在地图上选一处赐福。'),
    actions(button(origin ? '从' + origin.name + '出发' : '选择出发赐福', 'graces', null, 'primary'),
      button('赐福间步行', 'walks')), node('h2', '常用查找'));
  if (origin) page.insertBefore(button('取消起点', 'reset-origin', null, 'link'), page.lastChild);
  for (const item of ['锻造石【４】', '黄金种子', '石剑钥匙']) page.append(row(item, '查地点 ›', '', 'query', item));
  const featured = node('details');
  featured.append(node('summary', '精选路线'));
  for (const {name, id} of routes) featured.append(row(name, '查看 ›', '', 'item', id));
  page.append(featured);
}

export function results(page, response) {
  const {text, total, rows, offset} = response;
  page.replaceChildren(...title(text, '搜索结果', total ? '共 ' + total + ' 项' : '没有找到匹配项，可以试试物品名或英文别名。'));
  for (const {entry, field, label} of rows) {
    const info = entry.kind === 'grace' ? [entry.area, planes[entry.position?.layer] ?? '仅有地点记录'] :
      [entry.en, field === 'alias' ? '别名 · ' + label : ''];
    page.append(row(entry.name, kinds[entry.kind], info.filter(Boolean).join(' · '), 'item', entry.id));
  }
  const turns = [];
  if (offset) turns.push(button('上一页', 'offset', Math.max(0, offset - 30)));
  if (total > offset + rows.length) turns.push(button('下一页', 'offset', offset + rows.length));
  if (turns.length) page.append(actions(...turns));
}

export function locations(page, result, preview) {
  const {item, choices, tasks, total, offset} = result;
  page.replaceChildren(...title(item.name, kinds[item.kind], item.en));
  if (result.state === 'withdrawn') page.append(node('p', '原地点已撤回，请重新选择。', 'callout warn'));
  else if (result.state === 'missing' && choices.length) page.append(node('p', '旧地点无法还原，请重新选择。', 'callout warn'));
  if (total) page.append(node('h2', '选择领取地点 · ' + total));
  if (total > choices.length) page.append(node('p',
    '地图标出本页第 ' + (offset + 1) + ' 至 ' + (offset + choices.length) + ' 处，按当地路程排列。', 'secondary'));
  for (const {site, title, origin, method} of choices) {
    const line = row(site.name, site.access.meters + ' 米', origin.name + '出发 · ' + site.area + ' · ' + method + ' · ' + title,
      'preview', site.siteId);
    line.setAttribute('aria-current', String(site.siteId === preview));
    page.append(line);
    if (site.siteId === preview) page.append(actions(button('查看这里的攻略', 'choose', preview, 'primary')));
  }
  if (total > 30) {
    const turns = [];
    if (offset > 0) turns.push(button('上一页', 'sites', offset - 30));
    if (offset + 30 < total) turns.push(button('下一页', 'sites', offset + 30));
    page.append(actions(...turns));
  }
  for (const task of tasks) {
    page.append(node('h2', task.title), node('p', task.action), node('p', task.finish, 'secondary'));
  }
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

function stepList(page, steps) {
  for (const [i, step] of steps.entries())
    page.append(row((i + 1) + '  ·  ' + step.title, '查看 ›', step.hint, 'step', i));
}

export function terrain(page, detail) {
  page.replaceChildren(...title(detail.item.name, '赐福间步行', '这段路会经过陨石坑。请先确认当前地形。'));
  for (const [key, description] of [['intact', '陨石坑未出现'], ['crater', '陨石坑已出现']]) {
    page.append(row(description, detail[key].cost + ' 米', '从「' + detail.origin.name + '」出发', 'world', key));
  }
}

export function march(page, detail, walk, active) {
  const {origin, item, edge, then, continuation} = detail;
  const {steps} = walk;
  page.replaceChildren(...title(item.name, '赐福间步行  /  ' + item.area,
    '从「' + origin.name + '」出发  ·  ' + edge.cost + ' 米  ·  ' + steps.length + ' 步'));
  if (steps[active]) navigateStep(page, steps, active);
  else page.append(actions(button('开始引导', 'step', 0, 'primary'), button('查看最后一步', 'step', steps.length - 1)));
  if (active == null || active + 1 === steps.length) {
    if (then && !continuation) page.append(node('p', '原链接中的后续目标无法从这里接上，请重新选择。', 'callout warn'));
    if (continuation) page.append(actions(button('继续查看物品攻略', 'continue-item')));
    page.append(actions(button('从这里步行到其他赐福', 'depart', item.id)));
  }
  if (active == null) stepList(page, steps);
}

const reasons = {
  'unlit-arrival': '请确认落点赐福已点亮',
  'unlit-departure': '请确认出发赐福已点亮',
  'departure': '尚未核实此处可传送出发',
  'arrival': '尚未核实此处可传送落地',
  'condition': '请确认游戏当前允许传送',
  'missing-approach': '缺少完整前段，可以改看当地攻略',
  'no-transfer': '未找到可用传送',
  same: '已在当地出发赐福',
  rules: '当前资料缺少传送规则',
  budget: '尚未算完，请重试',
};

function approaches(page, plan) {
  const group = node('div', '', 'comparison');
  page.append(node('h2', '从「' + plan.origin.name + '」出发'), group);
  for (const [mode, label] of [['walk', '步行'], ['travel', '快速旅行']]) {
    const result = plan.answers[mode];
    const card = button('', 'mode', mode, 'option');
    card.setAttribute('aria-pressed', String(plan.mode === mode));
    card.disabled = result.state !== 'available';
    card.append(node('strong', label));
    if (card.disabled) card.append(node('small', reasons[result.reason] ?? '暂时无法连接'));
    else {
      const path = result.path;
      card.append(node('div', path.walkingMeters + ' 米'));
      const transfer = path.sections.filter(s => s.kind === 'travel');
      const subtitle = transfer.length ? transfer.map(s => s.action).join('，') : '全程步行';
      card.append(node('small', subtitle), node('small', '传送 ' + path.transfers + ' 次'));
    }
    group.append(card);
  }
  const declaration = button(plan.available ? '本次允许传送 · 取消' : '游戏当前允许传送', 'availability');
  declaration.setAttribute('aria-pressed', String(plan.available));
  page.append(actions(declaration, button('当地攻略', 'mode', 'local')));
  if (plan.mode === 'local') page.append(node('p', '下方显示当地攻略。选中走法后即可查看完整行程。', 'secondary'));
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
    graph.view.open = view.folded !== graph.view.dataset.anchor;
    page.append(graph.view);
  }
  if (run.frequency) {
    const controls = actions();
    if (active !== run.next) controls.append(button('返回当前步', 'step', run.next));
    if (current.anchor && active !== run.last && (run.frequency === 'each' || run.keys.includes(active)))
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
  selector.append(node('summary', run.last >= 0 ? '接着走' : '开始引导'),
    node('p', '选择何时确认到达。可以随时翻看其他步骤。', 'secondary'),
    actions(button('按关键地标', 'guide', 'landmarks', 'primary'), button('每一步', 'guide', 'each')));
  page.append(selector, actions(button('预览第一步', 'step', 0), button('查看最后一步', 'step', steps.length - 1)));
  const keyPoints = node('details', '', 'landmarks');
  keyPoints.open = run.keys.length <= 6;
  keyPoints.append(node('summary', '沿途地标 · ' + run.keys.length + ' 处'));
  for (const i of run.keys)
    keyPoints.append(row(steps[i].label || steps[i].title, '第 ' + (i + 1) + ' 步', steps[i].level, 'step', i));
  page.append(keyPoints);
}

export function guide(page, detail, walk, active, progress, view) {
  const pending = !!progress.store.state.pending;
  const claimed = progress.value('claim', detail.site.claimId);
  const opened = gate => gate && progress.value('mechanism', gate.id) === true;
  const {item, grant, site, origin} = detail;
  const steps = walk.steps.map(s => opened(s.gate) ? {...s, title: s.gate.label + '已打开',
    hint: '本周目已经确认，可以继续通行。', lost: '若此处仍被封锁，请返回全部步骤，撤销开门记录。'} : s);
  const run = guidance(steps, progress.value('journey', site.siteId), view.frequency);
  const where = [site.area, planes[site.position.layer], grant.method].join('  /  ');
  page.replaceChildren(...title(item.name, where, site.name));
  if (active != null && steps[active]) {
    navigateStep(page, steps, active, run);
    confirmAt(page, steps, active, run, view);
  } else {
    if (walk.plan.origin) approaches(page, walk.plan);
    page.append(node('p', '从「' + (walk.origin ?? origin).name + '」出发  ·  ' + walk.plan.meters +
      ' 米  ·  ' + steps.length + ' 步', 'callout'));
    page.append(button('从其他赐福出发', 'graces', null, 'link'));
    for (const text of grant.requirements) page.append(node('p', text));
    const gaps = steps.filter(step => step.crossing);
    if (gaps.length) {
      page.append(node('h2', '出发前确认'));
      for (const step of gaps) {
        const part = node('div', '', opened(step.gate) ? 'callout' : 'callout warn');
        part.append(node('strong', step.title), node('span', step.hint));
        if (step.gate) part.append(button(opened(step.gate) ? '撤销开门记录' : '本周目已打开',
          'gate', step.gate.id, 'link'));
        page.append(part);
      }
    }
    const keys = gaps.reduce((n, step) => n + (!opened(step.gate) && step.gate?.keys || 0), 0);
    if (keys) page.append(node('strong', '准备 ' + keys + ' 把石剑钥匙', 'key-count'));
    startGuide(page, steps, run);
  }
  if (steps.some(s => s.gate?.keys && !opened(s.gate))) page.append(button('查看石剑钥匙的取法', 'prepare', 'item_stonesword_key', 'link'));
  if (active == null || active + 1 === steps.length) {
    page.append(node('h2', '领取方式'), node('p', grant.action), node('p', grant.finish, 'secondary'),
      actions(button(pending ? (claimed ? '取消本次领取' : '取消本次撤销') : claimed ? '撤销领取' : '已拿到物品', 'claim', site.claimId, claimed ? '' : 'primary')));
  }
  if (active == null) {
    stepList(page, steps);
  }
}

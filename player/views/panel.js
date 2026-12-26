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

export function instruction(step) {
  const group = node('div', '', 'step');
  group.append(node('h2', step.title), node('p', step.hint));
  if (step.next) group.append(node('p', step.next, step.crossing ? 'callout warn' : 'callout'));
  if (step.lost) {
    const help = node('details');
    help.append(node('summary', '找不到路？'), node('p', step.lost));
    group.append(help);
  }
  return group;
}

function navigateStep(page, steps, active) {
  const step = steps[active];
  page.append(node('div', '第 ' + (active + 1) + ' / ' + steps.length + ' 步 · ' + step.level, 'eyebrow'),
    instruction(step));
  const buttons = [button('全部步骤', 'all')];
  if (active) buttons.push(button('上一步', 'step', active - 1));
  if (active + 1 < steps.length) buttons.push(button('下一步', 'step', active + 1, 'primary'));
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

export function guide(page, detail, walk, active, claimed, pending) {
  const {item, grant, site, origin} = detail;
  const {steps} = walk;
  const where = [site.area, planes[site.position.layer], grant.method].join('  /  ');
  page.replaceChildren(...title(item.name, where, site.name));
  if (active != null && steps[active]) {
    navigateStep(page, steps, active);
  } else {
    page.append(node('p', '从「' + origin.name + '」出发  ·  ' + site.access.meters + ' 米  ·  ' + steps.length + ' 步', 'callout'));
    page.append(button('从其他赐福出发', 'graces', null, 'link'));
    for (const text of grant.requirements) page.append(node('p', text));
    const gaps = steps.filter(step => step.crossing);
    if (gaps.length) {
      page.append(node('h2', '出发前确认'));
      for (const step of gaps) page.append(node('p', step.hint, 'callout warn'));
    }
    if (steps.length) page.append(actions(button('开始引导', 'step', 0, 'primary'),
      button('查看最后一步', 'step', steps.length - 1)));
  }
  if (walk.keys) page.append(button('查看石剑钥匙的取法', 'item', 'item_stonesword_key', 'link'));
  if (active == null || active + 1 === steps.length) {
    page.append(node('h2', '领取方式'), node('p', grant.action), node('p', grant.finish, 'secondary'),
      actions(button(pending ? (claimed ? '取消本次领取' : '取消本次撤销') : claimed ? '撤销领取' : '已拿到物品', 'claim', site.claimId, claimed ? '' : 'primary')));
  }
  if (active == null) {
    stepList(page, steps);
  }
}

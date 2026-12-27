import {actions, button, node} from './elements.js';

const reasons = {
  'unlit-arrival': '请确认落点赐福已点亮',
  'unlit-departure': '请确认出发赐福已点亮',
  'departure': '尚未核实此处可传送出发',
  'arrival': '尚未核实此处可传送落地',
  'condition': '请确认游戏当前允许传送',
  'terrain': '请先核对当地地形',
  'seal': '请先核对当地封印',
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
    card.append(node('small', waiting ? '请先确认沿途通行条件' : reasons[result.reason] ?? '暂时无法连接'));
    return card;
  }
  for (const {text} of notices) card.append(node('small', text));
  if (!notices.length) {
    const local = result.path.sections.at(-1).from;
    if (local.name && local.nodeId !== plan.origin.id) card.append(node('small', '经「' + local.name + '」'));
  }
  const {walkingMeters, transfers} = result.path;
  const cost = node('span', '', 'cost');
  cost.append(node('span', '步行 ' + walkingMeters + ' 米'), node('span', '传送 ' + transfers + ' 次'));
  card.append(cost);
  return card;
}

export function prerequisites(page, access, tail = 0) {
  if (access?.state === 'terrain') {
    const options = actions();
    for (const [key, label] of [['intact', '陨石坑未出现'], ['crater', '陨石坑已出现']]) {
      const meters = access.costs[key];
      if (meters != null) options.append(button(label + ' · ' + (meters + tail) + ' 米', 'world', key));
    }
    const both = options.childElementCount === 2;
    page.append(node('p', both ? '雾林南侧的地形会改变路线，请按当前周目选择。' :
      '这段路只核实了下方地形。请确认游戏中的陨石坑状态。', 'callout'), options);
  }
  for (const gate of access?.gates ?? []) {
    page.append(node('p', '途中经过' + gate.label + '。', 'secondary'),
      button(gate.open ? '本周目已解除 · 撤销' : '确认本周目已解除', 'seal', gate.id, gate.open ? 'link' : 'primary'));
  }
}

export function coverage(page, access, from, to, crossing = '') {
  const missing = access?.isolated ? '尚未收录通往「' + to.name + '」的步行路段。' :
    '暂未收录从「' + from.name + '」步行到「' + to.name + '」的完整路线。';
  page.append(node('p', crossing + missing, 'callout warn'));
  if (access?.departures > 0)
    page.append(button('查看可步行的终点 · ' + access.departures + ' 处', 'reachable', null, 'link'));
}

export function approaches(page, plan, context) {
  const {walk, travel, common} = differences(plan.answers, context.planes);
  const shared = preparation(plan, common, context);
  const local = plan.parts.at(-1).origin;
  if (plan.access?.state === 'blocked') {
    const layers = [plan.origin, local].map(g => context.planes[g.position?.layer]);
    const crossing = layers.every(Boolean) && layers[0] !== layers[1] ? layers.join(' → ') + ' · ' : '';
    coverage(page, plan.access, plan.origin, local, crossing);
  }
  if (shared) page.append(shared);
  const group = node('div', '', 'comparison');
  group.append(option('walk', '全程步行', plan, walk), option('travel', '快速旅行', plan, travel));
  const declaration = button(plan.available ? '本次允许传送 · 取消' : '游戏当前允许传送', 'availability');
  declaration.setAttribute('aria-pressed', String(plan.available));
  page.append(group, actions(declaration, button('当地攻略', 'mode', 'local')));
  if (plan.mode === 'local') page.append(node('p', '下方显示当地攻略，距离不含到达「' + local.name + '」之前的路程。', 'secondary'));
}

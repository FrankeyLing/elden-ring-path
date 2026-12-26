import {craftPlan} from '../../core/dist/catalog/index.js';
import {actions, button, node, row, title} from './elements.js';

const quantity = item => item.name + (item.quantity > 1 ? ' × ' + item.quantity : '');

function picker(label, rows, active, key) {
  const field = node('label', label, 'selection');
  const choices = node('select');
  choices.dataset.field = key;
  for (const option of rows) choices.add(new Option(option.name, option.name, false, option === active));
  field.append(choices);
  return field;
}

export function classes(page, kit, location, name) {
  const open = entry => name(entry.itemId) === entry.name ? button(quantity(entry), 'item', entry.itemId, 'link') : node('span', quantity(entry));
  const find = name => kit.classes.find(c => c.name === name);
  const left = find(location.start) ?? kit.classes[0];
  const others = kit.classes.filter(c => c !== left);
  const right = others.find(c => c.name === location.compare) ?? others.find(c => c.name === '武士') ?? others[0];
  const columns = node('div', '', 'equipment');
  page.replaceChildren(...title('开局装备', '角色  /  出身', '点物品名，查看当前角色也能使用的取法。'), columns);
  const slots = [...new Set([...left.rows, ...right.rows].map(r => r.slot))];
  columns.style.setProperty('--rows', slots.length + 1);
  for (const [i, c] of [left, right].entries()) {
    const list = node('section');
    list.append(picker(i ? '对比出身' : '选择出身', i ? others : kit.classes, c, i ? 'compare' : 'start'));
    for (const slot of slots) {
      const entry = c.rows.find(r => r.slot === slot);
      const cell = node('div');
      cell.append(node('small', slot), entry ? open(entry) : node('span', '—'));
      list.append(cell);
    }
    columns.append(list);
  }
  for (const [label, rows] of [['遗物', kit.keepsakes], ['初始动作', kit.gestures]]) {
    if (!rows.length) continue;
    page.append(node('h2', label));
    for (const entry of rows) {
      const control = row(quantity(entry), '查取法 ›', '', 'item', entry.itemId);
      if ([entry.name, entry.itemId].includes(location.gift)) control.setAttribute('aria-current', 'true');
      page.append(control);
    }
  }
}

function quantityField(parent, name, value, min) {
  const label = node('label', name, 'selection');
  const input = node('input');
  Object.assign(input, {type: 'number', min, max: 99999, value, inputMode: 'numeric'});
  label.append(input);
  parent.append(label);
  return input;
}

// Keep counts in this visit, so following a material link never writes inventory to the cycle.
// 数量只随本次查阅保存。打开材料的取法不会改动周目记录。
function calculator(page, task, context) {
  const box = node('section', '', 'recipe');
  const results = node('div');
  results.setAttribute('aria-live', 'polite');
  let last;
  try { last = JSON.parse(context.view.recipe ?? 'null'); } catch { last = null; }
  const saved = last?.sourceId === task.sourceId ? last : null;
  const valid = (n, min) => Number.isInteger(n) && n >= min && n <= 99999 ? n : min;
  const amount = quantityField(box, '想制作的数量', valid(saved?.amount, 1), 1);
  const owned = new Map();
  for (const m of craftPlan(task, 1).materials)
    owned.set(m.itemId, quantityField(box, '已有' + m.name, valid(saved?.owned?.[m.itemId], 0), 0));
  box.append(results);
  page.append(box);
  function update() {
    results.replaceChildren();
    if (box.querySelector('input:invalid') || !amount.value)
      return results.append(node('p', '请输入有效的整数，制作数量至少为 1。', 'warn'));
    const counts = Object.fromEntries([...owned].map(([id, input]) => [id, Number(input.value)]));
    const plan = craftPlan(task, Number(amount.value), counts);
    context.remember({recipe: JSON.stringify({sourceId: task.sourceId, amount: Number(amount.value), owned: counts})});
    results.append(node('p', '制作 ' + plan.batches + ' 次，可得 ' + plan.produced + ' 份。'));
    for (const m of plan.materials) {
      if (!m.missing) {
        results.append(node('p', m.name + '已备齐 · 需要 ' + m.quantity + ' 份', 'secondary'));
        continue;
      }
      const details = node('details');
      const summary = node('summary', '还缺' + m.name + ' ' + m.missing + ' 份');
      const sources = node('div');
      details.append(summary, sources);
      results.append(details);
      details.addEventListener('toggle', async () => {
        if (!details.open || sources.querySelector('button')) return;
        sources.textContent = '正在查找取法…';
        try {
          const data = await context.material(m.itemId);
          sources.replaceChildren();
          for (const c of data.choices) {
            const entry = row(c.site.name, c.site.access.meters + ' 米', c.origin.name + '出发 · ' + c.method,
              'ingredient', c.site.siteId);
            entry.dataset.ingredient = m.itemId;
            sources.append(entry);
          }
          for (const t of data.tasks) sources.append(node('p', t.action));
          sources.append(button('查看' + m.name + '的全部取法', 'item', m.itemId, 'link'));
        } catch {
          sources.textContent = '读取中断。收起再展开即可重试。';
        }
      });
    }
  }
  box.addEventListener('input', update);
  update();
}

export function prepare(page, grant, reward) {
  const details = grant.details;
  for (const text of new Set([...grant.requirements, ...details.flags])) page.append(node('p', text));
  const needs = reward?.needs ?? details.needs;
  const link = need => button('查看' + quantity(need) + '的取法', 'item', need.itemId, 'link');
  const alternatives = [];
  for (const need of needs) {
    if (grant.method === '制作' && ['material', 'container'].includes(need.role)) continue;
    if (need.role === 'oneOf') alternatives.push(link(need));
    else page.append(link(need));
  }
  if (alternatives.length) page.append(node('p', '以下物品任选一种', 'secondary'), ...alternatives);
  const terms = [reward?.price, reward?.stock && '库存 ' + reward.stock].filter(Boolean);
  if (terms.length) page.append(node('p', terms.join(' · ')));
}

export function receipt(page, item, grant, reward, id, progress) {
  const {mode, repeat, rewards} = grant.details;
  page.append(node('p', reward?.action || grant.action), node('p', reward?.finish || grant.finish, 'secondary'));
  if (reward?.rate) page.append(node('p', '基础掉落率 ' + reward.rate + (reward.discovery ? '，会随观察力变化。' : '。')));
  if (repeat) page.append(node('p', repeat, 'secondary'));
  const extra = rewards.filter(r => r.itemId !== item.id && grant.items.includes(r.itemId));
  if (extra.length) {
    const more = node('details');
    more.append(node('summary', mode === 'group' ? '同时领取 · ' + extra.length + ' 件' : '其他物品 · ' + extra.length + ' 件'));
    for (const entry of extra) more.append(button(quantity(entry), 'item', entry.itemId, 'link'));
    page.append(more);
  }
  if (!id) return;
  if (mode === 'mausoleum') {
    const used = progress.value('mausoleum', id);
    if (used) page.append(node('p', '本周目已使用 · ' + progress.name(used), 'callout warn'),
      actions(button('查看复制记录', 'item', used), button('撤销使用记录', 'unused', id),
        button('换一处灵庙', 'item', item.id)));
    if (used !== item.id) page.append(actions(used ? button('纠正为' + item.name, 'correct', used)
      : button('已在这里复制', 'duplicate', id, 'primary')));
    return;
  }
  const claimed = progress.value('claim', id);
  const pending = progress.store.state.pending;
  const label = pending ? (claimed ? '取消本次领取' : '取消本次撤销') : claimed ? '撤销领取' : '已拿到物品';
  page.append(actions(button(label, 'claim', id, claimed ? '' : 'primary')));
}

export function taskPanel(page, item, task, context) {
  page.append(node('h2', task.title));
  const reward = task.details.rewards.find(r => r.itemId === item.id);
  prepare(page, task, reward);
  if (task.method === '初始装备') page.append(button('比较开局装备', 'classes', null, 'link'));
  if (task.method === '制作') calculator(page, task, context);
  if (task.details.warning) page.append(node('p', task.details.warning, 'callout warn'));
  receipt(page, item, task, reward, task.recordId, context.progress);
}

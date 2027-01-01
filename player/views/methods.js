import {craftPlan, selectStartingKit} from '../../core/dist/catalog/index.js';
import {actions, button, node, row, title} from './elements.js?route148_1';

const quantity = item => item.name + (item.quantity > 1 ? ' × ' + item.quantity : '');

function rewardLink(entry, label = quantity(entry)) {
  const control = button(label, 'item', entry.itemId, 'link');
  control.dataset.form = entry.name;
  return control;
}

function picker(label, rows, active, key) {
  const field = node('label', label, key === 'gift' ? 'selection variant' : 'selection');
  const choices = node('select');
  choices.dataset.field = key;
  if (key === 'gift') choices.add(new Option('不选遗物', ''));
  else choices.dataset.previous = active.name;
  for (const option of rows) {
    const gift = key === 'gift';
    choices.add(new Option(gift ? quantity(option) : option.name, gift ? option.itemId : option.name, false, option === active));
  }
  field.append(choices);
  return field;
}

export function classes(page, kit, location) {
  const selection = selectStartingKit(kit, location);
  if (!selection) {
    page.replaceChildren(...title('找不到这组出身和遗物', '开局装备', '请重新选择出身或遗物。'),
      button('重新选择', 'classes', null, 'primary'));
    return;
  }
  const {left, right, others, keepsake} = selection;
  const open = (entry, label) => {
    const control = rewardLink(entry, label);
    control.dataset.source = entry.sourceId;
    return control;
  };
  const columns = node('div', '', 'equipment');
  page.replaceChildren(...title('开局装备', '角色  /  出身', '出身与遗物只能在创建角色时选择。点物品名可查看其他取法。'));
  if (kit.keepsakes.length) {
    const gift = node('div', '', 'gift');
    gift.append(picker('遗物', kit.keepsakes, keepsake, 'gift'));
    if (keepsake) {
      const link = open(keepsake, '查取法');
      link.setAttribute('aria-label', '查取法 · ' + quantity(keepsake));
      gift.append(link);
    }
    page.append(gift);
  }
  page.append(columns);
  const sides = right ? [left, right] : [left];
  const slots = [...new Set(sides.flatMap(c => c.rows.map(r => r.slot)))];
  columns.style.setProperty('--rows', slots.length + 1);
  for (const [i, c] of sides.entries()) {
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
      control.dataset.source = entry.sourceId;
      control.dataset.form = entry.name;
      if (entry === keepsake) control.setAttribute('aria-current', 'true');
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

export function departure(grant) {
  const {equipment = [], notice = ''} = grant;
  const notes = new Set([grant.condition]);
  let text = notice;
  for (const need of equipment) {
    if (!need.hint) continue;
    if (need.itemId === 'item_stonesword_key' || need.itemId === 'item_imbued_sword_key') {
      const cost = '首次解除封印会消耗 ' + need.quantity + ' 把' + need.name + '。';
      const brief = /(?:初次解封要用两把石剑钥匙|门上有封印时要用一把魔石剑钥匙|如果封印仍在，请先使用魔石剑钥匙)。/u;
      if (brief.test(text)) text = text.replace(brief, cost);
      else notes.add(cost + '封印已解开就可以直接通过。');
    }
    const extra = need.hint.split(/(?<=。)/u).filter(sentence => {
      if (notice.includes(sentence)) return false;
      if (need.itemId !== 'item_spectral_steed_whistle') return true;
      if (sentence.includes('八次二段跳') && notice.includes('八次二段跳')) return false;
      if (sentence.includes('结束多人联机') && notice.includes('结束多人联机')) return false;
      return !/骑|灵马|哨笛/u.test(notice) ||
        !['请先确认能召唤灵马。', '途中要骑灵马二段跳越过岩台。'].includes(sentence);
    });
    if (extra.length) notes.add(extra.join(''));
  }
  const held = equipment.filter(need => !need.hint);
  if (held.length) notes.add(held.map(need => need.name).join('、') + '只需持有，开门时不会消耗。');
  return {equipment, notes: [text, ...notes].filter(Boolean)};
}

export function showDeparture(page, {notes, equipment}) {
  if (!notes.length && !equipment.length) return;
  const block = node('section', '', 'departure callout');
  block.append(node('strong', '出发前'));
  for (const line of notes) block.append(node('p', line));
  for (const need of equipment) block.append(button('查看' + quantity(need) + '的取法', 'prepare', need.itemId, 'link'));
  page.append(block);
}

// One ordered set keeps quoted consequences visible once, even when they are also the action.
// 用同一份有序原文排除重复，操作本身包含任务后果时也只提示一次。
export function questText(grant, reward) {
  const warning = grant.details.warning ?? '';
  const seen = new Set(warning.split('\n'));
  const take = text => {
    if (!text || seen.has(text)) return '';
    seen.add(text);
    return text;
  };
  return {
    warning,
    requirements: [...grant.requirements, ...grant.details.flags].map(take).filter(Boolean),
    action: take(reward?.action || grant.action),
    finish: take(reward?.finish || grant.finish),
  };
}

export function consequences(page, grant, progress) {
  const {warning, conversion, related} = grant.details;
  if (!warning) return;
  page.append(node('p', warning, 'callout warn consequence'));
  const reverse = grant.reverseReward;
  if (conversion ? !reverse : !related?.length) return;
  const more = node('details', '', 'branches');
  more.append(node('summary', conversion ? '查看反向转换' : '其他结局与相关奖励'));
  if (conversion) more.append(rewardLink(reverse, reverse.name + ' · 查取法'));
  else for (const id of related) more.append(button(progress.name(id) + ' · 查取法', 'item', id, 'link'));
  page.append(more);
}

export function prepare(page, grant, reward) {
  const details = grant.details;
  for (const text of questText(grant, reward).requirements) page.append(node('p', text));
  const needs = reward?.needs ?? details.needs;
  const link = need => rewardLink(need, '查看' + quantity(need) + '的取法');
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
  const {action, finish} = questText(grant, reward);
  if (action) page.append(node('p', action));
  if (finish) page.append(node('p', finish, 'secondary'));
  if (reward?.rate) page.append(node('p', '基础掉落率 ' + reward.rate + (reward.discovery ? '，会随观察力变化。' : '。')));
  if (repeat) page.append(node('p', repeat, 'secondary'));
  const extra = rewards.filter(r => r.itemId !== item.id && grant.items.includes(r.itemId));
  if (extra.length) {
    const more = node('details');
    more.append(node('summary', mode === 'group' ? '同时领取 · ' + extra.length + ' 件' : '其他物品 · ' + extra.length + ' 件'));
    for (const entry of extra) more.append(rewardLink(entry));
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
  const reward = task.details.rewards.find(r => r.itemId === item.id && r.name === item.name)
    ?? task.details.rewards.find(r => r.itemId === item.id);
  prepare(page, task, reward);
  if (task.method === '初始装备') {
    const compare = button('比较开局装备', context.view.fromKit ? 'back' : 'classes', null, 'link');
    const slot = task.details.initialSlots?.find(s => s.itemId === item.id && s.name === reward.name);
    if (slot) {
      page.append(node('p', slot.slot + ' · ' + quantity(slot), 'callout'));
      if (slot.className) compare.dataset.start = slot.className;
    }
    page.append(compare);
  }
  if (task.method === '制作') calculator(page, task, context);
  consequences(page, task, context.progress);
  receipt(page, item, task, reward, task.recordId, context.progress);
}

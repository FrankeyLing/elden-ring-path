import {button, node, row} from './elements.js?route148_1';

export function aroundGrace(page, groups, progress, session) {
  if (!groups.length) return;
  const heading = session.current.location.origin ? '附近可取 · ' : '从这里出发 · ';
  page.append(node('h2', heading + groups.length + ' 组来源'));
  if (session.current.location.origin) page.append(node('p', '下列距离从这处赐福算起。选中物品后可比较两种走法。', 'secondary'));
  const methods = new Map();
  for (const group of groups) {
    if (!methods.has(group.method)) methods.set(group.method, []);
    methods.get(group.method).push(group);
  }
  for (const [method, sources] of methods) {
    const section = node('details', '', 'sources');
    section.append(node('summary', method + ' · ' + sources.length + ' 组'));
    function display() {
      if (section.childElementCount > 1) return;
      for (const [index, group] of sources.entries()) {
        const block = node('div', '', 'source');
        if (group.name !== sources[index - 1]?.name) block.append(node('h3', group.name));
        for (const site of group.sites) {
          for (const {target, recordId, name} of site.choices) {
            const used = progress.value('mausoleum', recordId);
            const mark = used ? ' · 本周目已使用' : recordId && progress.value('claim', recordId) ? ' · 已领取' : '';
            const control = row(name, site.meters + ' 米', site.name + mark, 'source', target.siteId);
            control.dataset.item = target.itemId;
            block.append(control);
          }
        }
        section.append(block);
      }
    }
    const expanded = !session.current.view.closedMethods?.includes(method);
    section.open = expanded;
    if (expanded) display();
    section.addEventListener('toggle', () => {
      if (!section.isConnected) return;
      if (section.open) display();
      const closed = new Set(session.current.view.closedMethods);
      if (closed.has(method) !== section.open) return;
      if (section.open) closed.delete(method);
      else closed.add(method);
      session.remember({closedMethods: [...closed]});
    });
    page.append(section);
  }
}

export function rewards(page, groups) {
  const used = groups.filter(group => group.used);
  const found = groups.filter(group => !group.used && !group.items);
  for (const {recordId, name, place, items} of groups.filter(group => group.items)) {
    const card = node('section', '', 'callout warn');
    card.append(node('h3', '核对旧记录 · ' + name),
      node('p', place + '的旧记录把几件物品记在一起。请点开已拿到的物品，分别登记。'));
    for (const item of items) card.append(button(item.name + ' ›', 'item', item.id, 'link'));
    card.append(button('核对完毕，收起旧记录', 'review-claim', recordId));
    page.append(card);
  }
  for (const [name, rows] of [['已用灵庙', used], ['领取记录', found]]) {
    if (!rows.length) continue;
    const details = node('details');
    details.append(node('summary', name + ' · ' + rows.length));
    details.addEventListener('toggle', () => {
      if (!details.open || details.childElementCount > 1) return;
      for (const {name, target, itemId, method, place} of rows) {
        if (target) {
          const link = row(name, '查看 ›', method + ' · ' + place, 'source', target.siteId);
          link.dataset.item = target.itemId;
          details.append(link);
        } else details.append(row(name, '查看 ›', method, 'item', itemId));
      }
    });
    page.append(details);
  }
}

export function resume(page, saved, name) {
  if (!saved) return;
  const entry = button('继续上次行程 · ' + name(saved.itemId), 'resume-trip', null, 'link');
  page.querySelector('.actions')?.after(entry);
}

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

export const planes = {M00: '地表', M01: '地下', M10: '幽影之地'};

// Keep both endpoints in one reading order, including while one of them is being edited.
// 编辑任一端时，手册仍按行程顺序展示起点和终点。
export function itinerary(origin, destination, {edit, note, picking = false} = {}) {
  const box = node('section', '', 'itinerary');
  box.setAttribute('aria-label', '本次行程');
  function stop(label, name, control, detail) {
    const line = node('div', '', 'stop');
    const text = node('div');
    text.append(node(label === '终点' && destination ? 'h1' : 'strong', name));
    if (detail) text.append(node('small', detail));
    line.append(node('span', label), text);
    if (control) line.append(control);
    box.append(line);
  }
  if (origin || !picking) stop('起点', origin?.name ?? '待选择', edit);
  const end = destination ? button('换终点', 'home') : button('选赐福', 'choose-end');
  stop('终点', destination?.name ?? '搜索物品或点地图', picking ? null : end, note);
  return box;
}

export function itemChoice({entry, form}, note, detail) {
  const choice = row(form?.name ?? entry.name, note, detail, 'item', entry.id);
  if (form) choice.dataset.form = form.name;
  return choice;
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

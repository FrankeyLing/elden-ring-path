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

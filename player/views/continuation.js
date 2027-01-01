import {actions, button, node, row, title} from './elements.js?route148_1';
import {mapProjection} from './geometry.js?well148_1_1';
import {routeGrant} from '../platform/passages.js';
import {consequences, departure, showDeparture, prepare, receipt} from './methods.js?route148_1';

export function todo(page, item, progress) {
  const key = item.todoId ?? item.id;
  const saved = progress.value('todo', key) === true;
  const mark = button(saved ? '移出待办' : '加入待办', 'todo', key, 'link');
  mark.setAttribute('aria-pressed', String(saved));
  page.append(mark);
}

export function checklist(page, progress) {
  const ids = progress.marked('todo');
  page.append(node('h2', '我的待办 · ' + ids.length));
  if (!ids.length) page.append(node('p', '查到目标后点“加入待办”，接着找下一件时会优先查这些目标。', 'secondary'));
  for (const id of ids) {
    const line = node('div', '', 'todo');
    const {itemId, form} = progress.todoTarget(id);
    const open = row(progress.name(id, 'todo'), '查取法 ›', '', 'item', itemId);
    if (form) open.dataset.form = form;
    line.append(open, button('移出', 'todo', id, 'link'));
    page.append(line);
  }
}

export function nextButton(page, detail, atPickup = false) {
  if (detail.state !== 'resolved' || detail.site.access.level === 'recorded') return;
  const options = actions();
  if (atPickup) options.append(button('设为起点', 'from-site', detail.site.siteId));
  if (detail.site.access.routeId) options.append(button('接着找', 'nearby', detail.site.siteId));
  if (options.childElementCount) page.append(options);
}

function description(entry, fromGrace) {
  const {junction, backtrack, saved, origin} = entry;
  if (fromGrace) return '从「' + origin.name + '」出发。';
  const turn = junction.marker ? '在第 ' + junction.marker + ' 个标记转向' : '从岔口转向';
  const back = backtrack >= 0.5 ? '沿原路折返约 ' + Math.round(backtrack) + ' 米，' : '';
  const saving = saved >= 0.5 ? '比先回赐福再出发少走约 ' + Math.round(saved) + ' 米。' : '';
  return back + turn + entry.place + '。' + saving;
}

export const keyOf = entry => entry.siteId + '/' + entry.target.itemId;

function linework(parts, project) {
  return parts.filter(part => part.points.length > 1)
    .map(part => ({kind: part.reverse ? 'return' : 'walk', points: part.points.map(project)}));
}

export function plot(map, entry, plane, keepCamera) {
  const {origin, parts, projectionAnchor, site, junction} = entry;
  const pins = [], lines = [];
  const base = origin.position;
  const project = base?.layer === plane && projectionAnchor && mapProjection(base, projectionAnchor);
  if (project) {
    lines.push(...linework(parts, project));
    pins.push({id: 'departure', label: '当前出发位置', kind: 'start', point: project(parts[0].points[0])});
    if (entry.backtrack > 0) pins.push({id: 'junction', label: '在此转向', kind: 'fork', point: project(junction.position)});
  }
  if (site.position.layer === plane) pins.push({id: 'arrival', label: entry.name, kind: 'end', point: site.position.point});
  map.setLines(lines);
  map.setPins(pins);
  if (!keepCamera && pins.length) map.fit([...pins.map(p => p.point), ...lines.flatMap(l => l.points)], {padding: 55, maxZoom: 6});
}

export function plotDetour(map, result, keepCamera) {
  const {point, label, detour} = result.obstruction;
  const project = mapProjection(result.origin.position, detour.anchor);
  const lines = linework(detour.parts, project);
  const pins = [
    {id: 'obstruction', label, kind: 'danger', point, primary: true},
    {id: 'detour', label: '绕行入口', kind: 'fork', point: detour.entrance, primary: true},
    ...detour.steps.flatMap(cue => cue.drop ?? []),
    {id: 'ledge', label: '上沿停步处', kind: 'end', point: detour.ledge, primary: true},
    {id: 'departure', label: '当前出发位置', kind: 'start', point: project(detour.parts[0].points[0])},
  ];
  map.setLines(lines);
  map.setPins(pins);
  if (!keepCamera) map.fit([...pins.map(p => p.point), ...lines.flatMap(l => l.points)], {padding: 55, maxZoom: 6});
}

function origins(page, fromGrace, grace) {
  const choices = actions();
  for (const [id, name] of [['here', '我还在原处'], ['grace', '从「' + grace.name + '」出发']]) {
    const chosen = (id === 'grace') === !!fromGrace;
    const option = button(name, 'standing', id, chosen ? 'primary' : '');
    option.setAttribute('aria-pressed', String(chosen));
    choices.append(option);
  }
  page.append(choices);
}

function instruction(cue) {
  const step = node('details');
  if (cue.drop) step.id = cue.drop.id;
  step.append(node('summary', cue.title), node('p', cue.hint));
  if (cue.next) step.append(node('p', cue.next));
  if (cue.lost) step.append(node('p', cue.lost, 'secondary'));
  return step;
}

function detourOption(page, path, expanded) {
  const toggle = button(expanded ? '收起绕行路线' : '绕行回到上层 · 约 ' + Math.round(path.meters) + ' 米', 'detour');
  toggle.setAttribute('aria-expanded', String(expanded));
  page.append(toggle);
  if (!expanded) return;
  const back = Math.round(path.backtrack);
  const turn = back ? '沿青色线折返约 ' + back + ' 米到绕行入口。' : '从绕行入口出发。';
  page.append(node('p', turn + '沿金色线接上第 ' + path.first + ' 步，走到第 ' + path.last + ' 步，在落差上沿停下。', 'callout'));
  for (const cue of path.steps) {
    if (cue.drop) page.append(node('p', cue.drop.label + '，跳下后无法原路返回。', 'secondary'));
  }
  for (const [index, cue] of path.steps.entries())
    page.append(instruction({...cue, title: (path.first + index) + ' · ' + cue.title}));
}

export function suggestions(page, current, fromGrace, result, preview) {
  page.replaceChildren(...title('接着找', current.item.name, current.site.name));
  origins(page, fromGrace, current.origin);
  if (!result) {
    page.append(node('p', '正在核对岔口、方向和换层位置…'));
    return;
  }
  const {checked, total, state, rows, fallback, obstruction} = result;
  if (obstruction) {
    const caption = obstruction.label + ' · ' + obstruction.reason;
    page.append(node('p', caption, 'callout warn'));
    if (obstruction.detour) detourOption(page, obstruction.detour, preview === 'detour');
  }
  if (fallback.length) {
    page.append(node('h2', fallback[0].local ? '从原赐福重新出发' : '从赐福出发的待办'));
    for (const option of fallback) page.append(row(option.name, option.meters + ' 米',
      '从「' + option.origin.name + '」重新出发', 'fallback', keyOf(option)));
  }
  page.append(node('p', '已查 ' + checked + ' / ' + total + ' 条路线 · 距离包含折返', 'secondary'));
  for (const entry of rows) {
    const selected = preview === keyOf(entry);
    const choice = row('约 ' + Math.round(entry.meters) + ' 米 · ' + entry.name, entry.todo ? '待办' : '查看 ›',
      [entry.place, entry.hint, description(entry, fromGrace)].filter(Boolean).join(' · '), 'junction', keyOf(entry));
    choice.setAttribute('aria-current', String(selected));
    page.append(choice);
    if (selected) {
      for (const text of entry.requirements) page.append(node('p', text));
      page.append(actions(button('就去这里', 'follow', keyOf(entry), 'primary')));
    }
  }
  if (state === 'empty' && !fallback.length && !obstruction) page.append(node('p', '从这里暂时接不上完整的路线，可以换到赐福出发或直接搜索。'));
  if (state === 'retry') page.append(node('p', '有一段路没能读取，已保留查到的结果。', 'callout warn'));
  if (result.cursor) page.append(actions(button(state === 'retry' ? '原处重试' : '继续查询', 'more')));
  page.append(button('返回原目标', 'back', null, 'link'));
}

export function follow(page, current, entry, fromGrace, progress) {
  const {item} = current;
  const {grant, reward} = routeGrant(current, entry.keysOnRoute);
  page.replaceChildren(...title(item.name, '接续路线 · 约 ' + Math.round(entry.meters) + ' 米', entry.place),
    node('p', description(entry, fromGrace), 'callout'));
  showDeparture(page, departure(grant));
  prepare(page, grant, reward);
  consequences(page, grant, progress);
  let turn = false;
  for (const part of entry.parts) {
    if (part.reverse && !turn) {
      page.append(node('h2', '沿青色线返回岔口'));
      turn = true;
    } else if (!part.reverse && turn) {
      page.append(node('h2', '在岔口接上金色线'));
      turn = false;
    }
    for (const cue of part.cues ?? []) page.append(instruction(cue));
    if (part.action) page.append(node('p', part.action, 'callout warn'));
  }
  page.append(node('h2', '领取方式'));
  receipt(page, item, grant, reward, current.recordId, progress);
  nextButton(page, current);
  page.append(button('查看从赐福出发的完整攻略', 'local-guide', null, 'link'));
}

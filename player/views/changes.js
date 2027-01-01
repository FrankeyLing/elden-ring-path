import {actions, button, node} from './elements.js?route148_1';

const kinds = {
  grace: ['赐福', '已点亮', '未点亮'],
  mechanism: ['机关', '已确认通行', '已取消确认'],
  claim: ['领取', '已领取', '未领取'],
  todo: ['待办', '已加入', '已移出'],
  mausoleum: ['灵庙', '', '未使用'],
  journey: ['行程', '', '已清除地标'],
};

function describe({kind, id, before, after}, labels, name, mode) {
  const [category, yes, no] = kinds[kind];
  const group = labels.get(id);
  const title = kind === 'mausoleum' ? group?.place :
    kind === 'claim' ? [group?.name, group?.place].filter(Boolean).join(' · ') : group?.name ?? name(id, kind);
  const row = node('li');
  row.append(node('strong', title ? category + ' · ' + title : category));

  function state(value) {
    if (value === null) return '无记录';
    if (value === false) return no;
    if (kind === 'mausoleum') return '已复制「' + name(value) + '」';
    if (kind === 'journey') return group.marks.get(value);
    return yes;
  }
  const line = (label, value) => row.append(node('div', label + '　' + state(value), 'secondary'));
  if (mode === 'keep') line('保留', before);
  else if (mode === 'restore') {
    line('当前', before);
    line('撤销后', after);
  } else if (before === after) line('两边相同', before);
  else {
    line(mode === 'pending' ? '已保存' : '本机原值', before);
    line(mode === 'pending' ? '本页暂存' : '导入文件', after);
  }
  return row;
}

function group(title, rows, mode, labels, name) {
  const section = node('section');
  const list = node('ol');
  const more = node('button', '', 'link');
  more.type = 'button';
  section.append(node('h3', title + ' · ' + rows.length), list, more);
  let position = 0;
  function showMore() {
    const next = Math.min(position + 20, rows.length);
    const batch = rows.slice(position, next).map(row => describe(row, labels, name, mode));
    list.append(...batch);
    if (position) {
      batch[0].tabIndex = -1;
      batch[0].focus();
    }
    position = next;
    more.hidden = position === rows.length;
    more.textContent = '继续查看余下 ' + (rows.length - position) + ' 项';
  }
  more.onclick = showMore;
  showMore();
  return section;
}

// Look up player-facing names on expansion. The progress module has already classified every row.
// 展开时才查地点名称。分组沿用进度模块的结论，页面不重新判断冲突。
function disclosure(title, groups, progress, request) {
  const box = node('details', '', 'change-list');
  box.setAttribute('aria-live', 'off');
  const status = node('p', '正在读取地点…', 'secondary');
  box.append(node('summary', title), status);
  async function expand() {
    if (!box.open) return;
    box.removeEventListener('toggle', expand);
    try {
      const rows = groups.flatMap(([, rows]) => rows)
        .filter(row => ['claim', 'mausoleum', 'journey'].includes(row.kind))
        .map(({kind, id, before, after}) => ({kind, id, before, after, value: after || before}));
      const entries = rows.length ? await request('ledger', rows) : [];
      if (!box.isConnected) return;
      const labels = new Map(entries.map(entry => [entry.recordId, entry]));
      status.replaceWith(...groups.filter(([, rows]) => rows.length)
        .map(([heading, rows, mode]) => group(heading, rows, mode, labels, progress.name)));
    } catch {
      status.textContent = '暂时无法读取地点。收起后重新展开可再试一次。';
      box.addEventListener('toggle', expand);
    }
  }
  box.addEventListener('toggle', expand);
  return box;
}

export function importDetails({differences}, progress, request, mode) {
  const title = mode === 'pending' ? '查看两页差异' : '查看导入差异';
  return disclosure(title + ' · ' + differences.length + ' 项', [
    ['冲突', differences.filter(row => row.conflict), mode],
    ['自动合并', differences.filter(row => !row.conflict), mode],
  ], progress, request);
}

export function resolveDraft(summary, progress, request, changed) {
  const dialog = node('dialog', '', 'draft-review');
  const title = node('h2', changed ? '进度又有变化，请重新核对' : '两页的记录有冲突');
  title.id = 'draft-heading';
  dialog.setAttribute('aria-labelledby', title.id);
  const cancel = button('暂不合并', 'cancel-pending', null, 'link');
  cancel.autofocus = true;
  dialog.append(title,
    node('p', '这 ' + summary.conflicts + ' 项记录以哪一页为准？其他修改会自动合并。'),
    importDetails(summary, progress, request, 'pending'),
    actions(button('采用已保存的记录', 'merge-pending', 'local'),
      button('采用本页暂存', 'merge-pending', 'incoming'), cancel));
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue);
    }, {once: true});
    dialog.addEventListener('click', event => {
      const action = event.target.closest('[data-action]');
      if (!action) return;
      event.stopPropagation();
      dialog.close(action.dataset.id || '');
    });
    dialog.showModal();
  });
}

export function undoDetails({restore, protectedEdits}, progress, request) {
  const title = '预览撤销 · 恢复 ' + restore.length + ' 项，保留 ' + protectedEdits.length + ' 项';
  return disclosure(title, [
    ['保留后续修改', protectedEdits.map(({kind, id, value}) => ({kind, id, before: value})), 'keep'],
    ['恢复到导入前', restore.map(({kind, id, value}) => ({kind, id,
      before: progress.value(kind, id), after: value})), 'restore'],
  ], progress, request);
}

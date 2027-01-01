import {actions, button, node, title} from './elements.js?route148_1';
import {rewards} from './directory.js?route148_1';
import {checklist} from './continuation.js?well148_1_1';
import {importDetails, undoDetails} from './changes.js?route148_1';
import {previewUndo} from '../../core/dist/progress/index.js';

function summary({groups, conflicts}) {
  const {graces, mechanisms, claims, journeys} = groups;
  return node('p', '本次涉及的记录　赐福 ' + graces + ' · 机关 ' + mechanisms + ' · 领取 ' + claims +
    ' · 行程和待办 ' + journeys + (conflicts ? '，其中 ' + conflicts + ' 项有冲突。' : '。'));
}

function resolution(choice) {
  return node('p', choice === 'local' ? '全部冲突均已保留本机记录。' : '全部冲突均已采用导入文件。');
}

export function records({page, progress, request, render, report, session}) {
  const {shelf} = progress;
  let profiles = [], review, serial = 0;

  function showReview() {
    const box = node('section', '', 'review');
    box.setAttribute('role', 'status');
    if (!review) return box;
    if (review.status === 'empty') {
      box.append(node('p', '此浏览器没有找到这版地图的旧记录。可以在原设备上导出进度，再选择“导入文件”。'));
    } else if (review.legacy) {
      const count = review.legacy.records.length;
      const message = review.status === 'saved' ? '已单独保存为「' + review.name + '」' :
        review.profile ? '已接续过这份旧记录，保留之后的修改' : '暂时找不到能接续的记录';
      box.append(node('h2', message));
      if (review.status === 'saved') box.append(summary(review.summary));
      if (count) box.append(node('p', '有 ' + count + ' 项需要核对，清单保留了旧记录和原因。'),
        button('导出待核对清单', 'legacy-report'));
      const current = progress.store.state.view;
      if (review.profile && (review.profile.characterId !== current.characterId || review.profile.cycleId !== current.cycleId))
        box.append(button('打开接续周目', 'legacy-open', null, 'primary'));
    } else if (review.status === 'choice') {
      box.append(node('h2', '两台设备改过相同的记录'),
        node('p', '即将合并到「' + review.name + '」。'), summary(review.summary),
        importDetails(review.summary, progress, request),
        node('p', '请为全部冲突选一次。其他新增记录会自动合并。'),
        actions(button('保留本机', 'merge', 'local'), button('采用导入文件', 'merge', 'incoming', 'primary')));
    } else if (review.status === 'saved' || review.status === 'unchanged') {
      const message = review.status === 'unchanged' ? '没有新记录' : review.other ?
        '已单独保存为「' + review.name + '」' : '已合并到当前周目';
      box.append(node('h2', message), summary(review.summary));
      if (review.summary.conflicts) box.append(resolution(review.choice));
      if (review.summary.differences.length) box.append(importDetails(review.summary, progress, request));
      if (review.other) box.append(node('p', '在下方切换到「' + review.name + '」即可核对该周目的进度和撤销记录。'));
    } else {
      box.append(node('p', review.message || '这次导入没有写入。可以重试并重新核对差异。', 'callout warn'));
      if (shelf.importing) box.append(button('重试导入', 'merge'));
    }
    if (shelf.importing) box.append(button('取消导入', 'cancel-import', null, 'link'));
    return box;
  }

  async function show() {
    const token = ++serial;
    const {view: snapshot, canExport, temporary, pending, saved, status} = progress.store.state;
    if (!canExport || status === 'unavailable') {
      const detail = canExport ? '本次读取失败。可以导出上次读到的进度。' : '请检查浏览器是否允许保存网站数据，再重新读取。';
      const toolbar = actions(button('重新读取周目', temporary ? 'restart' : 'refresh-cycle', null, 'primary'));
      if (canExport) toolbar.append(button('导出上次的进度', 'export'));
      toolbar.append(button('返回', 'back'));
      page.replaceChildren(...title('暂时无法读取本周目', '本周目', detail), toolbar);
      return;
    }
    const total = progress.marked('claim').length;
    const edit = node('input');
    edit.placeholder = '角色与周目名称';
    edit.setAttribute('aria-label', edit.placeholder);
    edit.maxLength = 50;
    edit.id = 'cycle-label';
    const picker = node('input');
    picker.type = 'file';
    picker.hidden = true;
    picker.id = 'cycle-file';
    picker.accept = '.json,application/json';
    picker.onchange = () => { if (picker.files[0]) perform('file', picker.files[0]); };
    const toolbar = actions(button('导出进度', 'export'), button('导入文件', 'import'), button('返回', 'back'));
    const undo = previewUndo(snapshot, 'import');
    page.replaceChildren(...title('本周目', shelf.label(snapshot), '已领取 ' + total + ' 组奖励'),
      toolbar, picker, showReview());
    if (pending && (!saved || temporary))
      page.append(node('p', '本次导出只包含本页暂存的修改。请保留原来的备份，等周目恢复后再合并。'));
    if (shelf.importing) return;
    if (undo.receipt) {
      if (review?.status !== 'saved' || review.other || review.legacy) {
        page.append(node('h2', '上次导入 · ' + shelf.label(snapshot)), summary(undo));
        if (undo.receipt.choice) page.append(resolution(undo.receipt.choice));
      }
      if (undo.restore.length || undo.protectedEdits.length) page.append(undoDetails(undo, progress, request));
      else page.append(node('p', '上次只合并了操作历史，进度没有变化。'));
      if (undo.restore.length) page.append(button('撤销上次导入', 'undo-import', null, 'link'));
      if (undo.protectedEdits.length)
        page.append(node('p', undo.restore.length ?
          '撤销时会保留之后又改过的 ' + undo.protectedEdits.length + ' 项。' :
          '上次导入的记录都已重新修改，本次没有可撤销的项目。'));
    }
    const ledger = node('section');
    page.append(button('查看已点亮的赐福 · ' + progress.marked('grace').length, 'graces', null, 'link'), ledger);
    const markers = progress.marked('mechanism');
    if (markers.length) page.append(node('p', '本周目已确认 ' + markers.length + ' 处机关通行。'));
    checklist(page, progress);
    page.append(button('接续本机旧记录', 'legacy', null, 'link'));
    const diagnostics = node('details');
    diagnostics.append(node('summary', '遇到问题？'),
      node('p', '可以保存本页最近 100 次请求的耗时和结果。文件不含搜索词、角色或收集记录。', 'secondary'),
      button('导出诊断记录', 'diagnostics'));
    page.append(diagnostics);
    const list = node('div');
    page.append(node('h2', '切换周目'), list,
      node('div', '可以先输入名称，再选择重命名、新周目或新角色。', 'secondary'),
      actions(edit, button('重命名', 'rename')), actions(button('新周目', 'new-cycle'), button('新角色', 'new-character')));
    try {
      const rows = await shelf.profiles();
      const claims = progress.marked('claim').map(id => ({kind: 'claim', id, value: true}));
      const copies = progress.usedPlaces().map(id => ({kind: 'mausoleum', id, value: progress.value('mausoleum', id)}));
      const pending = progress.pendingClaims().map(id => ({kind: 'claim', id}));
      if (claims.length || copies.length || pending.length) {
        const groups = await request('ledger', [...claims, ...copies, ...pending]);
        if (token !== serial || !ledger.isConnected) return;
        if (pending.length) ledger.append(node('p',
          '同一组奖励的多个站位只计一次。以下旧记录需要分别核对，暂不计入已领取的组数。', 'secondary'));
        rewards(ledger, groups);
      }
      if (token !== serial || !list.isConnected) return;
      profiles = rows;
      for (const [i, row] of rows.entries()) {
        const control = button(row.name + (row.current ? ' · 当前' : ''), 'switch', i, 'row');
        control.disabled = row.current;
        list.append(control);
      }
    } catch {
      list.append(node('p', '无法读取周目列表，可以先导出当前记录。'));
    }
  }

  async function perform(action, id) {
    const current = progress.store.state.view;
    const name = page.querySelector('#cycle-label')?.value.trim();
    try {
      if (action === 'import') return page.querySelector('#cycle-file').click();
      if (action === 'legacy-report')
        return progress.download(JSON.stringify(review.legacy, null, 2), '交界地行路图-旧记录待核对清单.json');
      if (action === 'refresh-cycle') {
        await progress.store.refresh();
      } else if (action === 'review-claim') {
        if (!progress.pendingClaims().includes(id)) return;
        report((await progress.change('claim', id, false)).status);
        review = null;
      } else if (action === 'legacy-open') {
        await shelf.activate(review.profile);
        review = null;
        session.invalidate();
      } else if (action === 'legacy') review = await shelf.prepare();
      else if (action === 'file') review = await shelf.prepare(id);
      else if (action === 'merge') review = {...await shelf.apply(id), choice: id};
      else if (action === 'cancel-import') {
        shelf.cancel();
        review = null;
      } else if (action === 'undo-import') {
        const result = await progress.undo('import');
        report(result.status);
        review = null;
      } else {
        const next = action === 'switch' ? profiles[id].ids : {
          characterId: action === 'new-character' ? crypto.randomUUID() : current.characterId,
          cycleId: action === 'rename' ? current.cycleId : crypto.randomUUID(),
        };
        await shelf.activate(next, action === 'switch' ? undefined : name || '周目 ' + next.cycleId.slice(0, 8));
        review = null;
        session.invalidate();
      }
    } catch (error) {
      const message = error.code === 'incompatible' ? '此文件来自其他资料版本，尚无可用的对应关系。' :
        error instanceof RangeError ? '文件过大，请检查导出的进度文件。' :
        progress.store.state.pending ? '本次修改尚未保存。请先重试保存。' :
        '无法读取这份记录。请核对文件格式、版本和浏览器存储空间。';
      review = {status: 'error', message};
    }
    if (session.current.location.page === 'cycle') await render(session.current);
  }
  return {show, perform};
}

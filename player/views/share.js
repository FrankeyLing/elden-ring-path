import {actions, button, node, title} from './elements.js';

export function instructions(detail, walk) {
  const {item, site, grant, reward} = detail;
  const {plan, steps, origin} = walk;
  const lines = [item.name + ' · ' + site.name,
    '从「' + origin.name + '」出发，步行约 ' + plan.meters + ' 米。',
    ...grant.requirements, ...grant.details.flags, grant.details.warning];
  let last;
  for (const [i, step] of steps.entries()) {
    if (last !== step.routeId) {
      last = step.routeId;
      lines.push('\n' + (step.level || '路线'));
    }
    lines.push((i + 1) + '. ' + step.title, step.hint, step.next, step.lost);
  }
  lines.push('\n领取方式', reward?.action || grant.action, reward?.finish || grant.finish);
  return lines.filter(Boolean).join('\n');
}

function copyBox(label, text) {
  const box = node('section', '', 'copy-box');
  const area = node('textarea');
  area.setAttribute('aria-label', label);
  area.readOnly = true;
  area.value = text;
  const copy = node('button', '复制' + label);
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    area.select();
    try {
      await navigator.clipboard.writeText(area.value);
      copy.textContent = '已复制' + label;
    } catch {
      copy.textContent = '已选中，请手动复制';
    }
  });
  box.append(area, copy);
  return box;
}

export function sharePanel(page, detail, walk) {
  const info = node('details', '', 'share');
  const link = new URL(location.pathname, location.href);
  if (walk.plan.share) link.searchParams.set('share', walk.plan.share);
  const accessible = link.protocol === 'https:' && walk.plan.share && link.href.length <= 4096;
  info.append(node('summary', accessible ? '分享原路线' : '复制文字走法'));
  info.addEventListener('toggle', () => {
    if (!info.open || info.childElementCount > 1) return;
    if (accessible) info.append(copyBox('原路线链接', link.href));
    else info.append(node('p', !walk.plan.share || link.protocol !== 'https:' ?
      '当前版本仅供本地查阅，可以复制文字走法。' : '完整链接太长，可以复制文字走法。', 'secondary'));
    info.append(copyBox('文字走法', instructions(detail, walk)));
  });
  page.append(info);
}

export function sharedNotice(page, plan) {
  const result = node('section', '', 'callout' + (plan.reasons.length ? ' warn' : ''));
  result.append(node('strong', plan.reasons.length ? '原路线 · 仅供预览' : '朋友分享的原路线'));
  for (const reason of plan.reasons) result.append(node('p', reason));
  result.append(actions(button('按我的进度找路', 'replan', null, 'primary')));
  page.append(result);
}

export function unavailable(page, detail) {
  const message = {
    restricted: '当前资料仅供本机查阅，无法还原公开链接。',
    invalid: '链接中的路线信息有误。',
    'choose-target': '原来的领取点已撤回，请重新选择地点。',
    unavailable: '原路线已无法还原。你可以使用当前资料前往同一个地点。',
  }[detail.state];
  const choices = actions(button('回到地图', 'home'));
  if (detail.target) choices.prepend(button('按我的进度找路', 'replan', null, 'primary'));
  if (detail.alternative) choices.prepend(button('选择其他地点', 'item', detail.alternative));
  page.replaceChildren(...title('原路线暂不可用', '分享', message), choices);
}

export function passagePrompt({id, label, open}) {
  if (id === 'flag:13000800') {
    const reminder = '请先击败“黑剑”玛利喀斯，完成灰城转场。';
    return {text: open ? '本周目已完成灰城转场。' : reminder, reminder,
      action: open ? '已完成转场 · 撤销' : '确认已击败并完成转场'};
  }
  if (id === 'gelmir:entrance-lift-used' || id === 'flag:10000514') {
    const used = id === 'gelmir:entrance-lift-used';
    const reminder = '请先核对' + label + '。';
    return {text: open ? '本周目已确认升降机可用。' : reminder, reminder,
      action: open ? '已确认可用 · 撤销' : used ? '确认已从入口乘梯下行' : '确认已从下层启动升降机'};
  }
  if (id === 'leyndell:pre-ash') {
    const reminder = '这条路线只在王城化灰前可走。';
    return {text: open ? '已确认王城尚未化灰。' : reminder, reminder,
      action: open ? '王城尚未化灰 · 撤销' : '确认王城尚未化灰'};
  }
  if (id === 'manor:drawing-room-access') {
    const reminder = '请先取得客房钥匙。如果已经从走廊打开通往暗道的客房门，也可以直接进入。';
    return {text: open ? '本周目已确认可以从走廊进入客房。' : reminder, reminder,
      action: open ? '已确认 · 撤销' : '确认有钥匙或门已开'};
  }
  if (id === 'rold_medallion') {
    const reminder = '乘坐洛德大升降机前，请确认' + label + '。';
    return {text: open ? '本周目' + label + '。' : reminder, reminder,
      action: open ? '已取得 · 撤销' : '确认已取得'};
  }
  return {text: '途中经过' + label + '。', reminder: '请核对' + label + '是否已解除。',
    action: open ? '本周目已解除 · 撤销' : '确认本周目已解除'};
}

// Personal confirmations change the current walk, never the shared route or the source record.
// 本周目确认只改变当前指引，保留原路线和来源记录供分享与撤销。
export function confirmedGate(gate) {
  return {title: gate.label + '已打开', hint: '本周目已经确认，可以继续通行。',
    lost: '若此处仍被封锁，请返回全部步骤，撤销开门记录。'};
}

// Gate instructions already supply the cost. Retain route directions and actual key pickups.
// 机关步骤已经给出消耗量。其余方向提示和领取钥匙本身的说明要保留。
function withoutCost(text, keys) {
  return text?.split(/(?<=。)/u).filter(sentence => {
    const cost = sentence.match(/(?:用|带|需要|准备|消耗)\s*[一二两12]\s*把(魔?石剑钥匙)/u);
    return !cost || !keys.some(key => key.name === cost[1]);
  }).join('');
}

export function routeRequirements(lines, keys) {
  return keys.length ? lines.map(line => withoutCost(line, keys)).filter(Boolean) : lines;
}

export function routeGrant({grant, reward}, keys) {
  if (!keys.length) return {grant, reward};
  const supplies = rows => rows?.filter(need => !keys.some(key => key.itemId === need.itemId));
  const details = grant.details;
  return {
    grant: {...grant, notice: withoutCost(grant.notice, keys), equipment: supplies(grant.equipment),
      requirements: routeRequirements(grant.requirements, keys), action: withoutCost(grant.action, keys),
      details: {...details, needs: supplies(details.needs)}},
    reward: reward && {...reward, action: withoutCost(reward.action, keys), needs: supplies(reward.needs)},
  };
}

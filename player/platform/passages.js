export const beluratStairs = 'belurat:first-stairs-intact';

const crystalEnds = [
  'grace_liurnia_of_the_lakes_main_east_gate_bridge_trestle',
  'grace_liurnia_of_the_lakes_main_raya_lucaria_crystal_tunnel',
];

// A landing can break and a multiplayer barrier can return during the same cycle.
// 石板可能塌陷，联机雾墙也可能重现。这些状态只在当前行程内有效。
export const tripChecks = new Map([
  [beluratStairs, ['grace_shadow_realm_belurat_gaol']],
  ['frenzied-flame:floor-intact', [
    'grace_leyndell_royal_capital_subterranean_shunning_grounds_frenzied_flame_proscription',
  ]],
  ['session:crystal-north', crystalEnds],
  ['session:solo-play', [
    ...crystalEnds,
    'grace_caelid_gael_tunnel',
    'grace_volcano_manor_main_subterranean_inquisition_chamber',
    'grace_farum_dragon_temple_lift',
    'grace_mountaintops_main_cave_of_forlorn',
  ]],
]);

// The four seal events move the player between two distinct landings.
// Keep them out of walking distances, including when both graces are lit.
// 四个封印事件都会改变玩家的位置。即使两端都已点亮，也不能把这段计入步行里程。
const academy = 'grace_main_academy_gate';
const seals = [
  {id: 'grace_liurnia_of_the_lakes_main_south_raya_lucaria_gate', name: '南门',
    enter: '从南门赐福向北偏东找封印。穿过后向西北走到学院正门口。',
    leave: '从学院正门口向东南找封印。穿过后向南偏西走到南门赐福。'},
  {id: 'grace_liurnia_of_the_lakes_bellum_highway_east_raya_lucaria_gate', name: '东门',
    enter: '从东门赐福向南偏东找桥头封印。穿过后向西南走到学院正门口。',
    leave: '从学院正门口向东北找封印。穿过后向西北走到东门赐福。'},
];

// The key on the chandelier is for Thops. Both pickups share the same catalog item.
// 吊灯上的钥匙要交给托普斯。两把钥匙共用目录项，必须指定湖区的领取地点。
export const academyKey = {item: 'item_academy_glintstone_key', source: 'src-4062eb33cec581f99da3'};

export function academyPassage(from, to, departures, arrivals, range) {
  const reachesGate = side => side.costs.has(academy) || side.conditional.has(academy);
  const leaving = reachesGate(departures);
  if (leaving === reachesGate(arrivals)) return;

  // Search towards the outside gate on entry and away from it on departure.
  // 入校时从起点顺查到外门，离校时从终点反查到外门。
  const outside = leaving ? to : from;
  const atGate = seals.find(g => g.id === outside);
  const inside = {id: academy, name: '正门口', inside: true};
  const before = gate => ({...gate, from, to: gate.id});
  const after = gate => ({...gate, from: gate.id, to});
  const route = gates => leaving ? [before(inside), ...gates.map(after)] : [...gates.map(before), after(inside)];
  if (atGate) return route([atGate]);
  const reach = range(outside, leaving);
  if (!reach.complete) return;
  const gates = [];
  for (const gate of seals) {
    const meters = reach.costs.get(gate.id)?.meters;
    if (meters !== undefined) gates.push({...gate, meters: Math.round(meters)});
    else if (reach.guided.has(gate.id)) gates.push({...gate, guided: true});
    else if (reach.conditional.has(gate.id) || reach.guidedPreview.has(gate.id))
      gates.push({...gate, conditional: true});
  }
  const rank = gate => gate.conditional ? 2 : gate.guided ? 1 : 0;
  gates.sort((a, b) => rank(a) - rank(b) || (a.meters ?? 0) - (b.meters ?? 0));
  if (gates.length) return route(gates);
}

// The lower landing is a safe preview endpoint. It never certifies the climb.
// 下层落脚点只供预览。返程上桥的走法仍未核实。
export function gapApproach(from, to) {
  if (from !== 'grace_rauh_ancient_ruins_west' || to !== 'grace_rauh_ancient_ruins_east') return;
  return {
    text: '从西方赐福沿实线走约 376 米就到断桥下层。东侧桥面高出约 12 米，无法沿原路跳回去。请在实线尽头停步。',
    trail: {routeId: 'walk-4131e1119c6e94', part: 0, point: 113,
      anchor: 'e2fa959dc65819c6ff340dcf', landmark: '断桥下层'},
  };
}

// The same gate has a different approach on each side of the capital's transformation.
// 王城化灰后，通往同一座传送门的起点和桥面轨迹都会改变。
const towerDoor = '传送到塔外后，持玛莲妮亚的大卢恩推开塔门，再乘升降机上塔。';
const royalBridge = {
  title: '王城 · 使用神授桥的传送门',
  text: '先从城寨一楼乘升降机上桥。离开赐福后向西上台阶，再往南走到传送门。如果王城已化为灰城，就从啜泣半岛归还塔的宝箱传送到灰城神授桥。' + towerDoor,
  start: 'grace_leyndell_royal_capital_main_divine_bridge',
  trail: {routeId: 'walk-7a3d5dc88295dd', part: 0, point: 35,
    anchor: 'a25b69a71ecbc776a80a262c', landmark: '神授桥传送门'},
};
const ashenBridge = {
  title: '灰城 · 使用神授桥的传送门',
  text: '灰城的升降机已经停用。打开啜泣半岛归还塔顶的宝箱，传送到神授桥。离开赐福后向南走，往西登上桥面，再向南走到传送门。' + towerDoor,
  start: 'grace_leyndell_royal_capital_leyndell_ashen_capital_divine_bridge',
  trail: {routeId: 'walk-9a6b7a47bd5391', part: 0, point: 29,
    anchor: '595663d05fddf42ad0971cc2', landmark: '神授桥传送门'},
};

function towerEntrance(from, opened) {
  if (from === royalBridge.start) return royalBridge;
  if (from === ashenBridge.start || new Set(opened).has('flag:13000800')) return ashenBridge;
  return royalBridge;
}

// Explain a verified way in without creating a walking edge or changing progress.
// 只说明已核实的进入方式，保留步行路网和玩家进度。
const entrances = new Map([
  ['grace_roundtable_hold_main_table_of_lost_grace', {
    title: '传送至圆桌厅堂',
    text: '接受梅琳娜的邀请后，就可以从游戏地图传送到大赐福。',
  }],
  ['grace_fractured_marika', {
    title: '穿过黄金雾',
    text: '从灰城的艾尔登宝座走向黄金雾。击败拉达冈和艾尔登之兽后，赐福就会出现在濒毁玛莉卡附近。',
    start: 'grace_ashen_elden_throne',
    trail: {routeId: 'walk-f935ae4217e8b8', part: 1, point: 2,
      anchor: '02ab2a9c3132c9617040cac8', landmark: '黄金雾前'},
  }],
  ['grace_farum_dragonlord_placidusax', {
    title: '在浮空遗迹上躺下',
    text: '从「大桥侧边」乘升降机下行，再沿浮空遗迹逐层落下。走到空着的石槽，按提示躺下就会进入战场。击败“龙王”普拉顿桑克斯后，场内的赐福才会出现。',
    start: 'grace_beside_great_bridge',
    trail: {routeId: 'walk-cb378305dbaee8', part: 11, point: 2,
      anchor: 'a6fc50b409b8c4af0487b455', landmark: '浮空遗迹上的躺下处'},
  }],
  ['grace_limgrave_stormhill_divine_tower_of_limgrave', {
    title: '从断桥尽头传送到塔外',
    text: '首次开门需要葛瑞克的大卢恩。击败“接肢”葛瑞克后，从「宁姆格福神授塔（桥上）」出发，绕过桥上的三名巨人，在断桥尽头使用单向传送门到达塔外。沿桥往前走，推开塔门，乘升降机上行，出梯后继续往前走到赐福。',
    returnNote: {
      title: '从游戏地图返回塔桥',
      text: '断桥上的传送门只能通往塔外。如果已点亮「宁姆格福神授塔（桥上）」，就可以在允许传送时从游戏地图选择这处赐福。否则可以先传送到史东薇尔城内已点亮的赐福，再前往塔桥。',
    },
    start: 'grace_limgrave_stormhill_limgrave_tower_bridge',
    trail: {routeId: 'walk-1d0cced15dc66d', part: 0, point: 35,
      anchor: '40669f427984161ab5f19d0f', landmark: '断桥传送门'},
  }],
  ['grace_caelid_greyoll_s_dragonbarrow_isolated_divine_tower', towerEntrance],
  ['grace_ainsel_river_main_astel_naturalborn_of_the_void', {
    title: '从大回廊乘石棺',
    text: '从大回廊往西下台阶，跳过断口，沿石梁和平台逐层落到回廊底部。沿河往南走到瀑布边，躺进石棺。传送到洞窟后，沿通道往北走，击败“黑暗弃子”艾丝缇后就能点亮赐福。',
    start: 'grace_grand_cloister',
    trail: {routeId: 'walk-342841a79879e6', part: 5, point: 28,
      anchor: 'b8fdf22131730d5501c3fbd5', landmark: '瀑布边的石棺'},
  }],
  ['grace_scadu_altus_main_finger_birthing_grounds', {
    title: '敲响大教堂地下的吊钟',
    text: '完成尤弥尔的两次鸣钟委托，拿到第三张地图。从赐福往南进教堂，等尤弥尔离座后调查座椅。沿暗道爬下长梯，往北走到石台中央敲钟。传送到指头产房后，击败“指头之母”梅蒂尔就能点亮赐福。',
    start: 'grace_scadu_altus_main_cathedral_of_manus_metyr',
    trail: {routeId: 'walk-44ad1faef1cdb7', part: 3, point: 26,
      anchor: 'a873e7eeb6c070d9dde7de55', landmark: '地下吊钟'},
  }],
  [ashenBridge.start, {
    title: '从归还塔传送',
    text: '灰城的神授桥升降机已经停用。前往啜泣半岛的归还塔，打开塔顶的传送宝箱。',
  }],
  ['grace_scadu_altus_main_behind_the_fort_of_reprimand', {
    title: '从城前镇骑灵马借气流上崖',
    text: '从城前镇一侧找崖下的两股气流。若第一股气流被封印，可到气流东偏北约 35 米的坡上击碎石堆。两次起跳之间要经过岩台，起跳和落脚处尚未核实。',
    start: 'grace_castle_front',
  }],
  ['grace_deep_siofra_well', {
    title: '从希芙拉河乘升降机',
    text: '从地下的希芙拉河沿河往北，在出口井下方用两把石剑钥匙解除石像封印，再乘升降机回到桂奥尔龙墓。',
  }],
]);

export function entranceFor(id, {from, isolated = true, opened} = {}) {
  if (isolated) {
    const note = entrances.get(id);
    return typeof note === 'function' ? note(from, opened) : note;
  }
  // A one-way gate only explains the exact return trip to its origin.
  // 单向门的返程提示只适用于从门的另一端返回原起点的行程。
  const entry = entrances.get(from);
  if (entry?.start === id) return entry?.returnNote;
}

export function passagePrompt({id, label, open}) {
  if (id === 'flag:21010500') return {
    text: '保藏库六楼的机关已启动，巨人标本已升起。',
    blocked: '巨人标本已经升起，从三楼走廊跳上标本通往四楼的路已断开。',
    receipt: '本周目已领取珍珠龙徽护符＋３。若领取记录有误，请在护符攻略中撤销。',
    action: open ? '撤销机关记录' : '确认已升起标本'
  };
  if (id === 'session:crystal-north') {
    const reminder = '请等漫步灵庙走到湖岸北边，再确认崖脚这段路已经让开。灵庙往回走时，请先停步。';
    return {text: open ? '本次已确认漫步灵庙在北边。通过湖岸前请再看一眼灵庙的位置。' : reminder, reminder,
      action: open ? '灵庙已折返或看不清 · 撤销确认' : '确认灵庙已向北走开'};
  }
  if (id === 'session:solo-play') {
    const reminder = '请先结束多人联机，等雾墙消失后再通过。';
    return {text: open ? '本次行程已确认单人通行。' : reminder, reminder,
      action: open ? '本次已结束联机 · 撤销确认' : '确认当前没有多人联机'};
  }
  if (id === 'flag:18000850') {
    const reminder = '从求学洞窟走回漂流墓地时，请先击败教学首领，等战场雾门消失。';
    return {text: open ? '求学洞窟的战场已解封。' : reminder, reminder,
      action: open ? '已击败教学首领 · 撤销' : '确认已击败教学首领'};
  }
  if (id === 'flag:18000542') {
    const reminder = '请确认本周目已从教学坑一侧打开通往漂流墓地的双扇门。';
    return {text: open ? '教学坑的双扇门已打开。' : reminder, reminder,
      action: open ? '双扇门已打开 · 撤销' : '确认已从教学坑一侧开门'};
  }
  if (id === 'flag:11000546') {
    const reminder = '请确认本周目已从城寨一楼的大厅推开通往庭院的双扇门。';
    return {text: open ? '城寨一楼通往庭院的双扇门已打开。' : reminder, reminder,
      action: open ? '双扇门已打开 · 撤销' : '确认已从大厅一侧开门'};
  }
  if (id === 'flag:1042368540') {
    const reminder = '请先确认漂流墓地升降机上方的石门已经打开。';
    return {text: open ? '漂流墓地的石门已打开。' : reminder, reminder,
      action: open ? '石门已打开 · 撤销' : '确认石门已打开'};
  }
  if (id === 'flag:13000570' || id === 'flag:1050560570') {
    const place = id === 'flag:13000570' ? '龙教堂升降机' : '安身洞窟';
    const reminder = `首次前往${place}时，请用两把石剑钥匙解除入口封印。`;
    return {text: open ? `${place}的入口已解封。` : reminder, reminder,
      action: open ? '入口已解封 · 撤销' : '确认已解除入口封印'};
  }
  if (id === 'flag:16008546') {
    const reminder = '返回前请确认已从迎宾厅内侧推开露台门。长梯上方无法从外侧开门。';
    return {text: open ? '迎宾厅的露台门已打开。' : reminder, reminder,
      action: open ? '露台门已打开 · 撤销' : '确认已从迎宾厅内侧开门'};
  }
  if (id === 'flag:35000800') {
    const reminder = '请先在弃置恶兆的大教堂击败“恶兆之子”蒙格。';
    return {text: open ? '大教堂的战场已解封。' : reminder, reminder,
      action: open ? '已击败蒙格 · 撤销' : '确认已击败蒙格'};
  }
  if (id === 'flag:35000504') {
    const reminder = '请确认大教堂暗道内的封印已消失。如果封印挡路，请先在王城击败赐福王蒙葛特。';
    return {text: open ? '大教堂的暗道已经解封。' : reminder, reminder,
      action: open ? '暗道已解封 · 撤销' : '确认蒙葛特封印已解除'};
  }
  if (id === beluratStairs) {
    const reminder = '请先确认贝瑞特监牢第一处楼梯完好。台阶会在脚下坍塌，你会落到约 12 米下方。请先补足生命值。如果楼梯已经坍塌，请停在断口。';
    return {text: open ? '本次已确认楼梯完好。落地后无法原路返回。' : reminder, reminder,
      action: open ? '楼梯已塌或看不清 · 撤销确认' : '本次确认楼梯完好'};
  }
  if (id === 'frenzied-flame:floor-intact') {
    const reminder = '这条路要先落在井底的石板上。请在井沿确认石板完整。如果石板已塌陷，请停在井沿。';
    return {text: open ? '本次已确认石板完整。石板塌陷后无法原路返回。' : reminder, reminder,
      action: open ? '本次石板完整 · 撤销确认' : '本次确认石板完整'};
  }
  if (id === 'flag:16008540') {
    const reminder = '请先确认本周目已打开火山官邸的正门。';
    return {text: open ? '火山官邸的正门已打开。' : reminder, reminder,
      action: open ? '正门已打开 · 撤销' : '确认已打开正门'};
  }
  if (id === 'flag:16000850') {
    const reminder = '击败神皮贵族后，艾格雷教堂入口的雾墙才会消失。';
    return {text: open ? '艾格雷教堂的雾门已解除。' : reminder, reminder,
      action: open ? '已击败神皮贵族 · 撤销' : '确认已击败神皮贵族'};
  }
  if (id === 'flag:13000800') {
    const reminder = '请先击败“黑剑”玛利喀斯，完成灰城转场。';
    return {text: open ? '本周目已完成灰城转场。' : reminder, reminder,
      action: open ? '已完成转场 · 撤销' : '确认已击败并完成转场'};
  }
  if (id === 'gelmir:entrance-lift-used' || id === 'flag:10000514' || id === 'flag:39200514' || id === 'flag:11000600') {
    const used = id === 'gelmir:entrance-lift-used';
    const reminder = id === 'flag:11000600'
      ? '如果只从归还塔传送到神授桥，桥上的拉杆无法呼梯。请先从城寨一楼乘升降台到桥上，等平台停稳。'
      : '请先核对' + label + '。';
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
  // Keep the condition verbatim. It may describe a place or a completed action.
  // 通行条件可以是地点名称，也可以是已经完成的动作，所以提示保留原文。
  const reminder = '请核对本周目进度 · ' + label;
  return {text: open ? '本周目已确认 · ' + label : reminder, reminder,
    action: open ? '撤销确认' : '确认已满足条件'};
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

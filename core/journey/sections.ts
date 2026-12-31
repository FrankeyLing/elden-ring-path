import {check, type Path} from './contract.js';
import type {OpenEdition} from '../release/index.js';

type Point = readonly [number, number, number];
type Gap = Readonly<{
  reason?: string;
  mechanism?: {kind: string; flag?: number; stoneswordKeys?: number};
  footholds?: readonly Point[];
}>;
type Trace = Readonly<{
  id: string;
  parts: readonly {points: readonly Point[]}[];
  receipt: {gaps?: readonly Gap[]; approachOnly?: boolean};
  guide: {steps: readonly unknown[]};
}>;

function endpoint(point: Point | undefined): point is Point {
  return point?.length === 3 && point.every(Number.isFinite);
}

function join(previous: Point | undefined, next: Point) {
  check(endpoint(next), 'missing departure');
  if (!previous) return;
  const difference = Math.hypot(...next.map((v, i) => v - previous[i]!));
  check(difference <= .10, 'unverified junction');
}

export const wallWarning = '如果墙面挡住去路，敲一下墙面，等缺口出现后穿过。';

// An illusory wall sits just after its outward marker. Warn before reaching it from the other side.
// 隐藏墙位于去程标记之后，返程要在从另一侧抵达墙面前提示玩家。
function returnSteps(outward: Trace['guide'], back: Trace['guide'], points: number) {
  const steps = back.steps.slice();
  for (const cue of outward.steps) {
    if (!Array.isArray(cue) || cue[7] !== '隐藏墙') continue;
    const approach = points - 2 - cue[1];
    let index = steps.length - 1;
    while (index >= 0) {
      const candidate = steps[index];
      if (Array.isArray(candidate) && candidate[1] <= approach) break;
      index--;
    }
    const step = steps[index];
    check(Array.isArray(step) && typeof step[4] === 'string', 'return wall approach');
    const marked = step.slice();
    marked[4] += ' ' + wallWarning;
    marked[7] = '隐藏墙';
    steps[index] = marked;
  }
  return steps;
}

// Use the recorded return cues. Reversing the outward text would point at the wrong grace.
// 返程直接采用原有的返程指引。倒排去程文字会把玩家引向错误的赐福。
export async function readLeg(edition: Pick<OpenEdition, 'route'>, id: string, from: string, to: string,
                              reverse: boolean, signal?: AbortSignal) {
  const trace = await edition.route(id, reverse ? to : from, signal) as Trace & {retrace?: Trace['guide']};
  check(trace.id === id && trace.guide?.steps?.length && !trace.receipt?.approachOnly, 'incomplete walk');
  return reverse ? returnLeg(trace, from) : trace;
}

export function returnLeg<T extends Trace & {retrace?: Trace['guide']}>(trace: T, from: string) {
  const [part] = trace.parts;
  check(trace.parts.length === 1 && part?.points.length && !trace.receipt.gaps?.length &&
    trace.retrace?.steps.length, 'incomplete return');
  const steps = returnSteps(trace.guide, trace.retrace, part.points.length);
  return {...trace, returning: true, origin: from, parts: [{...part, points: [...part.points].reverse()}],
    guide: {...trace.guide, ...trace.retrace, steps}};
}

// A loaded travel instruction breaks the physical trace. Adjacent walks must meet in world space.
// 传送动作会中断步行轨迹。连续步行的路段必须在世界坐标中接合。
export async function loadPath(path: Path, edition: Pick<OpenEdition, 'route'>, signal?: AbortSignal) {
  const loaded = [];
  let last: Point | undefined;
  for (const section of path.sections) {
    signal?.throwIfAborted();
    const {ref, from, to, kind} = section;
    if (kind === 'travel' || (ref.sectionId === 'pickup' && ref.routeId === 'here-' + to.nodeId)) {
      loaded.push({section, trace: null});
      last = undefined;
      continue;
    }
    const trace = await readLeg(edition, ref.routeId, from.nodeId, to.nodeId, ref.direction === 'reverse', signal);
    join(last, trace.parts[0]!.points[0]!);
    last = trace.parts.at(-1)?.points.at(-1);
    check(endpoint(last), 'missing arrival');
    loaded.push({section, trace});
  }
  return loaded;
}

const stone = {itemId: 'item_stonesword_key', name: '石剑钥匙'} as const;
const imbued = {itemId: 'item_imbued_sword_key', name: '魔石剑钥匙'} as const;

type Gate = Readonly<{
  kind: string;
  flag: number;
  label: string;
  keys: number;
  key?: typeof stone | typeof imbued;
}>;

// A flag belongs to one permanent change, even if several destinations use the same door.
// 每个标志只对应一处常开变化。不同目的地经过同一扇门时会共用记录。
const durable: readonly Gate[] = [
  {kind: 'selliaNorth', flag: 1050390201, label: '瑟利亚镇北侧封印', keys: 0},
  {kind: 'selliaEast', flag: 1050390200, label: '瑟利亚镇东侧封印', keys: 0},
  {kind: 'selliaWest', flag: 1049390200, label: '瑟利亚镇西侧封印', keys: 0},
  {kind: 'selliaBattle', flag: 1049390201, label: '瑟利亚镇西北侧封印', keys: 0},
  {kind: 'forsakenImp', flag: 1047400570, label: '雕像封印', keys: 1, key: stone},
  {kind: 'forsakenGate', flag: 1047408540, label: '地窖石门', keys: 0},
  {kind: 'summonwaterStatue', flag: 1045390570, label: '水唤村雕像封印', keys: 1, key: stone},
  {kind: 'summonwaterDoor', flag: 1045398550, label: '水唤村宝物室门', keys: 0},
  {kind: 'wyndhamImp', flag: 1038520570, label: '威达姆废墟雕像封印', keys: 1, key: stone},
  {kind: 'wyndhamGate', flag: 1038528540, label: '威达姆废墟地下室门', keys: 0},
  {kind: 'wyndhamStatue', flag: 30070570, label: '威达姆地下墓地雕像封印', keys: 1, key: stone},
  {kind: 'lunarImp', flag: 1035410570, label: '月之贵族废墟雕像封印', keys: 1, key: stone},
  {kind: 'stonesword_seal', flag: 16000565, label: '火山官邸悬笼大厅封印', keys: 2, key: stone},
  {kind: 'stonesword_seal', flag: 18000570, label: '边境英雄墓地入口封印', keys: 2, key: stone},
  {kind: 'stonesword_seal', flag: 30080565, label: '尊贵者的英雄墓地封印', keys: 1, key: stone},
  {kind: 'rauh_seal', flag: 2047440610, label: '通往劳弗古遗迹的传送门', keys: 1, key: imbued},
];
const kinds = new Set(durable.map(rule => rule.kind));

export function gateFor(gap: Gap | undefined) {
  const action = gap?.mechanism;
  if (!action || !kinds.has(action.kind)) return;
  // Older Catacombs walks list the cost without a flag. Keep the hint but never infer a saved gate.
  // 旧版地下墓地路线只标钥匙数量。保留提示，缺少标志时不登记机关。
  if (action.kind === 'wyndhamStatue' && action.flag === undefined && action.stoneswordKeys === 1) return;
  const rule = durable.find(entry => entry.kind === action.kind && entry.flag === action.flag);
  check(rule, 'unexpected gate');
  // Walking through the cleared mist follows the statue interaction and costs nothing.
  // 穿过雾门是解封后的通行动作，不能再次登记或扣钥匙。
  if (action.kind === 'stonesword_seal' && action.stoneswordKeys === undefined) return;
  check((action.stoneswordKeys ?? 0) === (rule.key === stone ? rule.keys : 0), 'unexpected gate cost');
  return {id: 'flag:' + rule.flag, label: rule.label, keys: rule.keys, key: rule.key};
}

export function gateLabels(): [string, string][] {
  // A battle can close several exits. Confirm it once per cycle, independently of nearby doors.
  // 同一场战斗可能封住多个出口。每周目只确认一次战场解封，附近的门单独记录。
  return [
    ...durable.map(({flag, label}): [string, string] => ['flag:' + flag, label]),
    ['flag:10000850', '玛尔基特的战场封锁（击败「恶兆妖鬼」玛尔基特后解除）'],
    ['stormveil:portcullis-open', '史东薇尔正门的铁闸（门卫或门旁小屋的拉杆可以升起铁闸）'],
    ['flag:10000800', '葛瑞克的战场封锁（击败「接肢」葛瑞克后解除）'],
    ['flag:31150800', '海岸洞窟的战场封锁（击败两名亚人首领后解除）'],
    ['manor:drawing-room-access', '火山官邸的客房（持有客房钥匙或已打开通往暗道的客房门）'],
    ['flag:16008546', '迎宾厅通往长梯的露台门（须先从迎宾厅内侧推开）'],
    ['flag:16008552', '火山官邸的客房门（须先从官邸走廊一侧用客房钥匙打开）'],
    ['flag:1034450570', '学院结晶洞窟入口的小恶魔封印（使用两把石剑钥匙解除）'],
    ['flag:32070560', '盖尔坑道后门（先从矿井内侧推开）'],
    ['flag:10008540', '史东薇尔城的圣堂双扇门（须从葛瑞克的战场一侧推开）'],
    ['flag:1049390800', '瑟利亚椅子庙的战场封锁（击败诺克斯剑士与诺克斯修士后解除）'],
    ['flag:14000562', '学院庭院桥头的近路门（须先从楼梯一侧打开）'],
    ['flag:14000800', '雷亚卢卡利亚大书库的战场封锁（击败「满月女王」蕾娜菈后解除）'],
    ['flag:14000850', '讨论室的战场封锁（击败拉达冈的红狼后解除）'],
    ['flag:16000850', '艾格雷教堂的雾门（击败神皮贵族后解除）'],
    ['session:crystal-north', '结晶坑道湖岸（须等漫步灵庙走到北边并让开道路）'],
    ['session:solo-play', '联机雾墙（须先结束多人联机）'],
    ['flag:18000542', '漂流墓地通往求学洞窟的双扇门（须已从教学坑一侧打开）'],
    ['flag:18000850', '求学洞窟的战场雾门（击败教学首领后解除）'],
    ['flag:1050560570', '安身洞窟入口（须已解封，首次需两把石剑钥匙）'],
    ['flag:1042368540', '漂流墓地通往引导之始的石门（须已打开）'],
    ['flag:13000570', '龙教堂升降机入口的封印（首次解除需要两把石剑钥匙）'],
    ['flag:16000860', '双人偶战场的雾门（击败两台掳人少女人偶后解除）'],
    ['gelmir:entrance-lift-used', '格密尔英雄墓地的升降机（须已从入口乘梯下到墓室）'],
    ['flag:16008540', '火山官邸的正门（须已打开）'],
    ['flag:16008542', '囚犯教堂通往监牢镇的大门（须先从教堂内侧打开）'],
    ['flag:16008544', '监牢镇迎宾厅的入口大门（须先从迎宾厅内侧打开）'],
    ['flag:28000800', '米德拉府邸对谈室的雾墙（击败「癫火之王」米德拉后解除）'],
    ['flag:28008541', '米德拉府邸大厅西侧的捷径门（须先打开）'],
    ['flag:1037540570', '沸滚河洞窟入口的小恶魔封印（首次用两把石剑钥匙解除）'],
    ['flag:2054390800', '尖刺山的战场封锁（击败「狂龙」贝勒后解除）'],
    ['flag:15000800', '圣树底层的战场封锁（击败玛莲妮亚后解除）'],
    ['flag:16000800', '拉卡德战场的雾门（击败噬神大蛇与「亵渎君王」拉卡德后解除）'],
    ['flag:34148570', '东亚坛神授塔的双扇石门（须先打开塔门）'],
    ['flag:1044360800', '驿站街遗迹地下室的雾墙（击败发狂南瓜头士兵后解除）'],
    ['flag:1044368540', '驿站街遗迹地下室的宝物室门（须从战场一侧推开）'],
    ['flag:31050800', '湖旁结晶洞窟的战场封锁（击败猎犬骑士后解除）'],
    ['flag:10000514', '城墙塔升降机（须先从下层启动）'],
    ['flag:34128540', '西亚坛神授塔的双扇石门（首次开门须持有拉卡德的大卢恩，开门后请确认）'],
    ['flag:11000850', '黄金树大教堂的战场封锁（击败葛孚雷的金色幻影后解除）'],
    ['flag:11000501', '王城化灰前的王座封锁（击败蒙葛特后，调查拒绝的刺，再回赐福休息并完成对话）'],
    ['flag:11050800', '灰城艾尔登宝座前的封锁（击败「初始之王」葛孚雷后解除）'],
    ['flag:11050850', '灰城黄金树大教堂的封锁（击败「百智爵士」基甸后解除）'],
    ['flag:34140850', '东亚坛神授塔前的长桥（击败恶兆孪生子后可通行）'],
    ['flag:1039540800', '日荫城的城主大厅（击败「铁棘」艾隆梅尔后开放）'],
    ['flag:1042550800', '风车村高台的战场封锁（击败神皮使徒后解除）'],
    ['flag:12030800', '死王子宝座的战场封锁（击败菲雅的英雄后解除）'],
    ['flag:12020800', '大瀑布水潭的战场封锁（击败两名英雄石像鬼后解除）'],
    ['flag:15000850', '圣树镇的战场封锁（击败「圣树骑士」罗蕾塔后解除）'],
    ['flag:20010800', '神之门的战场入口（击败「约定之王」拉塔恩后，确认雾墙已消失）'],
    ['flag:20000800', '神兽舞台入口（击败神兽舞狮后，确认大门已开启且雾墙已消失）'],
    ['shadow-keep:main-gate-open', '幽影城正门的通行限制（确认正门已打开，门内的升降机已启用）'],
    ['flag:2050480800', '幽影树的化身战场（连续打倒三次化身后，确认礼树教堂北门的雾墙已消失）'],
    ['flag:21010500', '保藏库六楼的升降机关已拉动，巨人标本已升起'],
    ['flag:21010800', '梅瑟莫的暗室（击败梅瑟莫后，确认暗室大门已开启且雾墙已消失）'],
    ['flag:11000540', '王城大道西南尽头的双扇门（请确认两扇门均已打开）'],
    ['flag:11000546', '城寨一楼通往庭院的双扇门（从大厅一侧打开）'],
    ['flag:11000600', '神授桥升降机（从城寨一楼乘到桥上并停稳后启用）'],
    ['leyndell:pre-ash', '王城尚未化灰'],
    ['flag:11008550', '王城大道东端的双扇门（请确认两扇门均已打开）'],
    ['flag:34140550', '通往禁域的长桥封印（请确认封印已解除）'],
    ['flag:2047448500', '恩希斯城检查站的铁门（门外可从窄巷的地洞下去，出洞向东走到护城河，爬梯进城。到门内侧的房间扳动机关，确认铁门已经升起）'],
    ['flag:2047448540', '恩希斯城教堂通往城墙的侧门（从教堂沿长廊走到门前，推开后再确认）'],
    ['flag:20008562', '塔之镇井底铁门（在井底水道用井底钥匙开门后确认）'],
    ['flag:20000542', '塔之镇正门（从长阶一侧推开双扇门，确认大门已经打开）'],
    ['flag:43010800', '龙洞坑底的古龙人（击败后可推开战场南门）'],
    ['flag:2051458560', '玛努斯·美特大教堂的正门已打开（须从赐福一侧推开）'],
    ['flag:2047350500', '米凯拉的大卢恩已破碎，石棺大洞入口的封印已消失'],
    ['flag:22000800', '已击败融泥骑士，可以进入深紫花园'],
    ['flag:330', '已用梅瑟莫的火种烧毁封印树'],
    ['flag:20018540', '螺旋塔通往花园的大门已打开（可从花园一侧推开）'],
    ['flag:124', '幽影城教区的积水已排空'],
    ['flag:21008542', '沉水礼拜堂通往升降机的大门已打开'],
    ['flag:21020560', '西边城墙通往长桥的小门已打开'],
    ['flag:21000850', '幽影城正门的战场封锁（击败黄金河马后解除）'],
    ['flag:1036510570', '丑恶地下墓地入口的小恶魔封印'],
    ['flag:1051570800', '索尔城屋顶的封锁（击败老将尼奥后解除）'],
    ['flag:1035500800', '卡利亚城寨的战场封锁（击败禁卫骑士罗蕾塔后解除）'],
    ['flag:1034500737', '菈妮魔法师塔外的封印（完成塔内对话后确认已解除）'],
    ['flag:34118540', '利耶尼亚神授塔的双扇石门'],
    ['flag:1045520800', '王城城墙前方的雾墙（击败龙装大树守卫后解除）'],
    ['flag:1045520500', '王城入口封印（请确认王城尚未化灰，入口封印已经解除）'],
    ['rold_medallion', '已取得洛德符节'],
    ['flag:12010800', '安瑟尔河水门附近的战场封锁（击败诺克史黛拉的龙人士兵后解除）'],
    ['flag:12019280', '诺克史黛拉水潭附近的战斗（请确认已击败灾厄影子）'],
    ['flag:12020850', '仿身泪滴的战场封锁（击败仿身泪滴后解除）'],
    ['flag:1051360800', '红狮子城广场的战场封锁（击败混种战士和熔炉骑士后解除）'],
    ['redmane:plaza-entry-clear', '红狮子城广场南门的祭典雾墙已消失'],
    ['flag:34120800', '封印坑道的战场封锁（击败石肤黑王后解除）'],
    ['flag:13000850', '龙教堂的战场封锁（击败神皮双人组后解除）'],
    ['flag:13000800', '法姆·亚兹拉的战场封锁（击败“黑剑”玛利喀斯并完成灰城转场后解除）'],
    ['flag:12050800', '神人坠眠之茧附近的战场封锁（击败「鲜血君王」蒙格后解除）'],
    ['flag:35000800', '弃置恶兆的大教堂封锁（击败「恶兆之子」蒙格后解除）'],
    ['flag:35000504', '大教堂暗道内的蒙葛特封印（须已解除）'],
    ['belurat:first-stairs-intact', '贝瑞特监牢第一处楼梯（坍塌后无法原路通行）'],
    ['frenzied-flame:floor-intact', '癫火封印井底的石板（仅限首次塌陷前）'],
    ['flag:39200514', '古遗迹断崖通往弃置棺材的升降机（须先从马卡尔战场一侧启用下层机关）'],
    ['flag:39200800', '古遗迹断崖的封锁（击败「熔岩土龙」马卡尔后解除）'],
    ['flag:2049480800', '幽影城后方的战场封锁（击败老将盖乌斯后解除）'],
    ['flag:2048440800', '恩希斯赏月地的战场封锁（击败「双月骑士」蕾菈娜后解除）'],
    ['flag:2044450800', '花蕾教堂的封锁（击败「花蕾圣女」萝蜜娜后解除）'],
  ];
}

export function gateIds() {
  return gateLabels().map(([id]) => id);
}

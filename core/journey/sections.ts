import {check, type Path} from './contract.js';
import type {OpenEdition} from '../release/index.js';

type Point = readonly [number, number, number];
type Gap = Readonly<{mechanism?: {kind: string; flag?: number; stoneswordKeys?: number}}>;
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
    const trace = await edition.route(ref.routeId, from.nodeId, signal) as Trace;
    check(trace.id === ref.routeId && trace.guide?.steps?.length && !trace.receipt?.approachOnly, 'incomplete walk');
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
  return durable.map(({flag, label}) => ['flag:' + flag, label]);
}

export function gateIds() {
  return gateLabels().map(([id]) => id);
}

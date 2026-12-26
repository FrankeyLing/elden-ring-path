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

const durable = new Map([
  ['forsakenImp', {flag: 1047400570, label: '雕像封印', keys: 1}],
  ['forsakenGate', {flag: 1047408540, label: '地窖石门', keys: 0}],
]);

export function gateFor(gap: Gap | undefined) {
  const action = gap?.mechanism;
  if (!action || !durable.has(action.kind)) return;
  const rule = durable.get(action.kind)!;
  check(action.flag === rule.flag && (action.stoneswordKeys ?? 0) === rule.keys, 'unexpected gate');
  return {id: 'flag:' + rule.flag, label: rule.label, keys: rule.keys};
}

export function gateLabels(): [string, string][] {
  return [...durable.values()].map(({flag, label}) => ['flag:' + flag, label]);
}

export function gateIds() {
  return gateLabels().map(([id]) => id);
}

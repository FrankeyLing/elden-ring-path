import {check, label} from './contract.js';
import type {Passage} from './passage.js';
import {createPlanner, type Search} from './solve.js';

type Trail = Readonly<{routeId: string; part: number; point: number; anchor: string; landmark: string}>;
type Margins = Readonly<{before?: Trail; after?: Trail}>;
type Instruction = {directions: string; requires: string[]; trails?: Margins};

function validateTrails(trails: Margins, bothLocated: boolean) {
  check(bothLocated && trails && typeof trails === 'object' && (trails.before || trails.after)
    && Object.keys(trails).every(side => side === 'before' || side === 'after'), 'direction trails');
  for (const trail of Object.values(trails)) {
    check(trail && label(trail.routeId) && label(trail.landmark) && label(trail.anchor)
      && Number.isSafeInteger(trail.part) && trail.part >= 0
      && Number.isSafeInteger(trail.point) && trail.point > 0, 'trail endpoint');
  }
}

export type WaypointBook = Readonly<{
  nodes: Record<string, string>;
  edges: [string, string][];
  directions?: [string, string, string, string[], Margins?][];
}>;

// A reference can join verified walks but never replace a walk or enter its distance index.
// 地点参考可以串接已核实的步行段，不能替代已有路段，也不计入步行里程。
export function itineraryHints(book: WaypointBook | undefined, graces: Set<string>,
                               outgoing: Map<string, Set<string>>, labels: ReadonlyMap<string, string>) {
  if (book === undefined) return;
  check(book && book.nodes && typeof book.nodes === 'object' && !Array.isArray(book.nodes)
    && Array.isArray(book.edges), 'waypoint registry');
  const names = new Map(Object.entries(book.nodes));
  for (const [id, name] of names)
    check(label(id) && label(name) && !graces.has(id), 'waypoint name');
  const known = (id: string) => graces.has(id) || names.has(id);
  const instructions = new Map<string, Instruction>();
  const key = (a: string, b: string) => 'waypoint:' + JSON.stringify([a, b]);
  for (const [a, b, directions, requires, trails] of book.directions ?? []) {
    check(known(a) && known(b) && a !== b && label(directions) && Array.isArray(requires)
      && requires.every(label) && !instructions.has(key(a, b)), 'passage directions');
    // A measured approach decorates one instruction. It cannot unlock the unmeasured crossing.
    // 实测部分只补充这一段走法，不能解锁中间尚未测出的通路。
    if (trails !== undefined) validateTrails(trails, graces.has(a) && graces.has(b));
    instructions.set(key(a, b), {directions, requires, ...(trails && {trails})});
  }
  const pairs = [...book.edges, ...(book.directions ?? []).map(([a, b]) => [a, b] as const)];
  const edges = new Map<string, Passage>();
  for (const pair of pairs) {
    check(Array.isArray(pair) && pair.length === 2, 'waypoint pair');
    const [from, to] = pair;
    check(known(from) && known(to) && !outgoing.get(from)?.has(to), 'waypoint direction');
    const id = key(from, to);
    // A chain of usable instructions wins over a bare pair of place names.
    // 有逐段走法时优先选用，避免只有地名的近路挤掉完整指引。
    edges.set(id, {id, from, to, risk: 0, cost: instructions.has(id) ? 1 : graces.size + names.size + 1});
  }
  if (!edges.size) return;

  // Minimize uncovered sections first. The existing planner breaks ties by number of legs.
  // 先让缺少轨迹的段数最少，同分时由现有规划器选择段数更少的行程。
  return (walks: Passage[]) => {
    const entries = [...edges.values(), ...walks.map(edge => ({...edge, cost: 0}))];
    const planner = createPlanner(entries, null);
    // A detour around a closed gate must be usable now, including every written step.
    // 绕过未开启的关卡时，各段文字走法都必须能直接执行。
    const detours = createPlanner(entries.filter(edge =>
      !edges.has(edge.id) || instructions.get(edge.id)?.requires.length === 0), null);
    const incoming = createPlanner(entries.map(edge => ({...edge, from: edge.to, to: edge.from})), null);
    function range(query: Omit<Search, 'to'>, reverse: boolean) {
      const {costs} = (reverse ? incoming : planner).approaches(query);
      const guided = new Set<string>();
      for (const [id, {meters: penalty}] of costs)
        if (graces.has(id) && penalty > 0 && penalty <= graces.size + names.size) guided.add(id);
      return guided;
    }
    function path(query: Search, seals?: ReadonlySet<string>) {
      let walk = (seals ? planner : detours).walkTo(query);
      const opened = query.facts.fulfilled;
      // Retain an open, drawable itinerary unless the preview fills every gap.
      // 只要当前路线有可显示的路段，就只用全程有指引的预览替换它。
      const drawable = ({id}: {id: string}) => !edges.has(id) || instructions.has(id);
      const limit = graces.size + names.size;
      if ((walk.state === 'blocked' || (walk.state === 'available' && walk.score > limit)) &&
          seals && [...seals].some(id => !opened.has(id))) {
        const facts = {...query.facts, fulfilled: new Set([...opened, ...seals])};
        const preview = planner.walkTo({...query, facts});
        if (preview.state === 'available' && preview.score > 0) {
          const empty = !walk.route?.some(drawable);
          if (preview.score <= limit || (empty && preview.route.some(drawable))) walk = preview;
        }
      }
      if (walk.state !== 'available' || !walk.score) return;
      return [query.from, ...walk.route.map(edge => edge.to)].map((id, index) => {
        const edge = walk.route[index];
        const point = names.has(id) ? {id, name: names.get(id)!} : {id};
        if (!edge) return point;
        if (!edges.has(edge.id)) {
          const requires = edge.conditions?.filter(id => !opened.has(id)).map(id => '请先确认通行条件「' + labels.get(id) + '」。');
          return {...point, walk: edge.to, ...(requires?.length ? {requires} : {})};
        }
        return {...point, ...instructions.get(edge.id)};
      });
    }
    return {path, range};
  };
}

import {check, label} from './contract.js';
import type {Passage} from './passage.js';
import {createPlanner, type Search} from './solve.js';

type Landmark = Readonly<{routeId: string; part: number; point: number; anchor: string; landmark: string}>;
export type Trail = Landmark & Readonly<{throughText?: string; join?: true; prefix?: Landmark}>;
type Margins = Readonly<{before?: Trail; after?: Trail}>;
type Instruction = {directions: string; requires: string[]; trails?: Margins};

function validMark(mark: Landmark) {
  return mark && label(mark.routeId) && label(mark.landmark) && label(mark.anchor)
    && Number.isSafeInteger(mark.part) && mark.part >= 0
    && Number.isSafeInteger(mark.point) && mark.point > 0;
}

function validateTrails(trails: Margins, bothLocated: boolean) {
  check(bothLocated && trails && typeof trails === 'object' && (trails.before || trails.after)
    && Object.keys(trails).every(side => side === 'before' || side === 'after'), 'direction trails');
  check(!(trails.before?.throughText && trails.after?.throughText), 'ambiguous through directions');
  for (const [side, trail] of Object.entries(trails)) {
    check(validMark(trail) && (!Object.hasOwn(trail, 'throughText') || label(trail.throughText)), 'trail endpoint');
    const extended = Object.hasOwn(trail, 'prefix');
    if (extended) {
      const prefix = trail.prefix;
      const span = side === 'after' ? trail.part > 0 : trail.part === 1 && trail.point === 1;
      check(span && trail.join === true && prefix && validMark(prefix)
        && prefix.part === 0 && prefix.routeId !== trail.routeId && Object.keys(prefix).length === 5, 'join prefix');
    }
    if (Object.hasOwn(trail, 'join')) {
      check(trail.join === true && !trail.throughText && (extended || trail.part === 0), 'trail endpoint');
    }
  }
}

// A pickup beyond a grace can already use its approach. Only draw the spur when
// the grace itself starts or ends the complete trip, including pickup legs.
// 取物支路可能已走过同一个岔口。只有整趟行程从这处赐福出发或在此结束时才补画这段路。
function instructionAt(step: Instruction | undefined, edge: Passage, ends: Pick<Search, 'from' | 'to'>) {
  if (!step?.trails) return step;
  const {before, after} = step.trails;
  const side = before?.throughText ? 'before' : after?.throughText ? 'after' : undefined;
  if (!side) return step;
  const {throughText, ...trail} = step.trails[side]!;
  const terminal = side === 'before' ? edge.from === ends.from : edge.to === ends.to;
  if (terminal) return {...step, trails: {...step.trails, [side]: trail}};
  const trails = {...step.trails};
  delete trails[side];
  return {directions: throughText!, requires: step.requires, ...(trails.before || trails.after ? {trails} : {})};
}

type Direction = [string, string, string, string[], Margins?];
export type WaypointBook = Readonly<{
  nodes: Record<string, string>;
  edges: [string, string][];
  switches?: {flag: string; claim: string; before: [string, string][]; after: [string, string][]}[];
  directions?: Direction[];
  ash?: {before: string[]; after: string[]; arrivals: string[]; directions: Direction[]};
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
  // A one-way switch retires the earlier crossing, including when that pair also occurs as a bare reference.
  // 机关升起后旧路永久失效。同一对地点即使另有地名参考，也要遵守该限制。
  const switches = new Map<string, {flag: string; claim: string; after: boolean}>();
  const flags = new Set<string>();
  check(book.switches === undefined || Array.isArray(book.switches), 'direction switches');
  for (const {flag, claim, before, after} of book.switches ?? []) {
    check(labels.has(flag) && !flags.has(flag) && label(claim), 'direction switch');
    flags.add(flag);
    for (const group of [before, after]) {
      check(Array.isArray(group) && group.length, 'switch directions');
      for (const pair of group) {
        check(Array.isArray(pair) && pair.length === 2, 'switch pair');
        const id = key(pair[0], pair[1]);
        check(instructions.get(id)?.requires.length === 1 && !switches.has(id), 'switch requirement');
        switches.set(id, {flag, claim, after: group === after});
      }
    }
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
    const rule = switches.get(id);
    edges.set(id, {id, from, to, ...(rule && !rule.after && {disabledBy: rule.flag}), risk: 0, cost: instructions.has(id) ? 1 : graces.size + names.size + 1});
  }
  if (!edges.size) return;

  // Minimize uncovered sections first. The existing planner breaks ties by number of legs.
  // 先让缺少轨迹的段数最少，同分时由现有规划器选择段数更少的行程。
  return (walks: Passage[]) => {
    // Opposite instructions may share multiplayer walls with a surveyed walk. They never inherit its distance.
    // 对向文字指引如果也经过联机雾墙，就沿用单人条件。步行里程仍只属于有实线的方向。
    const references = new Map(edges);
    for (const walk of walks) {
      if (!walk.conditions?.length) continue;
      const id = key(walk.to, walk.from);
      const back = references.get(id);
      if (!back) continue;
      const step = instructions.get(id);
      check(walk.conditions.length === 1 && walk.conditions[0] === 'session:solo-play' &&
        step?.requires.length === 2 && !!step.trails?.before && !!step.trails.after &&
        !switches.has(id), 'conditional return directions');
      references.set(id, {...back, conditions: walk.conditions});
    }
    const entries = [...references.values(), ...walks.map(edge => ({...edge, cost: 0}))];
    const planner = createPlanner(entries, null);
    // A detour around a closed gate must be usable now, including every written step.
    // 绕过未开启的关卡时，各段文字走法都必须能直接执行。
    const detours = createPlanner(entries.filter(edge =>
      !edges.has(edge.id) || instructions.get(edge.id)?.requires.length === 0), null);
    const incoming = createPlanner(entries.map(edge => ({...edge, from: edge.to, to: edge.from})), null);
    function range(query: Omit<Search, 'to'>, reverse: boolean) {
      const {costs, complete} = (reverse ? incoming : planner).approaches(query);
      const guided = new Set<string>();
      for (const [id, {meters: penalty}] of costs)
        if (graces.has(id) && penalty > 0 && penalty <= graces.size + names.size) guided.add(id);
      return {guided, complete};
    }
    function path(query: Search, seals?: ReadonlySet<string>, ends: Pick<Search, 'from' | 'to'> = query) {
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
      if (walk.state === 'blocked' && seals && flags.size && [...flags].some(id => opened.has(id))) {
        // Diagnose only a genuinely displaced route. Never return the old itinerary.
        // 只有还原机关后确实能找到旧路，才说明阻断原因。旧路不得作为路线返回。
        const fulfilled = new Set([...opened, ...seals]);
        for (const flag of flags) fulfilled.delete(flag);
        const prior = planner.walkTo({...query, facts: {...query.facts, fulfilled}});
        const lost = prior.route?.find(edge => edge.disabledBy && opened.has(edge.disabledBy));
        if (lost) return {blockedBy: {...switches.get(lost.id)!, active: true, from: lost.from, to: lost.to}};
      }
      if (walk.state !== 'available' || !walk.score) return;
      const waypoints = [query.from, ...walk.route.map(edge => edge.to)].map((id, index) => {
        const edge = walk.route[index];
        const point = names.has(id) ? {id, name: names.get(id)!} : {id};
        if (!edge) return point;
        if (!edges.has(edge.id)) {
          const requires = edge.conditions?.filter(id => !opened.has(id)).map(id => '请先确认通行条件「' + labels.get(id) + '」。');
          return {...point, walk: edge.to, ...(requires?.length ? {requires} : {})};
        }
        const step = instructionAt(instructions.get(edge.id), edge, ends);
        const rule = switches.get(edge.id);
        if (!rule) return {...point, ...step};
        const active = opened.has(rule.flag);
        return {...point, ...step, switch: {...rule, active}, ...(active && {requires: []})};
      });
      return {waypoints};
    }
    return {path, range};
  };
}

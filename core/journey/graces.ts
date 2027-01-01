import {check, label, type JourneyQuery} from './contract.js';
import {createPlanner, type Search} from './solve.js';
import {gateLabels} from './sections.js';
import type {Passage, TravelRules} from './passage.js';
import {itineraryHints, type WaypointBook} from './waypoints.js';

type Terrain = 'intact' | 'crater';
const terrains: readonly Terrain[] = ['intact', 'crater'];
type Threshold = [flag: string, from: number, to: number];
type Span = readonly [first: number, last: number];
type WalkBook = Readonly<{
  schema: 1;
  waypoints?: WaypointBook;
  restrictions?: {
    gates: Record<string, string[]>;
    terrain: Record<string, Terrain>;
    returns?: Record<string, number>;
    thresholds?: Record<string, Threshold[]>;
    oneWay?: string[];
    returnVia?: Record<string, string[]>;
    sharedPaths?: SharedPaths;
  };
  snapshotId: string;
  rulesVersion: string;
  pairs: Record<string, Record<string, string>>;
  alternatives?: Record<string, string>;
  routes: Record<string, [string, string, number, number]>;
  crater: Record<string, [string, number, number]>;
}>;
type Policy = Readonly<{
  snapshotId: string;
  rulesVersion: string;
  rule: string;
  graces: string[];
  noDeparture: string[];
  noArrival: string[];
}>;

// The final waypoint is an arrival and has no outgoing instruction.
// 最后一个路标是终点，不需要下一段走法。
function completeGuide(points?: readonly {id: string}[]) {
  return points && points.length > 1 && points.every((point, i) =>
    i === points.length - 1 || 'walk' in point || 'directions' in point);
}

function finiteMeters(n: number) {
  return Number.isFinite(n) && n > 0;
}

function restrictions(source: Policy | null, book: WalkBook, known: Set<string>): TravelRules | null {
  if (!source) return null;
  check(source.snapshotId === book.snapshotId && source.rulesVersion === book.rulesVersion, 'travel version');
  check(label(source.rule), 'travel rule');
  const group = (ids: string[]) => {
    check(Array.isArray(ids) && ids.every(id => known.has(id)) && new Set(ids).size === ids.length, 'travel graces');
    return new Set(ids);
  };
  return {version: source.rulesVersion, rule: source.rule, graces: group(source.graces),
    noDeparture: group(source.noDeparture), noArrival: group(source.noArrival)};
}

type Edition = Pick<JourneyQuery['version'], 'snapshotId' | 'rulesVersion'>;
type LocalFloor = [start: number, count: number, landing: string, prefix?: string[]];
type SharedPaths = Record<string, {keys: string[]; paths: number[][]; floors?: LocalFloor[]}>;
const mechanisms = new Set(['ladder', 'event_lift', 'paired_lift', 'switch_door', 'spirit_spring']);

// Each endpoint contributes a list of candidate tracks. The normal planner still
// checks the direction, conditions and exact ground anchor at every turn.
// 两端各提供一份候选路线。规划器仍逐段核对方向、门禁和转向处的地面锚点。
function sharedPaths(groups: SharedPaths | undefined, graces: Set<string>) {
  const index = new Map<string, Map<string, string[]>>();
  const floors = new Map<string, {landing: string; prefix: string[] | undefined}>();
  check(groups === undefined || (groups && typeof groups === 'object' && !Array.isArray(groups)), 'shared walks');
  for (const [origin, entry] of Object.entries(groups ?? {})) {
    check(entry && typeof entry === 'object' && !Array.isArray(entry), 'shared group');
    const {keys, paths} = entry;
    check(graces.has(origin) && Array.isArray(keys) && keys.length && keys.every(label)
      && new Set(keys).size === keys.length && Array.isArray(paths) && paths.length === keys.length, 'shared group');
    // A packed sibling has no catalog entry. Keep its unverified approach out of grace shortcuts.
    // 同包支路可能没有随附的目录项，不能把未经核验的来路当成赐福间的近路。
    let next = 0;
    check(entry.floors === undefined || Array.isArray(entry.floors), 'invalid local floors');
    for (const row of entry.floors ?? []) {
      const [start, count, landing, prefix] = row;
      // A mechanical approach is recorded in order. None of its steps belongs to the walk.
      // 逐项保留来路中的机关顺序。局部步道从全部动作结束后开始。
      check(row.length === 3 || (row.length === 4 && Array.isArray(prefix) &&
        prefix.some(k => mechanisms.has(k)) &&
        prefix.every(k => mechanisms.has(k) || k === 'native_transfer' || k === 'stone_steps')),
      'invalid landing approach');
      check(Number.isSafeInteger(start) && start >= next && Number.isSafeInteger(count) && count >= 2 &&
        start + count <= keys.length && label(landing), 'invalid local floor');
      next = start + count;
      for (let i = start; i < next; i++) {
        const id = keys[i]!;
        check(!floors.has(id) && paths[i]!.every(n => n >= start && n < next), 'mixed local floors');
        floors.set(id, {landing, prefix});
      }
    }
    const group = new Map<string, string[]>();
    for (const [i, refs] of paths.entries()) {
      check(Array.isArray(refs) && refs.every((n, j) => Number.isSafeInteger(n) && n >= 0 && n < keys.length
        && n !== i && (!j || n > refs[j - 1]!)), 'shared path');
      group.set(keys[i]!, refs.map(n => keys[n]!));
    }
    index.set(origin, group);
  }
  const shared = (origin: string, start: string, end: string) => {
    const group = index.get(origin), a = group?.get(start), b = group?.get(end);
    return a && b ? new Set([...a, ...b]) : undefined;
  };
  return {sharedPaths: shared, localFloor: (id: string) => floors.get(id)};
}

type Network = ReturnType<typeof buildNetwork> & ReturnType<typeof sharedPaths> & {
  forCycle(opened?: Iterable<string>): Network;
};

// A saved gate can predate the transition. Keep the record but give the completed change priority.
// 开门记录可能早于灰城转场。保留原记录，按已完成的转场确定当前王城。
function capitalPhases(book: WaypointBook | undefined, graces: Set<string>) {
  if (!book?.ash) return;
  const {ash, ...shared} = book;
  const before = new Set(ash.before), after = new Set(ash.after);
  check(before.size && after.size && before.size === ash.before.length && after.size === ash.after.length
    && [...before].every(id => graces.has(id) && !after.has(id)) && [...after].every(id => graces.has(id)),
    'capital locations');
  check(ash.directions.length && ash.directions.every(([from, to, , requires]) =>
    !before.has(from) && !before.has(to) && (after.has(from) || after.has(to)) && requires.length > 1),
    'ash directions');
  const arrivals = new Set(ash.arrivals);
  check(arrivals.size === ash.arrivals.length && ash.arrivals.every(id => label(id) && id.startsWith('walk-')),
    'ash pickups');
  const gates = new Set(['leyndell:pre-ash', 'flag:1045520500']);
  function phase(later: boolean) {
    const hidden = later ? before : after;
    const visible = ([a, b]: [string, string, ...unknown[]]) => !hidden.has(a) && !hidden.has(b);
    const allowed = (edge: Passage) => visible([edge.from, edge.to]) &&
      !(later && edge.conditions?.some(id => gates.has(id)));
    const edges = shared.edges.filter(visible);
    const directions = (shared.directions ?? []).filter(visible);
    function waypoints(confirmed: boolean): WaypointBook {
      const result = {...shared, edges, directions: [...directions]};
      // Only the first requirement confirms the phase. The seal and fog wall remain separate checks.
      // 第一项条件记录灰城转场。确认转场后，界面会保留入口封印和雾墙的提示。
      if (later) for (const [a, b, text, checks, ...trail] of ash.directions)
        result.directions.push([a, b, text, confirmed ? checks.slice(1) : checks, ...trail]);
      return result;
    }
    // A shared grace stays selectable even when its last leg enters the other capital.
    // 共用赐福可以照常选择，只排除末段进入另一阶段王城的取物路线。
    const unavailable = (id: string, pickup?: string) => hidden.has(id) ||
      (!later && pickup !== undefined && arrivals.has(pickup));
    return {hidden, allowed, waypoints, unavailable};
  }
  const royal = phase(false), ashen = phase(true);
  function select(opened: Iterable<string>) {
    const flags = new Set(opened);
    if (flags.has('flag:13000800')) return ashen;
    if ([...gates].some(id => flags.has(id))) return royal;
    return undefined;
  }
  return {select, royal, ashen};
}

type City = NonNullable<ReturnType<typeof capitalPhases>>;
type Phase = City['ashen'];

export function graceNetwork(book: WalkBook, version: Edition, ids: Iterable<string>, policy: Policy | null): Network {
  const graces = new Set(ids);
  const city = capitalPhases(book.waypoints, graces);
  const paths = sharedPaths(book.restrictions?.sharedPaths, graces);
  const create = (phase?: Phase): Network =>
    ({...buildNetwork(book, version, graces, policy, city, phase), ...paths, forCycle});
  const original = create();
  let active: {phase: Phase; graph: Network} | undefined;
  // Retain the historical index for shared links and at most one confirmed cycle.
  // 回看分享链接时共用原始索引。当前周目只保留最近选择的王城阶段。
  function forCycle(opened: Iterable<string> = []): Network {
    const phase = city?.select(opened);
    if (!phase) return original;
    if (phase !== active?.phase) active = {phase, graph: create(phase)};
    return active.graph;
  }
  return original;
}

function buildNetwork(book: WalkBook, version: Edition, graces: Set<string>, policy: Policy | null,
                      city?: City, phase?: Phase) {
  check(book.schema === 1 && book.snapshotId === version.snapshotId &&
    book.rulesVersion === version.rulesVersion, 'walk registry');
  const unavailable = phase?.unavailable ?? (() => false);
  const original = restrictions(policy, book, graces);
  const rules = phase && original ? {...original,
    noDeparture: new Set([...original.noDeparture, ...phase.hidden]),
    noArrival: new Set([...original.noArrival, ...phase.hidden])} : original;
  const walks = new Map<string, Passage>();
  const outgoing = new Map<string, Set<string>>();
  const variants = new Set<string>();
  const locks = new Map(Object.entries(book.restrictions?.gates ?? {}));
  const oneWay = book.restrictions?.oneWay;
  check(!oneWay || (Array.isArray(oneWay) && oneWay.every(label) && new Set(oneWay).size === oneWay.length),
    'one-way pickup walks');
  const diversions = new Set(oneWay ?? locks.keys());
  const returnsVia = new Map<string, ReadonlySet<string>>();
  const via = book.restrictions?.returnVia;
  check(via === undefined || (oneWay && via && typeof via === 'object' && !Array.isArray(via)), 'pickup detour index');
  for (const [start, paths] of Object.entries(via ?? {})) {
    check(diversions.has(start) && Array.isArray(paths) && paths.length > 0 &&
      paths.every(id => label(id) && id !== start) && new Set(paths).size === paths.length, 'pickup detours');
    returnsVia.set(start, new Set(paths));
  }
  const thresholds = new Map(Object.entries(book.restrictions?.thresholds ?? {}));
  const terrain = new Map(Object.entries(book.restrictions?.terrain ?? {}));
  const known = new Map(gateLabels());
  const seals = new Set<string>();
  for (const [id, flags] of locks) {
    check(label(id) && Array.isArray(flags) && flags.length > 0 && flags.every(key => known.has(key)), 'walk gates');
    for (const flag of flags) seals.add(flag);
  }
  for (const [id, rows] of thresholds) {
    check(label(id) && !Object.hasOwn(book.routes, id) && Array.isArray(rows) && rows.length, 'pickup thresholds');
    for (const row of rows) {
      check(Array.isArray(row) && row.length === 3, 'threshold');
      const [flag, from, to] = row;
      check(known.has(flag) && Number.isSafeInteger(from) && Number.isSafeInteger(to) &&
        Math.min(from, to) >= 0 && Math.abs(from - to) === 1 &&
        (from > to || locks.get(id)?.includes(flag)), 'threshold direction');
      seals.add(flag);
    }
  }
  for (const [id, state] of terrain)
    check(label(id) && (state === 'intact' || state === 'crater'), 'pickup terrain');
  const conditions = (id: string) => locks.has(id) ? {conditions: locks.get(id)!} : {};

  // Each parallel walk names the original direction, never another alternative.
  // 同向的每条备选步道都要指向原路线，不能串接其他备选步道。
  const alternatives = new Map(Object.entries(book.alternatives ?? {}));
  for (const [id, original] of alternatives) {
    const route = book.routes[id];
    check(route && label(original) && id !== original &&
      book.pairs[route[0]]?.[route[1]] === original, 'walk alternative');
  }
  for (const [id, [from, to, cost, relief]] of Object.entries(book.routes)) {
    check(graces.has(from) && graces.has(to) && from !== to && book.pairs[from]?.[to] === (alternatives.get(id) ?? id), 'walk direction');
    check(finiteMeters(cost) && Number.isFinite(relief) && relief >= 0, 'walk meters');
    // Relief is elevation range, never a risk rating.
    // 高差表示海拔范围，不能用它代替风险评分。
    walks.set(id, {id, from, to, cost, risk: 0, ...conditions(id)});
    const endpoints = outgoing.get(from) ?? new Set();
    endpoints.add(to);
    outgoing.set(from, endpoints);
  }
  for (const [from, row] of Object.entries(book.pairs)) {
    for (const [to, key] of Object.entries(row)) {
      const edge = walks.get(key);
      check(edge && edge.from === from && edge.to === to, 'unknown direction');
    }
  }
  for (const [key, [id, cost]] of Object.entries(book.crater)) {
    const edge = walks.get(key);
    check(edge && !walks.has(id) && label(id) && finiteMeters(cost), 'crater variant');
    variants.add(id);
    walks.set(id, {id, from: edge.from, to: edge.to, cost, risk: 0, ...conditions(id)});
  }
  // A return needs its own clearance. Its outward trace still owns both the gate and the terrain.
  // 返程必须单独通过核验，沿途封印和地形沿用同一条实测轨迹的条件。
  const returns = new Map<string, Passage>();
  for (const [id, cost] of Object.entries(book.restrictions?.returns ?? {})) {
    const original = walks.get(id);
    check(original && !variants.has(id) && !walks.has('return:' + id) &&
      !book.pairs[original.to]?.[original.from] && finiteMeters(cost), 'return binding');
    const edge = {...original, id: 'return:' + id, reverseOf: id, cost, from: original.to, to: original.from};
    const endpoints = outgoing.get(edge.from) ?? new Set();
    endpoints.add(edge.to);
    outgoing.set(edge.from, endpoints);
    returns.set(id, edge);
    walks.set(edge.id, edge);
  }
  // Validate every binding first. Filter both recorded edges and their authorized returns together.
  // 先核对全部轨迹与返程凭据，再按本周目状态筛选两个方向的路段。
  // Keep only the origins of removed directions. A stale hint must never
  // authorize the opposite direction or hide an unknown route.
  // 仅记录本周目移除的方向及其起点，防止过时的提示掩盖未知路段或反向通行。
  const removedOrigins = new Map<string, string>();
  if (phase) {
    for (const [id, edge] of walks) {
      if (phase.allowed(edge)) continue;
      if (!edge.reverseOf) removedOrigins.set(id, edge.from);
      walks.delete(id);
      returns.delete(id);
      const destinations = outgoing.get(edge.from)!;
      destinations.delete(edge.to);
      if (!destinations.size) outgoing.delete(edge.from);
    }
  }
  const hints = itineraryHints(phase?.waypoints(true) ?? book.waypoints, graces, outgoing, known);
  // Without a cycle choice only a trip to or from the ashen capital can use the added directions.
  // 玩家未指定王城阶段时，只有以灰城为起点或终点的行程可以使用灰城指引。
  const ashenHints = !phase && city && itineraryHints(city.ashen.waypoints(false), graces, outgoing, known);
  function instructions(entries: Passage[]) {
    const regular = hints?.(entries);
    if (!ashenHints || !city) return regular;
    const later = ashenHints(entries.filter(city.ashen.allowed));
    const ashen = city.royal.hidden;
    function path(...args: Parameters<typeof later.path>) {
      const [{from, to}] = args;
      return (ashen.has(from) || ashen.has(to) ? later : regular)?.path(...args);
    }
    function range(...args: Parameters<typeof later.range>) {
      const result = later.range(...args);
      if (ashen.has(args[0].from)) return result;
      const base = regular?.range(...args) ?? {complete: true, guided: new Set<string>()};
      for (const id of result.guided) if (ashen.has(id)) base.guided.add(id);
      return {complete: result.complete && base.complete, guided: base.guided};
    }
    return {path, range};
  }
  function network(world?: Terrain) {
    const entries = [...walks.values()].filter(edge => {
      if (variants.has(edge.id)) return world === 'crater';
      return !Object.hasOwn(book.crater, edge.reverseOf ?? edge.id) || world === 'intact';
    });
    // Reverse only the terrain-approved walks for the origin lookup. Navigation keeps the recorded direction.
    // 反查起点时只反转当前地形允许的步行边。实际导航沿登记方向行进。
    const reversed = entries.map(edge => ({...edge, from: edge.to, to: edge.from}));
    const backward = rules && {...rules, noDeparture: rules.noArrival, noArrival: rules.noDeparture};
    return {entries, forward: createPlanner(entries, rules), incoming: createPlanner(reversed, backward),
      hint: instructions(entries)};
  }

  const stable = network();
  const intact = network('intact');
  const crater = network('crater');
  function planners(world?: Terrain) {
    check(world === undefined || world === 'intact' || world === 'crater', 'terrain');
    return world === 'crater' ? crater : world === 'intact' ? intact : stable;
  }
  function solve(query: Search, world?: Terrain) {
    check(graces.has(query.from) && graces.has(query.to), 'grace endpoints');
    return planners(world).forward.solve(query);
  }
  function approaches(query: Omit<Search, 'to'>, world?: Terrain) {
    check(graces.has(query.from), 'grace start');
    return planners(world).forward.approaches(query);
  }
  function walkingOrigins(to: string, budget: number, world?: Terrain, fulfilled: ReadonlySet<string> = new Set()) {
    check(graces.has(to), 'grace destination');
    return planners(world).incoming.approaches({
      from: to, budget, preference: 'balanced',
      facts: {version: version.rulesVersion, keys: 0, lit: new Set<string>(), fulfilled},
    });
  }

  // A door applies only where the selected span crosses its locked side. Keep every
  // other condition, including seals shared by the entire walk.
  // 只有选中路段从锁门一侧穿过门槛才检查这扇门。整条路共用的封印等条件照常检查。
  function requirements(id?: string, span?: Span) {
    const ground = id ? terrain.get(id) : undefined;
    const gates = id ? locks.get(id) ?? [] : [];
    const doors = id && thresholds.get(id);
    if (!doors || !span) return {terrain: ground, gates};
    const [first, last] = span;
    const required = new Set(gates);
    for (const [flag] of doors) required.delete(flag);
    for (const [flag, a, b] of doors) {
      if (a < b ? first <= a && b <= last : first >= a && b >= last) required.add(flag);
    }
    return {terrain: ground, gates: [...required].sort()};
  }

  function checkThresholds(id: string, length: number) {
    for (const [, a, b] of thresholds.get(id) ?? []) check(Math.max(a, b) < length, 'threshold outside track');
  }

  // Try the player's actual unlocks first. A preview must never mark a grace or open a gate.
  // 先用玩家已点亮的赐福试算。预览不会写入赐福或解除封印。
  function preview(query: Search, world?: Terrain) {
    const {from, to, facts} = query;
    if (!rules || from === to || facts.version !== rules.version) return;
    const allowed = facts.fulfilled.has(rules.rule);
    const fulfilled = new Set(facts.fulfilled).add(rules.rule);
    const unlit = [from, to].filter(id => !facts.lit.has(id) && rules.graces.has(id));
    const choices = [[], ...unlit.map(id => [id])];
    if (unlit.length === 2) choices.push(unlit);
    let best;
    for (const missing of choices) {
      if (best && missing.length > best.missing.length) break;
      const lit = new Set([...facts.lit, ...missing]);
      if (lit.size < 2 || (allowed && !missing.length)) continue;
      const {travel} = solve({...query, facts: {...facts, lit, fulfilled}}, world);
      if (travel.state === 'budget') return;
      if (travel.state !== 'available') continue;
      const index = travel.route.findIndex(edge => edge.kind === 'travel');
      const jump = travel.route[index]!;
      const before = travel.route.slice(0, index).reduce((sum, edge) => sum + edge.cost, 0);
      const after = travel.score - before - jump.cost;
      if (!best || before + after < best.before + best.after)
        best = {origin: from, from: jump.from, to: jump.to, allowed, missing, before, after};
    }
    return best;
  }

  function range(id: string, reverse: boolean, query: Omit<Search, 'from' | 'to'>, world?: Terrain, pickup?: string) {
    const {facts, budget} = query;
    const walk = walkingRange(id, reverse, budget, world, facts.fulfilled, pickup);
    const allowed = !!rules && facts.fulfilled.has(rules.rule);
    const transfers = new Map<string, {meters: number; transfers: number}>();
    const paths = planners(world);
    const ready = !unavailable(id, pickup) && !pending(pickup, world, facts.fulfilled);
    // Mirror the itinerary preview without changing progress or counting it as a measured walk.
    // 与详情页按相同的条件预览分段走法。预览不写入进度，也不增加步行里程。
    const current = ready ? paths.hint?.range({...query, from: id}, reverse) : undefined;
    const guided = current?.guided ?? new Set<string>();
    const guidedPreview = new Set<string>();
    if (current) walk.complete &&= current.complete;
    // Preview each terrain in isolation. Only the picker combines their destinations.
    // 每种地形单独寻路，仅在选点列表中合并可达地点。
    if (walk.complete && !unavailable(id, pickup)) {
      const unlocked = {...facts, fulfilled: new Set([...facts.fulfilled, ...seals])};
      for (const state of previewWorlds(world, pickup)) {
        if (state === world && unlocked.fulfilled.size === facts.fulfilled.size) continue;
        if (pending(pickup, state, facts.fulfilled)) continue;
        const preview = planners(state).hint?.range({...query, from: id, facts: unlocked}, reverse);
        if (!preview) continue;
        walk.complete &&= preview.complete;
        for (const key of preview.guided)
          if (!guided.has(key) && !walk.costs.has(key) && !walk.conditional.has(key)) guidedPreview.add(key);
      }
    }
    if (ready && rules && facts.lit.size > 1) {
      const planner = paths[reverse ? 'incoming' : 'forward'];
      const fulfilled = new Set(facts.fulfilled).add(rules.rule);
      const travel = planner.approaches({...query, from: id, facts: {...facts, fulfilled}});
      for (const [key, cost] of travel.costs) if (cost.transfers) transfers.set(key, cost);
    }
    return {...walk, allowed, transfers, guided, guidedPreview};
  }

  function pending(id: string | undefined, world: Terrain | undefined, opened: ReadonlySet<string>, span?: Span) {
    const required = requirements(id, span);
    if (required.gates.some(flag => !opened.has(flag))) return 'seal';
    if (required.terrain && required.terrain !== world) return 'terrain';
    return undefined;
  }

  function previewWorlds(world?: Terrain, pickup?: string) {
    const required = requirements(pickup).terrain;
    if (required) return [required];
    return !world && variants.size ? terrains : [world];
  }

  // Probe each world separately. A possible walk never supplies a distance until its conditions hold.
  // 分别查询两种地形。条件尚未确认时，只提示可能的走法，不把里程计入可走路线。
  function walkingRange(id: string, reverse: boolean, budget: number, world?: Terrain,
                        opened: ReadonlySet<string> = new Set(), pickup?: string) {
    const required = requirements(pickup);
    const sweep = (state: Terrain | undefined, fulfilled: ReadonlySet<string>) => reverse
      ? walkingOrigins(id, budget, state, fulfilled)
      : approaches({from: id, budget, preference: 'balanced',
          facts: {version: version.rulesVersion, keys: 0, lit: new Set(), fulfilled}}, state);
    const current = sweep(world, opened);
    const conditional = new Set<string>();
    if (unavailable(id, pickup)) {
      // Never offer a hidden grace as a zero-length local pickup, even in a preview.
      // 当前阶段没有这处赐福，预览时也不能从这里出发取物。
      current.costs.clear();
      return {...current, conditional};
    }
    if (pending(pickup, world, opened)) current.costs.clear();
    if (current.complete && (variants.size || seals.size || required.terrain)) {
      for (const state of previewWorlds(world, pickup)) {
        const next = sweep(state, seals);
        current.complete &&= next.complete;
        for (const name of next.costs.keys()) if (!current.costs.has(name)) conditional.add(name);
      }
    }
    return {...current, conditional};
  }

  // Look for a specific missing condition only after the ordinary search failed.
  // 常规搜索未找到路线时，才核实这趟行程能否通过确认地形或封印接通。
  function inspect(from: string, to: string, budget: number, world?: Terrain,
                   opened: ReadonlySet<string> = new Set(), pickup?: string, ends = {from, to: pickup ?? to}) {
    check(graces.has(from) && graces.has(to), 'grace endpoints');
    if (unavailable(from) || unavailable(to, pickup)) return {state: 'blocked'} as const;
    const tail = requirements(pickup);
    function find(state: Terrain | undefined, fulfilled: ReadonlySet<string>) {
      if (pending(pickup, state, fulfilled)) return {state: 'blocked'} as const;
      const walk = planners(state).forward.walkTo({from, to, budget, preference: 'balanced',
        facts: {version: version.rulesVersion, keys: 0, lit: new Set(), fulfilled}});
      if (walk.state !== 'available') return {state: walk.state};
      const gates = new Set([...tail.gates, ...walk.route.flatMap(edge => edge.conditions ?? [])]);
      return {state: 'available' as const, legs: walk.route, meters: walk.score, gates: [...gates]};
    }
    const current = find(world, opened);
    if (current.state !== 'blocked') return current;
    const worlds = previewWorlds(world, pickup);
    const states = !world && !tail.terrain && variants.size ? [undefined, ...worlds] : worlds;
    const costs: Partial<Record<Terrain, number>> = {};
    let missing: string[] | undefined;
    for (const state of states) {
      // A shorter path behind a seal must not hide an open detour on this terrain.
      // 同一地形下，封印后的近路不能遮住已经能走的绕行路线。
      const actual = state === world ? current : find(state, opened);
      if (actual.state === 'budget') return actual;
      if (actual.state === 'available') {
        if (state) costs[state] = actual.meters;
        continue;
      }
      if (missing || !seals.size) continue;
      const possible = find(state, seals);
      if (possible.state === 'budget') return possible;
      if (possible.state === 'available') missing = possible.gates.filter(key => !opened.has(key));
    }
    if (Object.keys(costs).length) return {state: 'terrain' as const, costs};
    const result = missing ? {state: 'locked' as const, gates: missing} : current;
    const query: Search = {from, to, budget, preference: 'balanced',
      facts: {version: version.rulesVersion, keys: 0, lit: new Set(), fulfilled: opened}};
    const hint = pending(pickup, world, opened) ? undefined :
      planners(world).hint?.path(query, missing ? undefined : seals, ends);
    const currentGuide = hint ? {...result, ...hint} : result;
    if (missing || hint?.blockedBy || completeGuide(hint?.waypoints)) return currentGuide;

    // A complete set of instructions can still have unmeasured legs. Never add a
    // pickup distance to those legs or choose the player's terrain for them.
    // 分段走法可能没有完整里程。保留空值，等玩家确认地形后再展开对应路线。
    const guided: Partial<Record<Terrain, null>> = {};
    for (const state of worlds) {
      if (!state || state === world || pending(pickup, state, opened)) continue;
      const points = planners(state).hint?.path(query, seals, ends)?.waypoints;
      if (completeGuide(points)) guided[state] = null;
    }
    return Object.keys(guided).length ? {state: 'terrain' as const, guided: true, costs: guided} : currentGuide;
  }

  function direct(from: string, to: string, terrain?: Terrain, routeId?: string) {
    const primary = book.pairs[from]?.[to];
    const id = primary && routeId && alternatives.get(routeId) === primary ? routeId : primary;
    if (!id) {
      const opposite = book.pairs[to]?.[from];
      const edge = opposite && returns.get(opposite);
      if (!edge) return;
      if (Object.hasOwn(book.crater, opposite) && terrain !== 'intact')
        return {state: 'terrain', intact: edge, crater: undefined} as const;
      return {state: 'available', edge} as const;
    }
    if (!walks.has(id)) return;
    const change = book.crater[id];
    if (change && !terrain) return {state: 'terrain', intact: walks.get(id)!, crater: walks.get(change[0])!} as const;
    check(!terrain || (change && (terrain === 'crater' || terrain === 'intact')), 'terrain');
    return {state: 'available', edge: walks.get(change && terrain === 'crater' ? change[0] : id)!} as const;
  }
  const switches = (book.waypoints?.switches ?? []).map(({flag, claim}) => ({flag, claim}));
  return {switches, unavailable, rules, solve, approaches, walkingOrigins, walkingRange, range, preview, inspect, requirements, checkThresholds, pending, direct,
    // One-way drops always need a detour. Confirmed doors can share the original approach.
    // 单向落差必须查找绕路。沿线的门都已确认打开后，才可在原支路上转向。
    mayDivert: (id: string, fulfilled?: ReadonlySet<string>) =>
      diversions.has(id) || !!thresholds.get(id)?.some(([flag]) => !fulfilled?.has(flag)),
    returnVia: (id: string) => returnsVia.get(id),
    walkingEdges: (world?: Terrain) => planners(world).entries.values(),
    byId: (id: string) => walks.get(id),
    removedByCycle: (id: string, origin: string) => removedOrigins.get(id) === origin,
    returning: (id: string) => returns.get(id),
    starts: () => new Set(outgoing.keys()), destinations: (id: string) => new Set(outgoing.get(id))};
}

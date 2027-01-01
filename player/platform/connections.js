import {connectFrom, gateFor, rankConnections, readTrack} from '../../core/dist/journey/index.js';
import {disambiguate, stagesFor} from './places.js';
import {confirmedGate, routeRequirements} from './passages.js';
import {mapProjection, projectionAnchor} from '../views/geometry.js?well148_1_1';

// A direct bookmark can open any stage. Suggestions must respect the outstanding steps.
// 玩家可以直接查看任意阶段。顺路推荐只列出下一项尚未完成的步骤。
function nextAward(catalog, row, claims) {
  if (claims.has(row.recordId)) return false;
  const stages = stagesFor(catalog, row.target.itemId);
  return !stages || stages.find(step => !claims.has(step.recordId))?.siteId === row.site.siteId;
}

function wantedAt(catalog, target, todo) {
  return todo.has(target.itemId) || (todo.size > 0 && todo.has(catalog.atSite(target.itemId, target.siteId).todoId));
}

function available(catalog, siteId, {claims, todo, only}) {
  const items = only ? [only.itemId] : catalog.itemsAt(siteId);
  const choices = items.map(id => catalog.getBySite(id, siteId))
    .filter(row => row && (only || nextAward(catalog, row, claims)));
  const wanted = choices.filter(row => wantedAt(catalog, row.target, todo));
  return wanted.length ? wanted : choices.slice(0, 1);
}

function candidates(catalog, sites, source, context) {
  const {fromGrace, todo} = context;
  const here = source?.site.position;
  const queue = new Map();
  for (const [siteId, access] of sites) {
    if (siteId === context.siteId) continue;
    const rows = available(catalog, siteId, context);
    if (!rows.length) continue;
    const position = rows[0].site.position;
    // Map proximity only schedules reads. The journey module ranks actual walking distances.
    // 图上距离只安排读取顺序。行程模块会按实走距离给结果排序。
    const priority = fromGrace || !here ? access.meters : position.layer === here.layer ?
      Math.hypot(position.point[0] - here.point[0], position.point[1] - here.point[1]) : Infinity;
    const batch = queue.get(access.routeId) ?? {access, rows: [], priority, todo: false};
    batch.rows.push(...rows);
    batch.priority = Math.min(batch.priority, priority);
    batch.todo ||= rows.some(row => wantedAt(catalog, row.target, todo));
    queue.set(access.routeId, batch);
  }
  return [...queue.values()].sort((a, b) => Number(b.todo) - Number(a.todo) || a.priority - b.priority ||
    a.access.routeId.localeCompare(b.access.routeId));
}

function action(track, part, reverse) {
  const index = reverse ? part - 1 : part;
  const gap = track.trace.receipt?.gaps?.[index];
  const link = track.evidence.links[index];
  if (!gap || !link) return;
  if (!reverse) return gap.detail;
  if (!link.reverse) throw new Error('Unverified return');
  // Outward cues point in the wrong direction on a return.
  // 原说明中的方向朝向去程，返程须按核实的高差重新提示。
  const change = Math.abs(link.rise) < 0.1 ? '' :
    (link.rise > 0 ? '向下约 ' : '向上约 ') + Math.abs(link.rise).toFixed(1) + ' 米，';
  return change + (link.kind === 'map_edge' ? '沿地面交界处返回上一段。' : '核对对面的落脚点，按返程标记通过。');
}

function cues(trace, segment) {
  const {part, point, endPoint, reverse} = segment;
  const result = [];
  const steps = reverse ? trace.retrace?.steps : trace.guide?.steps;
  if (!steps || (reverse && (trace.parts.length !== 1 || trace.returnParts?.length))) return result;
  for (const [index, step, , title, hint, next, lost, marker] of steps) {
    if (index !== part) continue;
    const original = reverse ? trace.parts[part].points.length - step - 1 : step;
    // Instructions at the turn itself would send the player back to the grace.
    // 岔口处的旧返程提示会让玩家继续走回赐福，因此这一处改用后程指引。
    if (reverse ? original > point || original <= endPoint : original < point || original > endPoint) continue;
    const shown = marker === '衔接' && segment.confirmed;
    result.push({point: original, title, hint, next, lost, ...shown});
  }
  return result;
}

function segments(track, stop, reverse, includeCues, opened = [], until = track.trace.parts.length) {
  const result = [];
  for (let i = stop.part; i < until; i++) {
    const first = i === stop.part ? stop.point : 0;
    const points = track.trace.parts[i].points.slice(first);
    const last = first + points.length - 1;
    const segment = {part: i, point: reverse ? last : first, endPoint: reverse ? first : last,
      action: reverse && i === stop.part ? undefined : action(track, i, reverse),
      routeId: track.trace.id, floor: track.evidence.parts[i].floor,
      reverse, points: reverse ? points.reverse() : points};
    if (opened[i]) {
      segment.confirmed = confirmedGate(opened[i]);
      segment.action = segment.confirmed.title;
    }
    if (includeCues) {
      segment.cues = cues(track.trace, segment);
      if (segment.confirmed && segment.cues.some(cue => cue.title === segment.confirmed.title))
        segment.action = undefined;
    }
    result.push(segment);
  }
  return reverse ? result.reverse() : result;
}

function preview(session, next, match) {
  const {from, to, meters, backtrack, saved} = match;
  const gates = (next.trace.receipt?.gaps ?? []).map(gateFor);
  const opened = gates.map(gate => gate && session.mechanisms.has(gate.id) ? gate : undefined);
  const pending = gates.slice(to.part).filter(gate => gate && !session.mechanisms.has(gate.id));
  if (pending.some(gate => gate.keys > 0)) return;
  const outbound = segments(next, to, false, session.only, opened);
  const back = session.fromGrace ? [] : segments(session.start, from, true, session.only);
  const junction = {from: {part: from.part, point: from.point}, to: {part: to.part, point: to.point},
    position: from.position};
  if (back.length === 1 && from.part === 0) {
    const steps = session.start.trace.retrace?.steps ?? [];
    const marker = steps.findIndex(([part, point]) => part === 0 && point === back[0].points.length - 1);
    if (marker >= 0) junction.marker = marker + 1;
  }
  const comparable = !session.fromGrace && saved > 0 &&
    gates.slice(0, to.part).every(gate => !gate || session.mechanisms.has(gate.id));
  return {meters, backtrack, ...(comparable && {saved}), junction,
    parts: [...back, ...outbound], keysOnRoute: gates.filter(gate => gate?.key).map(gate => gate.key),
    gates: pending.map(gate => gate.label)};
}

function fallback(catalog, session) {
  const included = new Set(session.rows.flatMap(({target}) =>
    [target.itemId, catalog.atSite(target.itemId, target.siteId).todoId]));
  if (!session.fromGrace && session.access?.landing) return [];
  const places = [];
  const recommended = new Set();
  for (const key of session.only ? [session.only.itemId] : session.todo) {
    if (included.has(key)) continue;
    const {itemId, form} = catalog.todoTarget(key);
    const options = catalog.choices(itemId, {form}).filter(row => {
      const {site} = row;
      const allowed = session.only ? session.only.siteId === site.siteId && !session.claims.has(row.recordId) :
        nextAward(catalog, row, session.claims);
      return allowed && session.visible(site.access) && site.siteId !== session.siteId && (site.access.routeId || site.access.level === 'here') &&
        catalog.grace(site.access.origin)?.position;
    });
    if (!options.length) continue;
    // Compare complete local walks. No distance is known between the landing and another grace.
    // 只比较从各赐福出发的完整路程。落点到其他赐福之间的距离没有依据。
    const {target, site} = options.reduce((a, b) => a.site.access.meters <= b.site.access.meters ? a : b);
    // A category and a specific reward can recommend the very same pickup.
    // 整组和单款待办可能指向同一件物品的同一领取点。
    const pickup = JSON.stringify([itemId, site.siteId]);
    if (recommended.has(pickup)) continue;
    recommended.add(pickup);
    places.push({target, name: catalog.atSite(itemId, site.siteId).name, meters: site.access.meters,
      origin: catalog.grace(site.access.origin), siteId: site.siteId});
  }
  if (!places.length && !session.rows.length && !session.only && session.match?.obstruction) {
    const closest = session.restart;
    if (closest) {
      const {target, site} = closest.rows[0];
      places.push({target, name: catalog.atSite(target.itemId, site.siteId).name, meters: site.access.meters,
        origin: session.origin, siteId: site.siteId, local: true});
    }
  }
  return places.sort((a, b) => a.meters - b.meters);
}

function oneWayDrop(link) {
  return link?.kind === 'native_transfer' && !link.reverse && link.rise < 0;
}

// Stop before the instruction to jump. Replaying it would send the player down again.
// 回到上沿时截去跳落指引，避免把玩家再次带到下层。
function returnToLedge(session, project) {
  const {start, match, mechanisms} = session;
  const steps = start.trace.guide?.steps;
  if (!steps) return;
  const nextMarker = stop => steps.findIndex(([part, point]) => part === stop.part && point >= stop.point);
  const path = match.detour(stop => nextMarker(stop) >= 0);
  if (!path) return;
  const first = nextMarker(path.to), last = nextMarker(path.end);
  if (last <= first || steps[last][1] !== path.end.point || steps[last][7] !== '衔接') return;
  const gaps = start.trace.receipt?.gaps ?? [];
  const gates = gaps.slice(path.to.part, path.end.part).map(gateFor);
  if (gates.some(gate => gate?.keys && !mechanisms.has(gate.id))) return;
  const parts = [...segments(start, path.from, true, false),
    ...segments(start, path.to, false, false, [], path.end.part + 1)];
  if (parts.some(part => part.floor !== parts[0].floor)) return;
  if (!parts.some(part => part.points.length > 1)) return;
  const cues = steps.slice(first, last).map((step, index) => {
    const [part, point, , title, hint, next, lost, marker] = step;
    const link = start.evidence.links[part];
    const cue = {title, hint, next, lost};
    if (marker === '衔接' && oneWayDrop(link)) {
      const number = first + index + 1;
      cue.drop = {id: 'drop:' + number, kind: 'danger', primary: true,
        label: '第 ' + number + ' 步，向下约 ' + Math.abs(link.rise).toFixed(1) + ' 米',
        point: project(start.trace.parts[part].points[point])};
    }
    return cue;
  });
  return {first: first + 1, last, meters: path.meters, backtrack: path.backtrack,
    entrance: project(path.from.position), ledge: project(path.end.position), parts,
    steps: cues};
}

function obstruction(session) {
  const block = session.match?.obstruction;
  if (!block || session.fromGrace) return;
  const {origin, start, source} = session;
  const anchor = projectionAnchor(start.trace, {origin, site: source.site});
  const project = anchor && mapProjection(origin.position, anchor);
  const point = project && project(block.stop.position);
  const drop = oneWayDrop(block.link);
  const detour = drop && project ? returnToLedge(session, project) : undefined;
  return {layer: source.site.position.layer, point, detour: detour && {...detour, anchor}, label: drop ? '单向落点' : '折返受阻',
    reason: drop ? '这里落差约 ' + Math.abs(block.link.rise).toFixed(1) + ' 米，不能原路跳回。' :
      '这段路没有核实过的返程。'};
}

function commonAnchor(session, track, site, parts) {
  const {origin, source, start} = session;
  if (parts.some(part => part.floor !== parts[0].floor)) return null;
  const anchor = projectionAnchor(track.trace, {origin, site});
  if (!anchor || !start) return anchor;
  const previous = projectionAnchor(start.trace, {origin, site: source.site});
  return previous && previous.every((x, i) => Math.abs(anchor[i] - x) < 0.001) ? anchor : null;
}

export function createConnections(edition, catalog, pickups, network) {
  const starts = new Map();
  for (const entry of pickups) {
    const {routeId, origin} = entry[1];
    if (!routeId) continue;
    if (!starts.has(origin)) starts.set(origin, []);
    starts.get(origin).push(entry);
  }

  function begin(key, input) {
    const {siteId, fromGrace = false, only} = input;
    const source = catalog.getBySite(catalog.itemsAt(siteId)[0], siteId);
    const access = source?.site.access;
    const origin = (fromGrace && input.origin) || access?.origin;
    const context = {key, siteId, fromGrace, only, source, access, origin: catalog.grace(origin), index: 0, rows: [],
      todo: new Set(input.todo), claims: new Set(input.claims), mechanisms: new Set(input.mechanisms)};
    const active = network.forCycle?.(context.mechanisms) ?? network;
    const landing = fromGrace ? undefined : access?.landing;
    if (landing) context.floorStarts = new Map();
    context.visible = row => row.landing === landing && (!landing || row.origin === origin) &&
      !active.unavailable?.(row.origin, row.routeId);
    const target = only && pickups.get(only.siteId);
    let nearby = fromGrace || access?.routeId ? starts.get(origin) ?? [] : [];
    if (only) nearby = nearby.length && target?.routeId && target.origin === origin ? [[only.siteId, target]] : [];
    // A common turn on the map cannot bridge two different versions of the ground.
    // 接续的两段必须属于当前地形，并且沿途封印已解除。
    // Check a restart from the grace in full. For a shared turn, test doors on the traversed steps.
    // 从赐福重新出发时核对整条路线。在岔口接续时只检查途中经过的门。
    const ready = (row, span) => !network.pending(row?.routeId, input.world, context.mechanisms, span);
    const partial = fromGrace ? undefined : [0, 0];
    const choices = fromGrace || ready(access, partial) ? nearby.filter(([, row]) => context.visible(row) && ready(row, partial)) : [];
    const queue = candidates(catalog, choices, source, context);
    const restart = !landing && queue.filter(group => ready(group.access)).reduce((best, group) => !best || group.access.meters < best.access.meters ? group : best, null);
    return {...context, queue, restart};
  }

  let current, serial = 0;
  return async (input, signal) => {
    const {siteId, fromGrace, origin, todo, claims, mechanisms, cursor, budget = 10, limit = 8} = input;
    if (![budget, limit].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError('Invalid search budget');
    signal?.throwIfAborted();
    const token = ++serial;
    const key = JSON.stringify([siteId, !!fromGrace, origin, todo, claims, mechanisms, input.only, input.world]);
    const session = cursor && cursor === current?.cursor && key === current.key ? current : begin(key, input);
    current = session;
    function active() {
      signal?.throwIfAborted();
      if (token !== serial) throw new DOMException('Superseded request', 'AbortError');
    }
    async function read(access) {
      const track = await readTrack(edition, access.routeId, access.origin, signal);
      active();
      network.checkThresholds(track.trace.id, track.stops.length);
      if (session.floorStarts) {
        const last = track.evidence.parts.length - 1;
        const first = track.stops.findIndex(stop => stop.part === last);
        const floor = track.evidence.parts[last];
        if (first <= 0 || !floor.reverse || floor.anchors[0] !== session.access.landing)
          throw new Error('Unverified pickup floor');
        session.floorStarts.set(track.trace.id, first);
      }
      return track;
    }

    let problem;
    if (session.access?.routeId && !session.fromGrace && !session.start) {
      try {
        session.start = await read(session.access);
        // Stop both traces at the landing. A grace detour through the unverified approach has no known length.
        // 两条路线都只回溯到落脚处。通往赐福的前段尚未核实，不能用来计算节省的路程。
        session.match = connectFrom(session.start, false, (id, first, last) =>
          (!session.floorStarts || Math.min(first, last) >= session.floorStarts.get(id)) &&
          !network.pending(id, input.world, session.mechanisms, [first, last]));
        if (!session.start.evidence.canDepart) session.queue = [];
      } catch {
        active();
        problem = 'departure';
      }
    }
    const end = Math.min(session.queue.length, session.index + budget);
    while (!problem && session.index < end) {
      const {access, rows} = session.queue[session.index];
      let next;
      try {
        next = await read(access);
      } catch {
        // Leave the interrupted route at the cursor. Its availability is still unknown.
        // 读取失败时保留当前位置，重试时从同一条路线继续。
        active();
        problem = 'route';
        break;
      }
      const match = session.fromGrace ? connectFrom(next, true)(next) : session.match(next);
      const path = match && preview(session, next, match);
      if (path) {
        const {gates, ...line} = path;
        for (const {target, source, site, recordId} of rows) {
          session.rows.push({...line, target, site, siteId: target.siteId, recordId, name: catalog.atSite(target.itemId, site.siteId).name,
            projectionAnchor: commonAnchor(session, next, site, line.parts),
            place: site.name, origin: session.origin, todo: wantedAt(catalog, target, session.todo),
            requirements: [...new Set([...routeRequirements(source.requirements, line.keysOnRoute), ...gates])]});
        }
      }
      session.index++;
    }
    active();
    const more = !!problem || session.index < session.queue.length;
    const state = problem ? 'retry' : more ? 'more' : session.rows.length ? 'ready' : 'empty';
    session.cursor = more ? String(token) : undefined;
    const rows = rankConnections(session.rows).slice(0, limit);
    const hints = new Map();
    for (const row of rows) {
      const id = row.target.itemId;
      if (!hints.has(id)) hints.set(id, disambiguate(catalog.choices(id)));
      row.hint = hints.get(id).get(row.siteId);
    }
    return {state, origin: session.origin, cursor: session.cursor, checked: session.index, total: session.queue.length,
      rows, obstruction: obstruction(session), fallback: more ? [] : fallback(catalog, session), problem};
  };
}

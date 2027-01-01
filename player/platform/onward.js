import {gateLabels, pickupSpan, selectedFootpaths, shorterCrossing} from '../../core/dist/journey/index.js';
import {tripChecks} from './passages.js';
import {displayPart, mapProjection, projectionAnchor} from '../views/geometry.js?well148_1_1';

const labels = new Map(gateLabels());
const allGates = new Set(labels.keys());

// Keep the route warning beside the temporary check, even before the first step.
// 临时条件旁同时显示路线风险，出发前即可核对。
export function gateStatus(ids, opened, legs, notices) {
  return [...new Set(ids)].map(id => {
    const gate = {id, label: labels.get(id), open: opened.has(id)};
    if (tripChecks.has(id)) {
      const leg = legs?.find(edge => edge.conditions?.includes(id));
      if (leg && notices?.[leg.id]) gate.warning = notices[leg.id];
    }
    return gate;
  });
}

// Only a direct walk fixes the gate list in advance. A longer trip may bypass a gate.
// 直达路线可以逐项列出通行条件。多段行程可能绕行。
export function directGateHints(graph, anchor, reverse, reach, {facts, world}) {
  const hints = new Map();
  if (!reach.complete) return hints;
  for (const other of reach.conditional) {
    const route = reverse ? graph.direct(other, anchor) : graph.direct(anchor, other);
    if (route?.state !== 'available' || !route.edge.conditions) continue;
    const terrain = graph.requirements(route.edge.id).terrain;
    if (terrain && terrain !== world) continue;
    const missing = gateStatus(route.edge.conditions, facts.fulfilled).filter(gate => !gate.open);
    if (missing.length) hints.set(other, missing.map(gate => gate.label));
  }
  return hints;
}

// Earlier links identify the site alone. Keep a selected drop only if it belongs to this site.
// 旧链接只登记地点。交换起终点时，仅保留该地点确实提供的物品。
export function departureSite(catalog, id, selected) {
  const choices = catalog.itemsAt(id);
  const item = choices.includes(selected) ? selected : choices[0];
  const site = item && catalog.getBySite(item, id)?.site;
  if (!site || site.access.level === 'recorded') return;
  return {id, itemId: item, name: site.name, position: site.position, site};
}

// Keep the original map anchor when reversing a path or leaving it at a fork.
// 返程或从岔口接续时，投影仍沿用原路线的起点。
function pickupPart(segment, tracks, catalog, sites, assets, junction) {
  const {routeId, origin, first, last} = segment;
  const track = tracks.get(routeId);
  const grace = catalog.grace(origin);
  const site = segment.exit ? catalog.grace(segment.exit) : sites.find(s => s.access.routeId === routeId) ?? grace;
  const trace = pickupSpan(track, first, last);
  // From a lower fork, keep the grace as the map reference even for a clipped outlet.
  // 从下层岔口绕回赐福时，截取的路段也沿用赐福的投影基准。
  const anchor = track.projectionAnchor ?? projectionAnchor(track.trace, {origin: grace, site});
  const parts = trace.parts.map(part => displayPart(part, assets));
  // Keep the planner's exact interval even when the slice covers an entire pickup.
  // 即使刚好走完整条取物路线，横轴也沿用规划器记录的起止里程差。
  const guide = {...trace.guide, length: Math.abs(track.stops[last].distance - track.stops[first].distance)};
  return {origin: grace, arrival: last === 0 ? grace : site, section: {kind: 'walk', junction},
    trace: {...trace, guide, parts, projectionAnchor: anchor}};
}

// Use the destination's own instructions even when a neighbouring track ends at the same anchor.
// 多个取物点可能共用落脚点。即使沿另一条路线抵达，也要显示所选目标的提示。
function arrivalCue(trace) {
  const {guide, parts} = trace ?? {};
  const step = guide?.steps.at(-1);
  if (step?.length === 7 && step[0] === parts.length - 1 && step[1] === parts.at(-1).points.length - 1)
    return {label: guide.labels.at(-1), step};
}

// Keep the clipped indices and change only the final instruction, never an intermediate junction.
// 截取路段后保留新的标记序号，只替换最后一步的说明，中途岔口不显示终点提示。
function finishPickup(legs, site, arrival) {
  const part = legs.at(-1)?.part;
  if (!arrival) return;
  const clipped = arrivalCue(part?.trace);
  if (!clipped) return;
  const {guide} = part.trace;
  part.arrival = site;
  part.trace.guide = {...guide,
    steps: [...guide.steps.slice(0, -1), [...clipped.step.slice(0, 3), ...arrival.step.slice(3)]],
    labels: [...guide.labels.slice(0, -1), arrival.label],
  };
}

// Include a return witness even when the destination is a grace. The index only narrows
// the search. The ordinary planner verifies each junction and directed step.
// 即使终点是赐福，也要查找已登记的返程岔路。索引只缩小搜索范围，岔口和方向仍由规划器核验。
function approaches(start, end, directory, network) {
  const sites = end ? [start, end] : [start];
  const {origin, routeId} = start.access;
  if (end && routeId === end.access.routeId) return {sites};
  const sameOrigin = end && origin === end.access.origin;
  const group = sameOrigin ? network.sharedPaths?.(origin, routeId, end.access.routeId) : undefined;
  // Reuse branches already packed with both approaches. A shared index or a local
  // landing keeps its own scope. Only trips across origins can need transit data.
  // 复用两端分包内已有的支路。共用索引和当地落点沿用各自的范围，跨赐福才查中途通道。
  const across = end && !sameOrigin;
  const packed = across || (!group && start.access.level === 'walk' && end?.access.level === 'walk');
  const nearby = packed ? new Set([routeId, end.access.routeId]) : undefined;
  const scope = {sites, nearby, across};
  const shared = sameOrigin && !group &&
    sites.some(site => site.access.level === 'walk' && network.mayDivert(site.access.routeId));
  const via = network.returnVia(routeId);
  if (!group && !shared && !via) return scope;
  const seen = new Set(sites.map(s => s.access.routeId));
  for (const site of directory.approaches(origin)) {
    const id = site.access.routeId;
    if ((site.access.level !== 'walk' && !site.access.landing) || site.access.landing !== start.access.landing ||
        site.access.origin !== origin || site.position.layer !== start.position.layer ||
        seen.has(id) || network.unavailable(origin, id)) continue;
    if (!via?.has(id) && !(group ? group.has(id) : shared && network.mayDivert(id))) continue;
    seen.add(id);
    sites.push(site);
  }
  return scope;
}

export async function onward({edition, network, catalog, graces, directory, assets, graceWalk}, detail, selection, signal) {
  const origin = departureSite(catalog, selection.fromSite, selection.fromItem);
  if (!origin) return {state: 'missing'};
  const {site, item, target} = detail;
  const end = site ?? item;
  const destination = site?.siteId ?? item.id;
  const layer = origin.position.layer;
  // A different approach can bypass a door, but cannot change when loot appears.
  // 从另一侧接近可能绕过门槛，物品出现的条件仍然相同。
  const base = {origin, item, site: end, destination, continuation: target, fromSite: origin.id,
    requirement: detail.grant?.condition};
  const stop = reason => ({...base, state: 'interrupted', reason});
  if (network.unavailable?.(origin.site.access.origin, origin.site.access.routeId) ||
      network.unavailable?.(site?.access.origin ?? destination, site?.access.routeId))
    return stop('本周目确认的王城状态与所选地点不符，请核对王城化灰进度。');
  if (end.position?.layer !== layer) return stop('起点和终点不在同一位面。');
  if (destination === origin.id) return stop('你选的起点和终点是同一处。');
  if (site?.access.level === 'recorded') return stop('这处地点尚缺完整的步行轨迹。');
  if ((site?.access.approach === 'unverified' || origin.site.access.approach === 'unverified') &&
      (origin.site.access.landing !== site?.access.landing || site.access.origin !== origin.site.access.origin))
    return stop('这段来路尚未核实。你可以在附近已接通的取物点之间步行。');
  if (site?.access.landing && origin.site.access.landing && site.access.origin === origin.site.access.origin &&
      site.access.landing !== origin.site.access.landing)
    return stop('这两处地点分属不同的传送落点。请回到地点列表，选择与起点相同的场景。');
  if (origin.site.access.landing !== site?.access.landing ||
      (site?.access.landing && site.access.origin !== origin.site.access.origin))
    return stop('这条路需要经过传送门。到达同一层后，可以在这一层的取物点之间步行。');
  const {sites, nearby, across} = approaches(origin.site, site, directory, network);
  const {world, opened} = selection;
  const required = new Set([origin.site, site].map(s => network.requirements(s?.access.routeId).terrain).filter(Boolean));
  if (required.size > 1) return stop('这两处地点分属陨石坑出现前后的地形。');
  const [terrain] = required;
  const {walk, tracks, meetTrail, equivalent} = await selectedFootpaths(edition, network, {
    layer, graces, sites, world: terrain ?? world, signal, nearby,
  });
  function includePeers(grace) {
    if (!directory) return;
    for (const peer of directory.approaches(grace)) {
      if (tracks.has(peer.access.routeId) && !sites.includes(peer)) sites.push(peer);
    }
  }
  if (nearby) {
    includePeers(origin.site.access.origin);
    if (across) includePeers(site.access.origin);
  }
  const permissions = new Set(opened);

  // Zero-length site bindings carry permissions but no geometry.
  // 领取点与落脚点之间只核对通行许可，不额外画线。
  function adjacent(a, b) {
    return a && b && a.routeId === b.routeId && a.origin === b.origin &&
      a.last === b.first && (a.last - a.first) * (b.last - b.first) > 0;
  }
  function spans(path, pick) {
    let previous;
    // A shared stop only needs a turn cue when the chosen path changes tracks.
    // 经过共用锚点时，只有实际换路才标记岔口。通行条件已按原路段逐项核验。
    const roads = [];
    for (const road of path.roads) {
      const next = pick ? pick(road) : road.segment, prev = roads.at(-1)?.segment;
      // A clearer guide can remove a change of track, never insert a new one.
      // 只允许合并原有路段，不能在连续的步道中另设岔口。
      const join = adjacent(prev, next);
      if (!join && pick && adjacent(previous, road.segment)) return;
      previous = road.segment;
      if (join) {
        prev.last = next.last;
        if (next.exit) prev.exit = next.exit;
      } else if (next) roads.push({segment: {...next}});
      else if (network.byId(road.id)) roads.push(road);
    }
    return roads;
  }

  function legs(path) {
    const ordinary = spans(path);
    const direct = equivalent && path.roads.every(r => r.segment || !network.byId(r.id)) && spans(path, equivalent);
    const roads = direct && direct.length < ordinary.length ? direct : ordinary;
    return roads.map((road, i) => {
      if (!road.segment) return road;
      const junction = Boolean(roads[i + 1]?.segment && road.segment.last !== 0);
      return {part: pickupPart(road.segment, tracks, catalog, sites, assets, junction)};
    });
  }

  function gateLeg({segment, from, to}) {
    const grace = id => '「' + catalog.grace(id).name + '」';
    if (from === origin.id) return '返回' + grace(origin.site.access.origin);
    if (site && to === destination) return '从' + grace(site.access.origin) + '前往终点';
    if (segment) return segment.first > segment.last ? '返回' + grace(segment.origin) : '从' + grace(segment.origin) + '前往终点';
    return '从' + grace(from) + '前往' + grace(to);
  }

  // A preview identifies the doors on this exact directed span. Only a real walk
  // can supply instructions or contribute a distance.
  // 预查只用来找出选中方向上的门。步行指引和里程只能取自当前条件下能走的路线。
  function inspect(from, to) {
    const current = walk(from, to, permissions);
    const locked = current.state !== 'available';
    const path = locked ? walk(from, to, allGates) : current;
    if (path.state !== 'available') return;
    return {...path, locked, gates: conditions(path.roads)};
  }
  function conditions(roads) {
    const gates = gateStatus(roads.flatMap(edge => edge.conditions ?? []), permissions);
    for (const gate of gates) {
      const first = roads.find(edge => edge.conditions?.includes(gate.id));
      gate.leg = gateLeg(first);
    }
    return gates;
  }
  async function shorten(path) {
    const roads = [];
    for (const edge of path.roads) {
      if (edge.segment || !edition.hasTransit?.(edge.id)) {
        roads.push(edge);
        continue;
      }
      const option = await shorterCrossing(edition, network, edge, {layer, graces, world: terrain ?? world, signal}, permissions);
      if (!option) {
        roads.push(edge);
        continue;
      }
      for (const [key, value] of option.tracks) tracks.set(key, value);
      includePeers(edge.from);
      roads.push(...option.roads);
      path.meters += option.meters - edge.cost;
    }
    // A fractional approach distance can break a tie between two equal whole-metre paths.
    // Keep one active, unconditional grace leg when its distance is exactly the same.
    // 取物段的小数里程可能打破两条等长路线的平局。两段赐福路都没有门槛时优先用等长的单段通路。
    const plain = edge => edge && !edge.segment && !edge.conditions?.length && !edge.unlock &&
      !edge.disabledBy && !edge.risk && network.byId(edge.id);
    const compact = [];
    for (const edge of roads) {
      const prev = compact.at(-1);
      if (plain(prev) && plain(edge) && prev.to === edge.from) {
        const direct = [...network.walkingEdges(terrain ?? world)].find(r =>
          r.from === prev.from && r.to === edge.to && r.cost === prev.cost + edge.cost && plain(r));
        if (direct) {
          compact[compact.length - 1] = direct;
          continue;
        }
      }
      compact.push(edge);
    }
    path.roads = compact;
    path.gates = conditions(compact);
  }
  const arrival = site && arrivalCue(tracks.get(site.access.routeId)?.trace);
  const needsTerrain = terrain && terrain !== world;
  const chooseTerrain = meters => ({...base, state: 'terrain', costs: {[terrain]: meters}});
  const path = inspect(origin.id, destination);
  if (path && !path.locked) {
    if (across && !needsTerrain) await shorten(path);
    const meters = Math.round(path.meters);
    if (needsTerrain) return chooseTerrain(meters);
    const parts = legs(path);
    if (!parts.length) {
      const hint = arrival ? arrival.step.slice(4, 6).join('') : '';
      return stop('两处地点共用同一个落脚点。' + hint);
    }
    finishPickup(parts, site, arrival);
    return {...base, state: 'march', meters, legs: parts, gates: path.gates};
  }
  if (needsTerrain && path) return chooseTerrain(null);
  const blocked = path ? {...base, state: 'locked', gates: path.gates} : stop('目前找不到能从这里走完全程的路线。');

  // Keep both approaches only if they can actually be walked. Between the two graces
  // reuse the same terrain choices, directions and numbered markers as a grace trip.
  // 首尾两段都能按指定方向走通时，才接入赐福之间已有的地形选项、文字走法和编号路标。
  const from = origin.site.access.origin, to = site?.access.origin ?? destination;
  const head = inspect(origin.id, from);
  if (!head) return path ? blocked :
    {...stop('从这处取物点无法沿原路返回出发赐福。'), noReturn: true};
  if (from === to) return blocked;
  const tail = site && inspect(to, destination);
  if (site && !tail) return blocked;
  const middle = graceWalk(network, from, to, {
    ...selection, world: terrain ?? world, ends: {from: origin.id, to: destination}
  });
  const locked = head.locked || tail?.locked;
  if (middle.state === 'terrain') {
    const costs = {};
    for (const [key, meters] of Object.entries(middle.costs)) {
      if (terrain && terrain !== key) continue;
      costs[key] = locked || meters === null ? null : Math.round(head.meters + meters + (tail?.meters ?? 0));
    }
    return Object.keys(costs).length ? {...base, ...middle, costs} : blocked;
  }
  if (!middle.waypoints?.length && (path || middle.state !== 'locked'))
    return middle.blockedBy && !path ? {...blocked, blockedBy: middle.blockedBy} : blocked;
  if (needsTerrain) return chooseTerrain(null);

  // Report a shared seal once. A shorter alternative through another gate must
  // not become a requirement for leaving the pickup or reaching the destination.
  // 同一处封印只提示一次。捷径上的门不能成为取物点出发或抵达终点的前提。
  const gates = [];
  function add(rows, leg) {
    for (const gate of rows ?? []) {
      if (!gates.some(g => g.id === gate.id)) gates.push(leg ? {...gate, leg} : gate);
    }
  }
  add(head.gates);
  if (!middle.waypoints) add(middle.gates, gateLeg({from, to}));
  add(tail?.gates);
  if (locked || !middle.waypoints?.length) return {...base, state: 'locked', gates};
  add(middle.gates, '另一条路线');
  const points = middle.waypoints.slice();

  // A reviewed landmark can end a pickup leg instead of walking back to the grace.
  // Use the same retained spans in the overview, the step reader and the elevation profile.
  // 在已核准的地标交接，省去折返赐福的路程。总览、逐步引导和高差图共用截取后的路段。
  async function approach(path, leaving) {
    const index = leaving ? 0 : points.length - 2;
    const key = leaving ? 'before' : 'after';
    const row = points[index];
    const ref = row.trails?.[key];
    const place = leaving ? 0 : points.length - 1;
    const grace = points[place];
    const join = ref?.join && grace.position?.layer === layer
      ? await meetTrail(path.roads, grace.id, ref, key, permissions) : null;
    if (!join) return {preview: legs(path)};
    const preview = join.segments.map((part, i, all) => ({
      part: pickupPart(part, tracks, catalog, sites, assets, i + 1 < all.length),
    }));
    const trails = {...row.trails};
    delete trails[key];
    points[index] = {...row, trails: Object.keys(trails).length ? trails : undefined};
    const point = mapProjection(grace.position, join.start)(join.position);
    points[place] = {...points[place], id: 'landmark-' + ref.anchor, kind: 'landmark',
      name: ref.landmark, position: {layer, point}};
    return {preview, branch: true};
  }

  if (head.roads.some(r => r.segment)) {
    const first = await approach(head, true);
    points.unshift({id: origin.id, name: origin.name, position: origin.position, walk: points[0].id, ...first});
  }
  if (tail?.roads.some(r => r.segment)) {
    const last = await approach(tail, false);
    finishPickup(last.preview, site, arrival);
    points[points.length - 1] = {...points.at(-1), walk: destination, ...last};
    points.push({id: destination, name: site.name, position: site.position});
  }
  return {...base, state: 'guided', waypoints: points, gates};
}

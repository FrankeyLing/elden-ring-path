import {anchorValue} from '../views/landmarks.js';
import {displayPart} from '../views/geometry.js?well148_1_1';
import {openEdition, webSource} from '../../core/dist/release/index.js';
import {graceNetwork, journeyCatalog, loadPath, planPickup, readLeg, readTrack, trailStop, travelBlock} from '../../core/dist/journey/index.js';
import {createCatalog, recordId} from '../../core/dist/catalog/index.js';

import {academyPassage} from './passages.js';
import {directoryFor} from './directory.js';
import {departureSite, directGateHints, gateStatus, onward} from './onward.js?well148_1_1';
import {createConnections} from './connections.js?well148_1_1';
import {openShare, previewReasons, sharePayload} from './sharing.js';
import {legacyEntry, prepareLegacy, validSequence} from './legacy.js';
import {indexFeatured, listPlaces, localAccess, searchLimit, stagesFor} from './places.js';

let edition, graces, searchBudget, guide, catalog, network, book, directory, connections, walkNotices;
const requests = new Map();
const readings = new WeakMap();

async function open({root, pin, budget}, signal) {
  searchBudget = searchLimit(budget);
  const read = webSource(new URL(root));
  // Match each completed read to its request, including concurrent map and search work.
  // 按请求区分每次完整读取，底图和搜索可以并发。
  edition = await openEdition(async (path, limit, owner) => {
    const meter = readings.get(owner);
    const start = performance.now();
    try {
      const bytes = await read(path, limit, owner);
      if (meter) meter.bytes += bytes.byteLength;
      return bytes;
    } finally {
      if (meter) meter.readMs += Math.round(performance.now() - start);
    }
  }, pin, signal);
  network = undefined;
  guide = await edition.registry('player-guide', signal);
  return {assets: guide.assets, version: edition.version, searchBudget};
}

async function loadIndex(signal) {
  // All three registries use the same verified edition and cancellation signal.
  // 三份索引共用已校验的版本和取消信号，可以同时读取。
  const [data, featured, graph] = await Promise.all([
    edition.registry('catalog', signal), edition.registry('featured', signal), networkForEdition(signal),
  ]);
  graces = data.graces;
  catalog = createCatalog(data, edition.version.snapshotId, edition.audience);
  book = indexFeatured(featured, catalog);
  directory = directoryFor(catalog, data.sources);
  connections = createConnections(edition, catalog, directory.sites, graph);
  return {graces: data.graces, items: data.items.map(row => row.id), names: data.items.map(row => [row.id, row.name]),
    forms: data.items.flatMap(({id}) => catalog.forms(id).map(({name, todoId}) => [todoId, {itemId: id, form: name}])),
    switches: graph.switches, claims: catalog.claimIds(), previousClaims: catalog.previousClaims,
    sites: [...directory.sites.keys()], mausoleums: catalog.mausoleums(), counts: directory.counts(),
    featured: book.featured, entries: book.entries};
}

function collection(itemId, siteId) {
  const set = catalog.setFor(itemId);
  if (!set) return;
  const members = set.items.map(id => {
    const site = siteId && catalog.getBySite(id, siteId);
    const records = catalog.choices(id).map(choice => choice.recordId).filter(Boolean);
    return {id, name: catalog.named(id).name, target: site?.target, records};
  });
  return {name: set.name, members};
}

async function detail({itemId, offset, selection, form, ...requested}, signal) {
  const base = catalog.named(itemId);
  if (!base) return {state: 'missing'};
  const forms = catalog.forms(itemId);
  const selected = forms.find(f => f.name === form) ?? (forms.length === 1 && !form ? forms[0] : undefined);
  if (form && !selected && (forms.length || form !== base.name)) return {state: 'unknown-form', alternative: itemId};
  const item = selected ? {...base, ...selected} : base;
  const filters = selected ? {form: selected.name} : {};
  if (item.kind === 'grace') {
    const from = selection.origin;
    const graph = item.position && await networkForEdition(signal, selection.opened);
    const approach = graph && from && from !== item.id && graceWalk(graph, from, item.id, selection);
    const travel = approach && travelToGrace(graph, from, item.id, selection);
    return {state: 'grace', item, approach, travel, connected: graph?.starts().has(item.id), groups: directory.groupsFor(item.id)};
  }
  const specific = requested.siteId || requested.sourceId || requested.claimId;
  const tasks = catalog.sources(itemId, filters.form).filter(row => !row.sites.length)
    .map(row => ({...row, reverseReward: catalog.reverseReward(row), recordId: recordId(row, itemId)}));
  const count = catalog.choicePage(itemId, filters, 0, 1).total;
  const selectedTask = !requested.siteId && !requested.claimId &&
    tasks.find(row => row.sourceId === requested.sourceId);
  const result = !selectedTask && (specific || (count === 1 && !tasks.length && !forms.length))
    ? catalog.resolve({itemId, ...requested, ...filters}) : null;
  const set = collection(itemId, result?.value?.site.siteId);
  if (result?.state !== 'resolved') {
    const graph = await networkForEdition(signal, selection.opened);
    const access = localAccess(edition.version, selection, graph, searchBudget);
    const prior = selected && requested.siteId && catalog.atSite(itemId, requested.siteId);
    const mismatch = prior && prior.name !== selected.name ? prior.name : undefined;
    return {state: result?.state ?? 'choose', item, tasks, count, set, forms, form: filters.form, mismatch,
      selectedTask: selectedTask?.sourceId, ...listPlaces(catalog, item, offset, selection, access, graph, filters)};
  }
  const {source, target, site} = result.value;
  const {sites, ...grant} = source;
  grant.reverseReward = catalog.reverseReward(source);
  grant.items = catalog.itemsAt(site.siteId);
  const stages = stagesFor(catalog, itemId);
  const route = site.access.routeId;
  grant.condition = guide.siteRequirements?.[site.siteId];
  grant.equipment = (guide.equipment?.[route] ?? []).map(need =>
    ({...need, name: catalog.named(need.itemId).name}));
  grant.notice = guide.notices?.[route];
  const reward = source.details?.rewards.find(r => r.itemId === itemId);
  const rule = network.switches.find(row => row.claim === result.value.recordId);
  return {state: 'resolved', item: catalog.atSite(itemId, site.siteId), grant, reward, target, site, set, stages,
    recordId: result.value.recordId, origin: catalog.grace(site.access.origin),
    ...(rule && {switch: {...rule, active: selection.opened.includes(rule.flag)}}),
    featured: book.bySite.get(site.siteId)};
}

async function historical({key, node, member, proof}, signal) {
  if (node) {
    const candidates = Object.keys(guide.guides).filter(k => guide.guides[k].node === node ||
      k === 'exile' && guide.denied === node);
    if (candidates.length !== 1) {
      if (proof || member) return null;
      const items = new Set(candidates.map(id => book.entries[id]?.itemId));
      const itemId = candidates.length ? items.size === 1 && items.values().next().value : node;
      const item = itemId && catalog.named(itemId);
      return item && item.kind !== 'grace' && catalog.choicePage(itemId, {}, 0, 1).total > 1 ? {itemId} : null;
    }
    key = candidates[0];
  }
  const entry = legacyEntry(key, book, catalog);
  if (!entry || (member != null && (entry.members.length < 2 || !entry.members.includes(member)))) return null;
  if (proof) {
    const prior = entry.endpoint ? entry :
      guide.guides[key] ?? (await edition.registry('player-trails', signal)).items[key];
    if (!prior || prior.entity !== proof.entity || prior.relation !== proof.relation ||
        prior.endpoint !== proof.endpoint || proof.v !== edition.version.snapshotId ||
        proof.rules !== edition.version.rulesVersion || !validSequence(proof.seq)) return null;
  }
  return {itemId: member ?? entry.itemId, sourceId: entry.sourceId, siteId: entry.siteId};
}

async function networkForEdition(signal, opened) {
  if (!network) {
    const walks = await edition.registry('grace-walks', signal);
    network = graceNetwork(walks, edition.version, Object.keys(guide.graces), guide.travelPolicy ?? null);
    walkNotices = walks.notices;
  }
  return network.forCycle(opened);
}

function travelConfirmation(graph, from, to, options) {
  const preview = graph.preview({...options, from, to}, options.world);
  if (!preview) return;
  const endpoint = id => ({id, name: catalog.grace(id).name});
  return {...preview, from: endpoint(preview.from), to: endpoint(preview.to)};
}

function travelToGrace(graph, from, to, selection) {
  const options = localAccess(edition.version, selection, graph, searchBudget);
  const {facts, preference, world, budget} = options;
  const {travel} = graph.solve({from, to, preference, facts, budget}, world);
  if (travel.state === 'budget') return {state: 'budget', reason: 'budget'};
  if (travel.state === 'available') {
    const steps = travel.route.map(edge => ({
      kind: edge.kind, from: catalog.grace(edge.from), to: catalog.grace(edge.to),
      ...(edge.kind === 'walk' && {meters: edge.cost}),
    }));
    return {state: 'available', steps};
  }
  const reason = travelBlock(graph.rules, facts, from, to) ?? 'no-transfer';
  return {state: 'blocked', reason, confirm: travelConfirmation(graph, from, to, options)};
}

function inspectWalk(graph, from, to, world, opened, {pickup, ends, segment = false}) {
  const walk = graph.inspect(from, to, searchBudget, world, opened, pickup, ends);
  // A detour can replace a whole trip, but each numbered segment previews its own gate.
  // 整趟行程可优先绕行。展开指定路段时须保留该段的门槛和轨迹。
  if (walk.state === 'locked' && (segment || !walk.waypoints)) {
    const preview = graph.inspect(from, to, searchBudget, world, new Set([...opened, ...walk.gates]), pickup, ends);
    if (preview.state === 'available') walk.preview = preview.legs;
  }
  return walk;
}

function graceWalk(graph, from, to, {world, opened, ends}, pickup) {
  if (graph.unavailable(from) || graph.unavailable(to)) return {state: 'blocked', otherCapital: true};
  const facts = new Set(opened);
  const walk = inspectWalk(graph, from, to, world, facts, {pickup, ends});
  if (walk.gates) walk.gates = gateStatus(walk.gates, facts, walk.legs ?? walk.preview, walkNotices);
  if (walk.waypoints) walk.waypoints = walk.waypoints.map((point, index, points) => {
    const place = point.name ? point : {...catalog.grace(point.id), ...point};
    const next = points[index + 1]?.id;
    if (!point.walk) return place;
    // Opening a leg can choose a shorter multi-stop walk. Draw the same walk in the overview.
    // 打开单段时可能会途经其他赐福来缩短路程。总览也采用这条走法。
    if (point.walk !== next) throw new Error('Unmatched itinerary leg');
    const part = inspectWalk(graph, point.id, point.walk, world, facts, {segment: true});
    return {...place, preview: part.legs ?? part.preview};
  });
  if (walk.state === 'blocked') {
    const range = graph.walkingRange(from, false, searchBudget, world, new Set(opened));
    const arrivals = graph.walkingRange(to, true, searchBudget, world, new Set(opened));
    if (range.complete && arrivals.complete) {
      walk.departures = range.costs.size - 1;
      walk.arrivals = arrivals.costs.size - 1;
      walk.isolated = !arrivals.conditional.size && !walk.arrivals;
      if (!pickup && !ends && !walk.blockedBy && !walk.waypoints) {
        walk.passage = academyPassage(from, to, range, arrivals, (id, reverse) =>
          graph.range(id, reverse, localAccess(edition.version, {opened}, graph, searchBudget), world));
      }
    }
  }
  return walk;
}

async function march({routeId, depart, origin: start, destination, world, then, opened}, signal) {
  const graph = await networkForEdition(signal, opened);
  const link = routeId && graph.byId(routeId);
  if (routeId && (!link || link.reverseOf || depart && depart !== link.from || destination && destination !== link.to))
    return {state: 'missing'};
  const from = link?.from ?? depart ?? start, to = link?.to ?? destination;
  const origin = catalog.grace(from), item = catalog.grace(to);
  if (!origin?.position || !item?.position) return {state: 'missing'};
  if (from === to) return {state: 'missing'};
  const route = graph.direct(from, to, undefined, routeId);
  let walk;
  if (depart || routeId) {
    if (!route || (routeId && ![route.edge?.id, route.intact?.id].includes(routeId))) return {state: 'missing'};
    if (route.state === 'terrain' && (!world || !route[world]))
      return {state: 'terrain', origin, item, costs: {intact: route.intact.cost, crater: route.crater?.cost}};
    if (route.state === 'available' && world) return {state: 'missing'};
    const edge = route.state === 'available' ? route.edge : route[world];
    const gates = edge.conditions && gateStatus(edge.conditions, new Set(opened), [edge], walkNotices);
    if (gates?.some(g => !g.open)) return {state: 'locked', origin, item, gates};
    walk = {meters: edge.cost, legs: [edge], gates};
  } else {
    walk = graceWalk(graph, from, to, {world, opened});
    if (walk.state === 'terrain' || walk.state === 'locked') return {...walk, origin, item};
    if (walk.waypoints) return {...walk, state: 'guided', origin, item};
    if (walk.state !== 'available') return {state: 'missing'};
  }
  const site = {position: item.position};
  let continuation;
  if (then?.split('~').length === 3) {
    const follow = catalog.bookmark(then);
    if (follow.state === 'resolved' && follow.value.site.access.origin === to) continuation = follow.value.target;
  }
  return {state: 'march', origin, item, site, then, continuation, meters: walk.meters, legs: walk.legs, gates: walk.gates};
}

async function plan(data, signal) {
  const graph = await networkForEdition(signal, data.opened);
  const {version} = edition;
  const {target, sequence, mode, available} = data;
  const destination = catalog.getBySite(target.itemId, target.siteId)?.site.access;
  if (destination && graph.unavailable(destination.origin, destination.routeId))
    return {state: 'other-capital'};
  const options = localAccess(version, data, graph, searchBudget);
  const {origin, revision, preference} = options;
  const query = {origin, revision, target, sequence, preference, version};
  const result = planPickup(query, edition, catalog, graph, options);
  const onlyTravel = result.answers.travel?.state === 'available' && result.answers.walk?.state !== 'available';
  const chosen = result.answers[mode ?? (!origin ? 'local' : onlyTravel ? 'travel' : 'walk')];
  const selected = chosen?.state === 'available' || result.answers.local ? result :
    planPickup({...query, origin: null}, edition, catalog, graph, options);
  const path = (chosen?.state === 'available' ? chosen : selected.answers.local).path;
  const final = path.sections.at(-1);
  const pickup = final.ref.routeId;
  const local = final.from.nodeId;
  const access = graceWalk(graph, origin ?? local, local, data, pickup);
  if (access.state === 'blocked' && graph.pending(pickup, options.world, options.facts.fulfilled))
    access.local = graceWalk(graph, local, local, data, pickup);
  const confirm = result.answers.travel?.state === 'blocked' && origin
    ? travelConfirmation(graph, origin, local, options) : undefined;
  return {access, confirm, mode: path.mode, parts: await project(path, signal), meters: path.walkingMeters,
    share: sharePayload(selected, path.mode, journeyCatalog(edition, catalog, graph)),
    answers: result.answers, origin: origin && catalog.grace(origin), available, revision};
}

// Crossings use the same calibrated frames in a grace walk and in the approach to an item.
// 赐福行程和取物行程共用同一套跨图坐标校准与换段高差。
async function displayTrace(trace, origin, signal) {
  if (!trace) return null;
  let links;
  if (trace.receipt.crossMap && trace.parts.length > 1) {
    const proof = await edition.connection(trace.id, origin, signal);
    if (proof.links.length + 1 !== trace.parts.length) throw new Error('Missing crossing');
    links = proof.links;
  }
  return {id: trace.id, returning: trace.returning, parts: trace.parts.map(part => displayPart(part, guide.assets)),
    guide: trace.guide, receipt: trace.receipt, notice: walkNotices?.[trace.id], links};
}

async function project(path, signal) {
  const loaded = await loadPath(path, edition, signal);
  return Promise.all(loaded.map(async ({section, trace}) => {
    const {from, to} = section;
    return {section, origin: catalog.grace(from.nodeId), arrival: catalog.grace(to.nodeId),
      trace: await displayTrace(trace, from.nodeId, signal)};
  }));
}

async function shared({text, selection, opened}, signal) {
  if (edition.audience !== 'public') return {state: 'restricted'};
  const graph = await networkForEdition(signal);
  const {facts} = localAccess(edition.version, selection, graph, searchBudget);
  let result;
  try {
    result = openShare(text, journeyCatalog(edition, catalog, graph), graph, facts);
  } catch (error) {
    if (error.name === 'JourneyError') return {state: 'invalid'};
    throw error;
  }
  if (!result.original) {
    const grace = catalog.grace(result.requestedOrigin);
    const origin = grace?.position ? grace.id : undefined;
    if (result.state === 'unavailable') return {state: result.state, target: result.target, origin};
    const item = catalog.named(result.requested.itemId);
    const requested = item && item.kind !== 'grace' ? result.requested : undefined;
    return {state: result.state, requested, origin};
  }
  const {target, original} = result;
  const resolved = await detail({...target, selection, offset: 0}, signal);
  const parts = await project(original, signal);
  const active = network.forCycle(opened);
  const conflict = original.sections.some(({from, to, ref}) => active.unavailable(from.nodeId) ||
    active.unavailable(to.nodeId, ref.routeId) || graph.byId(ref.routeId) && !active.byId(ref.routeId));
  const reasons = conflict ? ['原路线经过另一阶段的王城，当前周目只能预览。'] :
    previewReasons(result, parts, new Set(opened));
  return {...resolved, shared: {reasons, mode: original.mode, parts, meters: original.walkingMeters,
    origin: catalog.grace(original.origin), revision: selection.revision}};
}

async function verifyArrivals(records, signal, returnsOnly = false) {
  const graph = await networkForEdition(signal);
  const requested = new Map();
  const returning = new Set();
  for (const {id, history} of records) {
    const pickup = directory.sites.get(id);
    for (const {value} of history) {
      if (!value) continue;
      const [routeId, part, point, ...position] = JSON.parse(anchorValue(value));
      if (returnsOnly && !graph.returning(routeId)) continue;
      const from = routeId === pickup?.routeId ? pickup.origin : graph.byId(routeId)?.from;
      if (!from) throw new Error('Unknown landmark');
      const group = requested.get(routeId) ?? {from, marks: []};
      group.marks.push({part, point, position, value});
      requested.set(routeId, group);
    }
  }
  for (const [id, {from, marks}] of requested) {
    const route = await edition.route(id, from, signal);
    const reverse = graph.returning(id);
    const matches = trace => {
      const indices = new Set(trace.guide.steps.map(([p, i]) => p + '/' + i));
      return ({part, point, position}) => {
        const xyz = trace.parts[part]?.points[point];
        return indices.has(part + '/' + point) && xyz?.every((x, i) => x === position[i]);
      };
    };
    const forward = matches(route);
    // Saved landmarks retain the original route key, even when their point index starts at the far end.
    // 返程地标从另一端开始计数，保存时仍沿用原路线编号。
    const backward = reverse && matches(await readLeg(edition, id, reverse.from, reverse.to, true, signal));
    for (const mark of marks) {
      if (forward(mark)) continue;
      if (backward?.(mark)) returning.add(mark.value);
      else if (!returnsOnly) throw new Error('Unverified landmark');
    }
  }
  return returning;
}

async function query(action, data, signal) {
  switch (action) {
    case 'prepare-legacy': return prepareLegacy(data, {edition, catalog, guide, book, signal});
    case 'verify-arrivals':
      await verifyArrivals(data, signal);
      return true;
    case 'open': return open(data, signal);
    case 'catalog': return loadIndex(signal);
    case 'terrain': {
      if (data !== 'index' && !/^[a-f0-9]{64}$/.test(data)) throw new Error('Unknown terrain tile');
      return edition.resource('terrain/' + data, signal);
    }
    case 'plane': return edition.resource('maps/' + guide.assets[data][0].slice('/assets/maps/'.length), signal);
    case 'search': return catalog.search(data.text, data.filters, data.offset);
    case 'walking-destinations':
    case 'walking-origins': {
      const graph = await networkForEdition(signal, data.opened);
      const reverse = action === 'walking-origins';
      const options = localAccess(edition.version, data, graph, searchBudget);
      const anchor = reverse ? data.to : data.from;
      const reach = graph.range(anchor, reverse, options, data.world, data.pickup);
      if (!data.pickup) reach.gateHints = directGateHints(graph, anchor, reverse, reach, options);
      return reach;
    }
    case 'graces': {
      const {term, area, walkable, from, layer} = data;
      const graph = await networkForEdition(signal, data.opened);
      const served = from ? graph.destinations(from) : graph.starts();
      const rows = catalog.graceList(term, area, walkable || from ? served : undefined);
      return rows.filter(row => !layer || (row.position?.layer ?? row.note?.layer) === layer)
        .map(row => ({id: row.id, connected: served.has(row.id)}));
    }
    case 'march': return march(data, signal);
    case 'ledger': {
      const records = data.filter(row => row.kind === 'journey').map(({id, before, after}) =>
        ({id, history: [{value: before}, {value: after}]}));
      if (!records.length) return directory.ledger(data);
      return directory.ledger(data, await networkForEdition(signal), await verifyArrivals(records, signal, true));
    }
    case 'connections': {
      const active = network.forCycle(data.mechanisms);
      const site = directory.sites.get(data.siteId);
      const start = data.fromGrace && data.origin || site?.origin;
      if (active.unavailable(start, data.fromGrace ? undefined : site?.routeId))
        return {state: 'empty', origin: catalog.grace(start), checked: 0, total: 0, rows: [], fallback: []};
      return connections(data, signal);
    }
    case 'shared': return shared(data, signal);
    case 'plan': return plan(data, signal);
    case 'trail': {
      const {origin, trail, reverse} = data;
      const track = await readTrack(edition, trail.routeId, origin, signal);
      const stop = trailStop(track, trail, reverse);
      const route = await displayTrace(track.trace, origin, signal);
      // Trim before drawing so a transfer beyond the fork cannot leak into this trip.
      // 绘图前先截断，避免多画岔口之后的换段动作。
      const parts = route.parts.slice(0, stop.part + 1);
      parts[stop.part].points = parts[stop.part].points.slice(0, stop.point + 1);
      return {id: route.id, parts, links: route.links?.slice(0, stop.part),
        receipt: {...route.receipt, gaps: route.receipt.gaps.slice(0, stop.part)}};
    }
    case 'link': {
      const graph = await networkForEdition(signal);
      const edge = graph.byId(data.id);
      if (!edge || edge.from !== data.from || edge.to !== data.to) throw new Error('Invalid approach');
      const trace = await readLeg(edition, edge.reverseOf ?? edge.id, edge.from, edge.to, !!edge.reverseOf, signal);
      return displayTrace(trace, edge.from, signal);
    }
    case 'material': {
      const item = catalog.named(data);
      const choices = catalog.choicePage(data, {}, 0, 3).rows.map(({site, source}) => ({
        site, origin: catalog.grace(site.access.origin), method: source.method,
      }));
      return {item, choices, tasks: catalog.sources(data).filter(row => !row.sites.length)};
    }
    case 'classes': return catalog.startingKit();
    case 'departure': return departureSite(catalog, data);
    case 'detail': {
      const result = await detail(data, signal);
      const {fromSite} = data.selection;
      if (!fromSite && result.state === 'resolved' &&
          network.forCycle(data.selection.opened).unavailable(result.site.access.origin, result.site.access.routeId))
        return {state: 'other-capital', item: result.item, site: result.site};
      if (!fromSite) return result;
      if (!['grace', 'resolved'].includes(result.state)) return {...result, departure: departureSite(catalog, fromSite)};
      return onward({edition, network: network.forCycle(data.selection.opened), catalog, graces, directory, graceWalk,
        assets: guide.assets}, result, data.selection, signal);
    }
    case 'historical': return historical(data, signal);
    default: throw new TypeError('Unknown request');
  }
}

self.onmessage = async ({data: {action, id, data}}) => {
  if (action === 'cancel') {
    requests.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  const meter = {bytes: 0, readMs: 0};
  readings.set(controller.signal, meter);
  requests.set(id, controller);
  try {
    const result = await query(action, data, controller.signal);
    if (!controller.signal.aborted) self.postMessage({id, result, meter}, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (error) {
    if (Number.isSafeInteger(error.examined)) meter.examined = error.examined;
    if (!controller.signal.aborted) self.postMessage({id, meter, error: {code: error.code, message: error.message}});
  } finally {
    requests.delete(id);
  }
};

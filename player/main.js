import {createSession, historicalLocation, reverseTrip, tripLocation} from './session/index.js?route148_1';
import {createMap} from './map/index.js?detail148_1_2';
import {findPlaces} from './map/places.js';
import {routeRelief} from './map/sheets.js?route148_1';
import {request, report} from './platform/client.js?well148_1_1';
import {cycle, downloadFile} from './platform/cycle.js';
import {pathView, guidedLines, itineraryLayer, itineraryOverlay} from './views/geometry.js?well148_1_1';
import {itineraryProfiles, walkingSteps, pickupPoints} from './views/profiles.js?guide148_1_3';
import {profileGuide} from './views/profile-guide.js?guide148_1_3';
import {aroundGrace, resume} from './views/directory.js?route148_1';
import * as next from './views/continuation.js?well148_1_1';
import {publicAddress, unavailable} from './views/share.js?route148_1';
import {classes} from './views/methods.js?route148_1';
import {records} from './views/records.js?well148_1_1';
import {resolveDraft} from './views/changes.js?route148_1';
import {guidance} from './views/landmarks.js';
import {graceDirectory} from './views/graces.js?guide148_1_3';
import {waypointPreview} from './views/comparison.js?guide148_1_3';
import {bindPanel} from './views/layout.js';
import * as ui from './views/panel.js?guide148_1_3';

const $ = id => document.getElementById(id);
const page = $('page'), input = $('search');
const home = {page: 'explore'};
const incoming = new URLSearchParams(location.search);
const demo = window.frameElement?.inert && incoming.get('paired') === '1' && incoming.get('guide');
let session, sheet, progress, directory, current, lastWalk, graces;
let graceById, cycles, nearby, continuation;
let overview;
let travelAvailable = false;
let revision = 0, scrollTimer, noticeTimer, searchTimer;
let plane, loadingPlane;
let keepingGuide = false;
const map = createMap($('map'), {
  request,
  onPlane: changePlane,
  onHover(id) {
    page.querySelector('[data-hover]')?.removeAttribute('data-hover');
    if (!id?.startsWith('site:')) return;
    page.querySelector('[data-id="' + CSS.escape(id.slice(5)) + '"]')?.setAttribute('data-hover', '');
  },
  onSelect(id) {
    if (id.startsWith('profile:')) return waypoint.selectStep(Number(id.slice(8)));
    if (id.startsWith('directions:')) {
      const row = page.querySelector('.waypoints li[data-leg="' + Number(id.slice(11)) + '"]');
      if (!row) return;
      const shortcut = page.querySelector('.profile-guide [data-passage="' + row.dataset.leg + '"]');
      if (shortcut) return shortcut.click();
      page.querySelector('.waypoints [aria-current="step"]')?.removeAttribute('aria-current');
      row.setAttribute('aria-current', 'step');
      sheet.change('reading');
      row.focus({preventScroll: true});
      row.scrollIntoView({block: 'center'});
      return;
    }
    if (keepingGuide) {
      map.highlight(null);
      return;
    }
    if (id === 'detour' && nearby?.obstruction?.detour) return selectDetour(true);
    if (id.startsWith('drop:')) {
      const cue = page.querySelector('details#' + CSS.escape(id));
      if (cue) {
        cue.open = true;
        cue.querySelector('summary').focus();
        cue.scrollIntoView({block: 'nearest'});
      }
      return;
    }
    if (id.startsWith('next:')) return junction(id.slice(5));
    if (id.startsWith('recall:')) return step(Number(id.slice(7)));
    if (id.startsWith('step:')) return step(Number(id.slice(5)));
    if (id.startsWith('site:')) return preview(id.slice(5));
    if (!id.startsWith('grace_')) return;
    const target = session.current.location;
    if (target.page === 'graces') {
      if (graces.selectable(id)) return act(graces.selection(), id);
      return;
    }
    if (!target.fromSite && target.page === 'guide' && current?.target) return act('graces');
    return selectGrace(id);
  },
});

const waypoint = waypointPreview({page, map, setPlane, readTrail, world: () => session.current.location.world});

// Carry the same departure through a new destination, form or page of search results.
// 换终点、切换款式或翻页时，保留同一处赐福或取物点及其地形状态。
function departure({origin, fromSite, fromItem, world}) {
  return {origin, fromSite, fromItem, world};
}

// Remember the chosen destination while the player searches for a different start.
// 玩家搜索另一个起点时保留原终点。多处可取的物品只在选定地点后绑定到该处。
function arrival() {
  const {location, view} = session.current;
  if (view.arrival) return view.arrival;
  const detail = current?.branch ?? current;
  if (!detail?.item || detail.shared || !['explore', 'guide', 'march', 'graces'].includes(location.page)) return;
  const {id, name} = detail.item;
  const choice = detail.choices?.find(row => row.site.siteId === view.previewId);
  const goal = graceById.has(id) ? {destination: id} :
    choice?.target ?? detail.target ?? detail.continuation ?? {itemId: id, siteId: detail.site?.siteId, form: location.form};
  return {name, goal: {page: 'graces', ...goal, world: choice?.terrain ?? location.world}};
}

function endpoint(id) {
  if (graceById.has(id)) return {target: {destination: id}};
  const detail = current?.branch ?? current;
  const choice = detail?.choices?.flatMap(row => [row, ...(row.alternatives ?? [])]).find(row => row.site.siteId === id);
  const site = choice?.site ?? detail?.site;
  if (!site?.siteId || site.siteId !== id || site.access?.level === 'recorded') return;
  return {target: choice?.target ?? detail.target ?? detail.continuation ?? {siteId: id, itemId: detail.item.id},
    world: choice?.terrain ?? session.current.location.world};
}

// A second grace completes the pair. Only an explicit origin choice replaces the start.
// 选第二处赐福时补上终点。只有明确选择出发地才更换起点。
function selectGrace(id) {
  const {location, view} = session.current;
  const start = originEndpoint(location);
  const next = start ? tripLocation(start, {destination: id}, location.world) : {...home, itemId: id, world: location.world};
  return visit(next, {arrival: view.arrival});
}

function originEndpoint({origin, fromSite, fromItem}) {
  if (fromSite) return {siteId: fromSite, itemId: fromItem};
  if (origin) return {destination: origin};
}

function changeOrigin(id) {
  const {location, view} = session.current;
  const picking = location.page === 'graces';
  const goal = view.arrival?.goal ?? (picking ? location : undefined);
  const point = endpoint(id);
  const start = point?.target;
  if (!start) return;
  const trip = tripLocation(start, goal, goal?.world ?? point.world ?? location.world);
  if (trip.page === 'guide') return visit(trip, {unclaimed: view.unclaimed, guided: view.guided,
    origins: view.origins, lookup: view.lookup}, picking);
  const position = graceById.get(id)?.position;
  const camera = position && {plane: position.layer, center: position.point, zoom: 1.2, manual: false};
  return visit(trip, trip.destination ? {} : {camera}, picking);
}

function toast(message) {
  clearTimeout(noticeTimer);
  $('notice').textContent = message;
  $('notice').hidden = false;
  noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 4200);
}

// Announce just the changed selection or heading, even when the entire list is redrawn.
// 重绘整个列表时，读屏也只播报新选中的地点或标题。
function announce() {
  const row = page.querySelector('.row[aria-current="true"]');
  const label = row?.querySelector('strong')?.textContent;
  const note = row?.querySelector('i')?.textContent;
  const heading = page.querySelector('h1')?.textContent ?? $('caption').textContent;
  const message = label ? ['已选', label, note].filter(Boolean).join(' · ') :
    [heading, page.querySelector('.subtitle')?.textContent].filter(Boolean).join(' · ');
  const region = $('announcement');
  if (region.textContent !== message) region.textContent = message;
}

function saveReading() {
  if (!session) return;
  const camera = waypoint.camera();
  session.remember({camera, scrollTop: page.scrollTop});
}

// A pickup departure can lead to a grace with no item target. Only a complete
// walk can restore step guidance after a change to the player's progress.
// 从取物点走到赐福时没有目标物品。周目进度变化后，只有全程可走才能恢复逐步引导。
function hasGuide(detail) {
  return Boolean(detail?.target || (detail?.fromSite && detail.state === 'march'));
}

// A shared route or a single branch keeps the parent trip's address as steps change.
// 查看分享路线或行程中的一段时，翻步只更新阅读位置，保留原行程的地址。
function localSteps(detail) {
  return Boolean(detail?.shared || detail?.branch);
}

function stepIndex({location, view}, detail) {
  return localSteps(detail) ? view.sharedStep : location.section;
}

// Keep the reading place in this tab only, even across a nested lookup and reload.
// 临时查询即使翻页或刷新，也只在本标签页保留原行程的阅读位置。
function readingPlace() {
  const {location, view} = session.current;
  if (!hasGuide(current) || !lastWalk?.steps.length || (view.lookup && !current.fromSite)) return view.lookup;
  const target = current.target ?? current.continuation;
  const index = stepIndex(session.current, current);
  const part = lastWalk.steps[index];
  const step = part ? '第 ' + (index + 1) + ' 步 · ' + part.title :
    current.site.name + ' · 共 ' + lastWalk.steps.length + ' 步';
  const guide = {
    location: localSteps(current) ? location : {...location, page: target ? 'guide' : 'explore', ...target},
    view: {camera: waypoint.camera(), frequency: view.frequency, sharedStep: view.sharedStep, branch: view.branch},
  };
  return {depth: session.depth, name: current.item.name, step, guide};
}

function visit(location, view = {}, replace = false) {
  if (!session) return;
  clearTimeout(searchTimer);
  clearTimeout(scrollTimer);
  if (!view.lookup && session.current.view.lookup && (view.query || location.page === 'guide'))
    view = {...view, lookup: session.current.view.lookup};
  const retain = keepingGuide || (!!lastWalk && !session.current.view.lookup);
  if (!replace) saveReading();
  const entry = session[replace ? 'replace' : 'push'](location, view);
  return render(entry, retain);
}

// Keep a surface download alive when only the search text changes.
// 只改搜索词时，沿用正在下载的同一张底图。
function loadPlane(id) {
  if (loadingPlane?.id !== id) loadingPlane?.controller.abort();
  if (plane === id) return;
  if (loadingPlane?.id === id && !loadingPlane.controller.signal.aborted) return loadingPlane;
  const controller = new AbortController();
  loadingPlane = {id, controller, bytes: request('plane', id, controller.signal)};
  return loadingPlane;
}

async function setPlane(id) {
  const task = loadPlane(id);
  if (!task) return;
  if (task.ready) return task.ready;
  const [, width, height] = directory.assets[id];
  const {signal} = task.controller;
  task.ready = task.bytes.then(async bytes => {
    signal.throwIfAborted();
    if (!await map.setPlane({id, width, height, bytes, signal})) return;
    plane = id;
    $('layerSelect').value = id;
    for (const node of $('layers').children) node.setAttribute('aria-pressed', String(node.dataset.id === id));
  });
  try {
    await task.ready;
  } finally {
    if (loadingPlane === task) loadingPlane = null;
  }
}

function namedPickup(origin, itemId) {
  const itemName = itemId && progress.name(itemId);
  return origin?.site && itemName ? {...origin, itemName} : origin;
}

async function departurePoint({fromSite, fromItem, origin}) {
  if (!fromSite) return graceById.get(origin);
  const pickup = await session.load('departure/' + fromSite, signal => request('departure', fromSite, signal));
  return namedPickup(pickup, fromItem);
}

function showDeparture(start, camera) {
  const pins = gracePins();
  const local = start?.site && start.position.layer === plane;
  if (local) pins.push({id: start.id, label: start.name, point: start.position.point, kind: 'start'});
  map.setPins(pins);
  if (camera?.plane === plane) map.restore(camera);
  else if (local) map.fit([start.position.point], {maxZoom: 1.8, padding: 58});
}

async function explore(location, view, layer, task) {
  const start = await departurePoint(location);
  if (task !== revision) return;
  if (location.fromSite && !start) return visit(home, {}, true);
  if (start?.site && !view.camera) layer = start.position.layer;
  if (!keepingGuide) void setPlane(layer).then(() => {
    if (task !== revision) return;
    map.setLines([]);
    showDeparture(start, view.camera);
  }).catch(error => {
    if (task === revision && error.name !== 'AbortError') {
      toast('底图未能载入，可继续搜索。点选图层可重试。');
    }
  });
  if (!view.query) {
    ui.explore(page, directory.featured, start);
    resume(page, progress.lastTrip(), progress.name);
  } else {
    const results = await request('search', {text: view.query, offset: view.step ?? 0});
    if (task === revision) {
      const places = results.offset ? [] : findPlaces(view.query, worldState(location));
      ui.results(page, results, graces.hint, start, places);
    }
  }
}

function worldState(location) {
  return {crater: location.world === 'crater', ashen: progress.opened().includes('flag:13000800')};
}

function gracePins() {
  const {origin, destination, fromSite, itemId} = session.current.location;
  const end = fromSite ? itemId : destination;
  return directory.graces.filter(g => g.position?.layer === plane).map(g => ({
    id: g.id, kind: g.id === origin ? 'start' : g.id === end ? 'end' : 'grace',
    label: g.name, point: g.position.point, count: directory.counts[g.id] || 1,
  }));
}

function drawWalk(selection, walk, active, restore, view = session.current.view) {
  const {site, item} = selection;
  const approach = active == null && walk.overview;
  const origin = approach ? walk.plan.origin : walk.origin ?? selection.origin;
  const pins = [];
  if (site.position.layer === plane)
    pins.push({id: 'end', kind: 'end', label: item.name, point: site.position.point});
  if (origin.position?.layer === plane) {
    const local = walk.plan?.mode === 'local' && walk.plan.origin && walk.plan.origin.id !== origin.id;
    pins.push({id: origin.id, kind: local ? 'grace' : 'start',
      label: local ? '当地起点 · ' + origin.name : origin.itemName ?? origin.name, point: origin.position.point});
  }
  if (walk.markers) pins.push(...walk.markers.filter(m => m.layer === plane));
  walk.steps.forEach((s, i) => {
    if (!s.point || s.layer !== plane) return;
    const prior = walk.steps[i - 1];
    const landing = prior?.crossing && prior.routeId === s.routeId && s.part === prior.part + 1 && s.pointId === 0;
    if (s.recall) pins.push({id: 'recall:' + i, kind: 'landmark', label: s.recallLabel, point: s.recall});
    if (s.crossing || landing || (active != null && Math.abs(i - active) <= 1)) pins.push({id: 'step:' + i, kind: s.crossing || landing ? 'level' : 'landmark',
      label: (i + 1) + ' · ' + (s.label || s.title), point: s.point, stepNumber: i + 1});
  });
  if (approach) pins.push(...approach.pins.filter(pin => pin.layer === plane));
  map.setPins(pins);
  map.setRelief({world: session.current.location.world, grace: origin.id, ...routeRelief(walk, active, plane)});
  const here = walk.steps[active]?.layer === plane && walk.steps[active].point;
  map.highlight(here ? 'step:' + active : null);
  const {frequency} = view;
  const run = frequency && guidance(walk.steps, progress.value('journey', site.siteId), frequency);
  const tail = run || active != null ? guidedLines(walk, run, active) : walk.lines;
  const lines = (approach ? [...approach.lines, ...tail] : tail).filter(line => line.layer === plane);
  map.setLines(lines);
  if (restore) return;
  if (here) {
    const next = walk.steps[active + 1];
    const range = next?.layer === plane && next.point ? [here, next.point] : [here];
    map.fit(range, {padding: 68, maxZoom: 12});
  } else if (pins.length || lines.length) map.fit([...pins.map(p => p.point), ...lines.flatMap(line => line.points)], {padding: 58, maxZoom: 4});
}

function showGuide(section) {
  if (current.state === 'march') return ui.march(page, current, lastWalk, section, step, session.current.view.arrival);
  ui.guide(page, current, lastWalk, section, progress, session.current.view, step);
  if (lastWalk.overview && section == null) overviewReady(lastWalk.overview);
}

function step(index) {
  if (!lastWalk || !current) return;
  if (index != null && !lastWalk.steps[index]) return;
  waypoint.clear();
  const {location, view} = session.current;
  if (localSteps(current)) session.remember({sharedStep: index, panel: 'reading'});
  else session.replace({...location, ...current.target, section: index},
    {panel: 'reading', frequency: view.frequency, folded: view.folded, replanned: view.replanned, lookup: view.lookup, arrival: view.arrival});
  const layer = lastWalk.steps[index]?.layer ?? current.site.position.layer;
  if (layer !== plane) return render(session.current);
  sheet.layout('reading');
  showGuide(index);
  drawWalk(current, lastWalk, index);
  page.scrollTop = 0;
  page.focus({preventScroll: true});
}

function showLocations(view) {
  ui.locations(page, current, {view, progress, keepGuide: keepingGuide, remember: session.remember,
    material: id => session.load('material/' + id, signal => request('material', id, signal))});
  if (keepingGuide) return;
  const pins = current.choices.filter(c => c.site.position.layer === plane).map(({site}) => ({
    id: 'site:' + site.siteId, point: site.position.point, label: site.name, kind: 'item',
  }));
  const start = current.departure;
  if (start?.position.layer === plane)
    pins.push({id: start.id, label: start.name, point: start.position.point, kind: 'start'});
  map.setPins(pins);
  if (view.previewId) map.highlight('site:' + view.previewId);
}

function preview(id) {
  const choice = current?.choices?.find(c => c.site.siteId === id);
  if (!choice) return;
  const entry = session.remember({previewId: id, scrollTop: 0, camera: undefined, panel: 'reading'});
  return render(entry);
}

function drawCandidates(key, keepCamera = false) {
  const match = nearby.rows.find(entry => next.keyOf(entry) === key);
  next.suggestions(page, current, session.current.view.fromGrace, nearby, key);
  if (match) return next.plot(map, match, plane, keepCamera);
  const block = nearby.obstruction;
  if (key === 'detour' && block?.detour && block.layer === plane) return next.plotDetour(map, nearby, keepCamera);
  map.setLines([]);
  const pins = nearby.rows.filter(entry => entry.site.position.layer === plane).map(entry => ({
    id: 'next:' + next.keyOf(entry), label: entry.name + ' · ' + entry.place, kind: 'item', point: entry.site.position.point,
  }));
  if (block?.point && block.layer === plane) {
    pins.unshift({id: 'obstruction', label: block.label, kind: 'danger', point: block.point, primary: true});
    if (block.detour) pins.unshift({id: 'detour', label: '绕行入口', kind: 'fork', point: block.detour.entrance, primary: true});
  }
  map.setPins(pins);
  if (pins.length && !keepCamera) map.fit(pins.map(p => p.point), {maxZoom: 4});
}

function selectDetour(expanded) {
  if (!nearby?.obstruction?.detour) return;
  const previewId = expanded ? 'detour' : undefined;
  session.remember({previewId, camera: undefined});
  drawCandidates(previewId);
  page.querySelector('[data-action="detour"]')?.focus();
}

function junction(key) {
  if (!nearby?.rows.some(entry => next.keyOf(entry) === key)) return;
  session.remember({previewId: key, camera: undefined});
  drawCandidates(key);
  announce();
  page.querySelector('[aria-current="true"]')?.scrollIntoView({block: 'center'});
}

async function findConnections(task, cursor) {
  const {location, view} = session.current;
  const joining = location.page === 'chain';
  const fromGrace = joining ? !!location.origin : !!view.fromGrace;
  if (!joining && !cursor) next.suggestions(page, current, fromGrace);
  const data = {siteId: location.via ?? location.siteId, fromGrace, world: location.world,
    origin: joining ? location.origin : undefined, only: joining ? current.target : undefined,
    todo: progress.marked('todo'), claims: [...progress.marked('claim'), ...progress.usedPlaces()],
    mechanisms: progress.opened(), cursor, budget: cursor ? 32 : 10};
  const prior = progress.store.state.view.revision;
  const result = await session.load('connections/' + task, signal => request('connections', data, signal));
  if (task !== revision) return;
  if (prior !== progress.store.state.view.revision) return render(session.current);
  if (!joining) {
    nearby = result;
    drawCandidates(view.previewId, !!view.camera);
    return;
  }
  continuation = result.rows[0];
  if (!continuation) {
    page.replaceChildren(...ui.title(current.item.name, '接续路线',
      result.problem ? '读取中断，请重试。' : '当前站位没有可核实的接续路线。'),
      ui.actions(ui.button('原处重试', 'retry'), ui.button('从赐福出发', 'local-guide'), ui.button('返回', 'back')));
    return;
  }
  next.follow(page, current, continuation, fromGrace, progress);
  next.plot(map, continuation, plane, !!view.camera);
}

// Reopen only the retained spans in this trip. A landmark has no separate grace route.
// 逐步引导直接使用本次行程保留的路段。地标没有独立的赐福路线。
function branchDetail(detail, branch) {
  if (!branch || detail?.state !== 'guided') return detail;
  const points = detail.waypoints;
  const index = points.findIndex(p => p.branch && p.id === branch);
  if (index < 0) return detail;
  const origin = points[index], legs = origin.preview;
  const finish = points[index + 1], tail = finish.id === detail.destination;
  const meters = Math.round(legs.reduce((n, {part}) => n + part.trace.guide.length, 0));
  const trip = {origin: detail.origin, item: detail.item, site: detail.site, fromSite: detail.fromSite};
  return {state: 'march', branch: trip, fromSite: detail.fromSite, origin, legs, meters,
    item: tail ? detail.item : finish, site: tail ? detail.site : finish,
    continuation: tail ? detail.continuation : undefined, requirement: tail ? detail.requirement : undefined};
}

async function readEntry({location, view}, task) {
  const {siteId, sourceId, claimId} = location;
  const itemId = location.itemId ?? location.destination;
  const ref = {itemId, siteId, sourceId, claimId, form: location.form, offset: view.step ?? 0};
  const selection = {origin: location.origin ?? null, fromSite: location.fromSite, fromItem: location.fromItem,
    revision: progress.store.state.view.revision,
    lit: progress.marked('grace'), opened: progress.opened(), available: travelAvailable, world: location.world,
    unclaimed: view.unclaimed, guided: view.guided, origins: view.origins};
  const lookup = JSON.stringify([ref, selection.origin, selection.fromSite, selection.fromItem, selection.revision, selection.opened, view.unclaimed, view.guided,
    view.origins, travelAvailable, location.world]);
  const detail = location.page === 'shared'
    ? await session.load('shared/' + task, signal => request('shared', {text: location.share,
      selection, opened: progress.opened()}, signal))
    : location.page === 'march'
    ? await session.load('march/' + JSON.stringify([location, selection.revision, selection.opened]), signal => request('march', {...location, opened: selection.opened}, signal))
    : itemId && await session.load('item/' + lookup, signal => request('detail', {...ref,
      selection: {...selection, used: progress.usedPlaces(), claims: view.unclaimed ? progress.marked('claim') : []}}, signal));
  if (location.fromItem && detail?.fromSite)
    return {selection, detail: branchDetail({...detail, origin: namedPickup(detail.origin, detail.origin.itemId)}, view.branch)};
  return {selection, detail: branchDetail(detail, view.branch)};
}

async function gracePart(edge) {
  return {
    origin: graceById.get(edge.from), arrival: graceById.get(edge.to), section: {kind: 'walk'},
    trace: await session.load('route/' + edge.id, signal => request('link', edge, signal)),
  };
}

async function gracePath(legs, detail) {
  const parts = await Promise.all(legs.map(edge => edge.part ?? gracePart(edge)));
  const walk = pathView({parts}, detail);
  if (detail.fromSite) walk.origin = detail.origin;
  return walk;
}

// Reuse the segment reader and calibrated projection, even if only part of the trip has geometry.
// 混合行程与单段导航共用同一个读取器和投影。某段载入失败时，保留其他路段。
function readTrail(origin, trail, reverse = false) {
  const key = ['trail', origin, trail.routeId, trail.part, trail.point, trail.anchor, reverse].join('/');
  return session.load(key, signal => request('trail', {origin, trail, reverse}, signal));
}

async function readOverview(access, detail, pickup) {
  const points = pickup ? pickupPoints(access, pickup) : access.waypoints ?? [];
  const edges = points.length ? points.flatMap(point => point.preview ?? []) : access.legs ?? access.preview ?? [];
  const heights = points.length || detail.state === 'grace' ? map.graceHeights().catch(() => undefined) : null;
  const loaded = new Map();
  const trails = [];
  function include(origin, trail, reverse) {
    trails.push(readTrail(origin, trail, reverse).then(trace => loaded.set(trail, trace)));
  }
  for (const [index, point] of points.entries()) {
    const {before, after} = point.trails ?? {};
    if (before) include(point.id, before, false);
    if (after) include(points[index + 1].id, after, true);
  }
  const [results] = await Promise.all([Promise.allSettled(edges.map(edge => edge.part ?? gracePart(edge))), Promise.allSettled(trails)]);
  const overlay = itineraryOverlay(points, loaded);
  overlay.incomplete = loaded.size !== trails.length || results.some(r => r.status === 'rejected') ||
    points.some(p => p.walk && !p.preview?.length);
  if (points.length) {
    for (const [i, result] of results.entries()) {
      if (result.status !== 'fulfilled') continue;
      const part = result.value;
      const walk = pathView({parts: [part]}, detail);
      loaded.set(edges[i], {steps: walk.steps, lines: walk.lines, elevation: walk.elevation,
        origin: part.origin, arrival: part.arrival});
      overlay.lines.push(...walk.lines);
    }
    overlay.profiles = async () => itineraryProfiles(points, loaded, await heights, overlay.passages, pickup);
  } else {
    const parts = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    const walk = pathView({parts}, detail);
    overlay.lines.push(...walk.lines);
    if (detail.state === 'grace' && !overlay.incomplete && walk.elevation) {
      overlay.profiles = async () => {
        const refs = await heights;
        const steps = parts.flatMap((part, i) => walkingSteps(pathView({parts: [part]}, detail),
          part.origin, part.arrival, refs, i));
        return [{first: parts[0].origin.name, last: parts.at(-1).arrival.name,
          steps, elevation: {...walk.elevation, gaps: []}}];
      };
    }
  }
  if (detail.fromSite) {
    overlay.pins.push({id: detail.origin.id, kind: 'start', label: detail.origin.name, ...detail.origin.position});
    if (detail.continuation)
      overlay.pins.push({id: 'end', kind: 'end', label: detail.item.name, ...detail.site.position});
  }
  return overlay;
}

// The index can arrive after the player changes trips. Only update the original panel.
// 高度索引返回时玩家可能已改选行程，只更新当初发起请求的面板。
async function showProfiles(slot, profiles) {
  const charts = await profiles();
  if (!slot.isConnected) return;
  if (!charts.length) slot.textContent = '当前路段缺少可绘制的高程记录。';
  for (const chart of charts) {
    slot.append(profileGuide(chart, {
      map, waypoint, world: () => session.current.location.world,
      open(group) {
        if ($('panel').dataset.state !== 'reading') sheet.change('reading');
        const top = group.getBoundingClientRect().top - page.getBoundingClientRect().top;
        if (top < 0 || top + Math.min(group.offsetHeight, page.clientHeight) > page.clientHeight)
          page.scrollTop += top - 6;
      },
      report(error) {
        console.error(error);
        toast('未能定位这一步，请重试。');
      },
    }));
  }
}

function overviewReady(data) {
  const status = data.incomplete ? 'partial' : 'ready';
  $('map').dataset.overview = status;
  const list = page.querySelector('.waypoints');
  const slot = page.querySelector('.profile-slot');
  if (slot && data.profiles && !slot.dataset.bound) {
    slot.dataset.bound = 'true';
    void showProfiles(slot, data.profiles).catch(() => {
      if (slot.isConnected) slot.textContent = '沿途高差暂时无法显示';
    });
  }
  if (list) {
    list.dataset.overview = status;
    waypoint.showGaps(list, data);
  }
  if (data.incomplete) toast('部分轨迹未能载入，可单独打开路段重试。');
}

function drawOverview(restore) {
  const lines = overview.lines.filter(line => line.layer === plane);
  const pins = [...overview.pins.filter(pin => pin.layer === plane), ...gracePins()];
  map.setPins(pins);
  map.setLines(lines);
  const points = pins.filter(pin => pin.kind !== 'grace').map(pin => pin.point);
  points.push(...lines.flatMap(line => line.points));
  if (!restore && points.length) map.fit(points, {padding: 58, maxZoom: 4});
  overviewReady(overview);
}

function showEndpoints({origin, destination, site, item}, restore) {
  const stops = origin.id === destination ? [origin] : [origin, site ?? item];
  const pins = stops.filter(p => p.position?.layer === plane).map(point => ({
    id: point.id ?? point.siteId, label: point.name, point: point.position.point,
    kind: point === origin ? 'start' : 'end',
  }));
  map.setPins(pins);
  if (!restore && pins.length) map.fit(pins.map(pin => pin.point), {maxZoom: 3, padding: 58});
}

function switchAt(flag) {
  if (current?.switch?.flag === flag) return current.switch;
  const access = current?.blockedBy ? current : tripAccess(current) ?? lastWalk?.plan?.access;
  return access?.blockedBy?.flag === flag ? access.blockedBy :
    access?.waypoints?.find(point => point.switch?.flag === flag)?.switch;
}

function tripAccess(detail) {
  return detail?.waypoints ? detail : detail?.approach;
}

// The reader stays interactive while the map downloads the trip. A new selection owns its own view.
// 下载轨迹时手册可以继续翻阅。玩家改选行程后，旧请求不能重画地图。
async function previewTrip(detail, restore) {
  const before = map.camera();
  try {
    const data = await readOverview(tripAccess(detail), detail);
    if (detail !== current) return;
    overview = data;
    if (!waypoint.locating()) drawOverview(plane !== before.plane || keepView(before, restore));
  } catch (error) {
    if (detail === current && error.name !== 'AbortError') toast('路线预览未能载入，请重新打开行程。');
  }
}

function keepView(before, restore) {
  const after = map.camera();
  const moved = after.manual && (after.zoom !== before.zoom ||
    after.center.some((x, i) => x !== before.center[i]));
  return before.plane === plane && (moved || restore);
}

async function readWalk(detail, location, selection, task) {
  if (detail.shared) return pathView(detail.shared, detail);
  if (detail.legs) return gracePath(detail.legs, detail);
  const params = {...selection, mode: location.mode, target: detail.target, sequence: task};
  const plan = await session.load('plan/' + task, signal => request('plan', params, signal));
  const walk = pathView({...plan, publicUrl: directory.publicUrl}, detail);
  // The preview shares the route geometry, never the verified path or its saved local step indices.
  // 全程预览复用轨迹，保留原有的通行判定和当地攻略的存档步号。
  const {access, origin} = plan;
  if (plan.mode === 'local' && location.mode !== 'local' && origin && origin.id !== walk.origin?.id &&
      (access?.waypoints?.length || access?.preview?.length || access?.legs?.length)) {
    walk.overview = await readOverview(access, detail, {...walk, arrival: detail.item});
  }
  return walk;
}

// A reload has no map to retain. Resolve the original guide through the same catalog and planner.
// 刷新后画面已清空，原行程仍由同一个目录和规划器读取。
async function restoreGuide(guide, task) {
  const {location, view} = guide;
  const {detail, selection} = await readEntry(guide, task);
  if (task !== revision || !hasGuide(detail)) return false;
  const walk = await readWalk(detail, location, selection, task);
  if (task !== revision || selection.revision !== progress.store.state.view.revision) return false;
  await setPlane(view.camera.plane);
  if (task !== revision) return false;
  map.restore(view.camera);
  drawWalk(detail, walk, stepIndex(guide, detail), true, view);
  return true;
}

async function showEntry(entry, task, retain) {
  const {location, view} = entry;
  const itemId = location.itemId ?? location.destination;
  const {detail, selection} = await readEntry(entry, task);
  if (task !== revision) return;
  current = detail;
  if (detail?.mismatch && location.page !== 'graces') {
    session.replace({page: 'guide', itemId, form: detail.form, ...departure(location)}, view);
  }
  const preview = detail?.choices?.find(c => c.site.siteId === view.previewId);
  const guide = view.lookup?.guide;
  let keep = false;
  const picking = location.page === 'graces';
  if (!picking && guide && !preview && (view.query || detail?.choices))
    keep = retain || await restoreGuide(guide, task);
  if (task !== revision) return;
  keepingGuide = keep;
  if (keepingGuide && detail?.choices) return showLocations(view);
  const position = preview?.site.position ?? detail?.site?.position ?? detail?.item?.position;
  const region = picking && graces.regionFor(entry, detail);
  const pickerLayer = picking ? view.camera?.plane ?? (region === 'all' ? plane : region) : undefined;
  const trip = tripAccess(detail)?.waypoints;
  const focus = trip ? view.camera?.plane ?? itineraryLayer(trip, position?.layer) : position?.layer;
  const layer = pickerLayer ?? focus ?? view.camera?.plane ??
    detail?.choices?.[0]?.site.position.layer ?? graceById.get(location.origin)?.position?.layer ?? plane ?? 'M00';
  if (!itemId && location.page === 'explore') return explore(location, view, layer, task);
  await setPlane(layer);
  if (task !== revision) return;
  map.setLines([]);
  map.setPins([]);
  const restore = view.camera?.plane === plane;
  if (restore) map.restore(view.camera);
  if (location.page === 'graces') {
    $('caption').textContent = graces.selection() === 'origin' ? '选择起点' : '选择终点';
    await graces.show(entry, detail, region);
  } else if (location.page === 'classes') {
    const kit = await session.load('classes', signal => request('classes', null, signal));
    if (task === revision) classes(page, kit, location);
  } else if (location.page === 'cycle') {
    await cycles.show();
  } else if (location.page === 'shared' && !detail.shared) {
    unavailable(page, detail);
  } else if (['interrupted', 'terrain', 'locked', 'guided'].includes(detail?.state)) {
    if (detail.state === 'interrupted') ui.interrupted(page, detail, progress, view.arrival);
    else ui.terrain(page, detail, progress, view.arrival);
    if (trip) void previewTrip(detail, restore);
    else showEndpoints(detail, restore);
  } else if (detail?.state === 'other-capital') {
    page.replaceChildren(...ui.title(detail.item.name, detail.site.name,
      '这条取物路线经过另一阶段的王城。请核对本周目的王城化灰进度。'),
      ui.actions(ui.button('本周目', 'cycle'), ui.button('返回', 'back')));
  } else if (detail?.state === 'unknown-form') {
    page.replaceChildren(ui.node('p', '找不到链接指定的物品款式。'),
      ui.button('重新选择款式', 'item', detail.alternative));
  } else if (!detail?.item) {
    page.replaceChildren(ui.node('p', '此目标已撤回，请重新搜索。'), ui.button('回到地图', 'home'));
  } else if (detail.state === 'grace') {
    const g = detail.item;
    map.setRelief({world: location.world, grace: g.id});
    map.setPins(gracePins());
    if (position && !restore) {
      const start = graceById.get(location.origin)?.position;
      const points = [start, position].filter(p => p?.layer === plane).map(p => p.point);
      if (points.length) map.fit(points, {maxZoom: 1.8, padding: 58});
    }
    map.highlight(g.id);
    ui.grace(page, detail, graceById.get(location.origin), graces.hint, progress, graceById, view.arrival);
    $('caption').textContent = location.origin ? '本次行程' : '地区赐福';
    aroundGrace(page, detail.groups, progress, session);
    if (detail.approach?.legs?.length || detail.approach?.preview?.length || detail.approach?.waypoints?.length)
      void previewTrip(detail, restore);
  } else if (detail.state === 'resolved' && ['nearby', 'chain'].includes(location.page)) {
    await findConnections(task);
  } else if (detail.state !== 'resolved' && detail.state !== 'march') {
    showLocations(view);
    if (preview && !restore) map.focus(position.point, 2);
    else if (!restore && detail.choices.length) {
      const points = detail.choices.filter(c => c.site.position.layer === plane).map(c => c.site.position.point);
      if (points.length) map.fit(points, {maxZoom: 1.6});
    }
  } else {
    $('caption').textContent = detail.item.name;
    page.replaceChildren(...ui.title(detail.item.name, detail.site.area ?? detail.item.area, '正在读取当地路线…'));
    const before = map.camera();
    const walk = await readWalk(detail, location, selection, task);
    if (task !== revision) return;
    if (selection.revision !== progress.store.state.view.revision) return render(session.current);
    lastWalk = walk;
    if (location.mode && !detail.legs && lastWalk.plan && location.mode !== lastWalk.plan.mode) {
      session.replace({...location, mode: walk.overview ? undefined : lastWalk.plan.mode, section: undefined}, {panel: 'reading'});
      toast(walk.overview ? '原走法当前不可用，已打开分段指引。' : '原走法当前不可用，已打开同一地点的当地攻略。');
    }
    let reading = stepIndex(session.current, detail);
    if (view.resume && !detail.shared && !detail.legs) {
      const run = guidance(lastWalk.steps, progress.value('journey', detail.site.siteId), view.frequency);
      reading = run.last >= 0 ? run.last : run.next;
      session.replace({...session.current.location, section: reading}, {frequency: view.frequency, panel: 'reading', lookup: view.lookup});
    }
    const stepLayer = lastWalk.steps[reading]?.layer;
    if (stepLayer && stepLayer !== plane) {
      await setPlane(stepLayer);
      if (task !== revision) return;
    }

    showGuide(reading);
    drawWalk(detail, lastWalk, reading, keepView(before, restore));
  }
}

function recovery(error, opening = false) {
  switch (error.code) {
    case 'incompatible': return '网页和地图版本不匹配，请重新打开配套的版本。';
    case 'damaged': return opening ? '地图文件与版本清单不符，请重新打开配套的版本。' :
      '文件校验失败，请重新下载这段路线。';
    case 'restricted': return '地图的使用范围与当前版本不符，请打开配套的版本。';
    case 'configuration': return '查路次数设置无效，请检查启动配置。';
    case 'budget': return '本次查路达到计算上限。取消起点后可以先看当地路线。';
    default: return opening ? '请检查地图资源和浏览器存储是否可用。' : '无法打开资料，请检查连接后重试。';
  }
}

async function render(entry, retain = false) {
  waypoint.clear();
  clearTimeout(searchTimer);
  graces.invalidate();
  const task = ++revision;
  const {location, view} = entry;
  progress.selectTrip(location);
  map.setWorld(worldState(location));
  if (!retain) map.setRelief({world: location.world, grace: location.destination ?? location.origin});
  $('swap').hidden = true;
  $('clearTrip').hidden = !['explore', 'graces', 'guide', 'march'].includes(location.page) ||
    !(location.origin || location.fromSite || location.destination || location.siteId || location.routeId || view.arrival ||
      (location.page === 'graces' && location.itemId));
  current = lastWalk = nearby = continuation = overview = null;
  delete $('map').dataset.overview;
  clearTimeout(scrollTimer);
  const picking = location.page === 'graces';
  input.value = (picking ? view.term : view.query) ?? '';
  input.placeholder = picking ? location.depart ? '按名称查找赐福' : '搜索物品或赐福' : '搜索物品、赐福或地标';
  input.setAttribute('aria-label', picking ? input.placeholder : '搜索物品、装备或赐福');
  const labels = {nearby: '接着找', chain: '接续路线', shared: '原路线', classes: '开局装备', cycle: '本周目', march: '赐福间步行', graces: '地区赐福'};
  $('caption').textContent = labels[location.page] ?? (location.itemId && location.fromSite ? '本次行程' : location.itemId ? '领取地点' : view.query ? '查询' : '探索');
  $('back').disabled = !location.itemId && !location.destination && !location.origin && !location.fromSite && !view.query && location.page === 'explore';
  $('resume').textContent = location.itemId ? '回到攻略' : '打开手册';
  const place = $('readingPlace');
  const lookup = view.lookup;
  place.hidden = !(lookup && lookup.depth < session.depth);
  if (!place.hidden) {
    place.setAttribute('aria-label', '回到' + lookup.name);
    place.replaceChildren(ui.node('strong', '‹ 回到' + lookup.name), ui.node('span', lookup.step));
  }
  sheet.layout(view.panel ?? 'reading');
  try {
    await showEntry(entry, task, retain === true);
    if (task !== revision) return;
    $('swap').hidden = !reverseTrip(location, current);
    if (current?.target && !current.shared) $('clearTrip').hidden = false;
    if (lookup && location.itemId === 'item_stonesword_key')
      $('caption').textContent = '为' + lookup.name + '找钥匙';
    announce();
    page.scrollTop = view.scrollTop ?? 0;
    if (view.previewId && !view.scrollTop)
      page.querySelector('[aria-current="true"]')?.scrollIntoView({block: 'center'});
  } catch (error) {
    if (error.name === 'AbortError' || task !== revision) return;
    console.error(error);
    sheet.layout('reading');
    page.replaceChildren(...ui.title(current?.item?.name || '地图', '读取中断', '已保留当前位置。'),
      ui.node('p', recovery(error)),
      ui.actions(error.code === 'budget' ? ui.button('取消起点', 'drop-origin', null, 'primary') :
        ui.button('原地重试', 'retry', null, 'primary'), ui.button('导出诊断记录', 'diagnostics')));
    announce();
  }
}

function search(text, offset = 0, replace = false) {
  if (session.current.location.page === 'graces') {
    if ($('panel').hidden || session.current.view.panel === 'summary') sheet.change('reading');
    return graces.searchTerm();
  }
  const view = {query: text.trim(), step: offset, panel: 'reading', camera: map.camera(),
    arrival: text.trim() ? arrival() : undefined, lookup: text.trim() ? readingPlace() : undefined};
  return visit({...home, ...departure(session.current.location)}, view, replace);
}

function reportSave(status) {
  if (current?.switch && current.switch.active !== progress.opened().includes(current.switch.flag)) {
    saveReading();
    void render(session.current);
  } else if (current?.target && lastWalk) {
    const y = page.scrollTop;
    showGuide(stepIndex(session.current, current));
    page.scrollTop = y;
  }
  else if ((current?.choices && session.current.location.page !== 'graces') || continuation) {
    saveReading();
    void render(session.current);
  }
  saveNotice(status);
}

function saveNotice(status) {
  if (status === 'temporary') {
    clearTimeout(noticeTimer);
    $('notice').hidden = true;
    $('announcement').textContent = '通行状态已更新，仅本次行程有效。';
    return;
  }
  $('pending').hidden = !progress.store.state.pending;
  if (status === 'saved' || status === 'duplicate') toast('本周目已保存');
  else if (status === 'stale') toast('其他页面已修改进度，请核对后重试。');
  else if (status !== 'unsaved') toast('进度暂时无法写入。');
}

async function retrySave() {
  const {store} = progress;
  if (!store.state.pending || store.state.busy) return;
  let result = await store.retry();
  if (store.state.pending && ['stale', 'occupied'].includes(result.status)) {
    result = await store.reconcile();
    let changed = false;
    while (result.status === 'choice') {
      const choice = await resolveDraft(result.summary, progress, request, changed);
      if (!choice) return;
      result = await store.reconcile(result.summary, choice);
      changed = true;
    }
  }
  reportSave(result.status);
  if (store.state.pending) return;
  if (session.current.location.page === 'cycle') await cycles.show();
  else if (session.current.location.page === 'graces') await graces.updateMarks();
}

async function act(action, id, element) {
  if (action === 'diagnostics') return downloadFile(report(), '交界地行路图-诊断记录.json');
  if (action === 'restart') return location.reload();
  if (!session) return;
  const {location: target, view} = session.current;
  const section = stepIndex(session.current, current);
  switch (action) {
    case 'swap': {
      const trip = reverseTrip(target, current);
      if (trip) return visit(trip, {panel: 'reading'});
      return;
    }
    case 'set-end': {
      const point = endpoint(id);
      if (!point) return;
      const world = point.world ?? target.world;
      const start = originEndpoint(target);
      if (start) return visit(tripLocation(start, point.target, world), {panel: 'reading'});
      return visit({page: 'graces', ...point.target, world}, {}, target.page === 'graces');
    }
    case 'from-site':
      if (target.fromSite === id && (id === current?.origin?.id || !view.arrival)) return visit({...home, ...departure(target)});
      return changeOrigin(id);
    case 'source':
      return visit({page: 'guide', itemId: element.dataset.item, siteId: id, ...departure(target)});
    case 'resume-trip': {
      const trip = progress.lastTrip();
      if (!trip) return render(session.current);
      const {frequency, ...goal} = trip;
      return visit({page: 'guide', ...goal}, {resume: true, frequency});
    }
    case 'todo': {
      if ((current?.item?.todoId ?? current?.item?.id) !== id && !(target.page === 'cycle' && progress.value('todo', id))) return;
      reportSave((await progress.change('todo', id)).status);
      if (target.page === 'cycle') await cycles.show();
      return;
    }
    case 'nearby':
      if (current?.target && current.site.siteId === id)
        return visit({page: 'nearby', ...current.target, world: target.world}, {fromGrace: false});
      return;
    case 'standing': return visit(target, {fromGrace: id === 'grace'}, true);
    case 'more': {
      if (!nearby?.cursor || element.disabled) return;
      element.disabled = true;
      const y = page.scrollTop;
      const task = ++revision;
      try {
        await findConnections(task, nearby.cursor);
        if (task === revision) page.scrollTop = y;
      } finally { element.disabled = false; }
      return;
    }
    case 'detour': return selectDetour(view.previewId !== 'detour');
    case 'junction': return junction(id);
    case 'follow': {
      const entry = nearby?.rows.find(e => next.keyOf(e) === id);
      if (entry && view.previewId === id) return visit({page: 'chain', ...entry.target,
        via: current.site.siteId, world: target.world, origin: view.fromGrace ? entry.origin.id : undefined});
      return;
    }
    case 'fallback': {
      const option = nearby?.fallback.find(row => next.keyOf(row) === id);
      if (option) return visit({page: 'guide', ...option.target, origin: option.origin.id});
      return;
    }
    case 'local-guide': return visit({page: 'guide', ...current.target});
    case 'guide': {
      const run = guidance(lastWalk.steps, progress.value('journey', current.site.siteId), id);
      session.remember({frequency: id});
      return step(run.next);
    }
    case 'stop-guide':
      session.remember({frequency: undefined});
      return step(section);
    case 'arrive': {
      const active = lastWalk?.steps[section];
      if (!view.frequency || !active?.anchor || active.anchor !== id) return;
      const task = revision;
      const selected = current;
      const {status} = await progress.change('journey', selected.site.siteId, id);
      if (status === 'saved') progress.rememberTrip(selected, target, view.frequency);
      reportSave(status);
      const here = stepIndex(session.current, current);
      if (task === revision && section === here && status === 'saved')
        step(guidance(lastWalk.steps, id, view.frequency).next);
      return;
    }
    case 'alternatives':
      // Keep the old reference so even a single remaining location requires an explicit choice.
      // 保留撤回的地点编号，即使只剩一处候选也要由玩家选定。
      if (target.page === 'shared' && current?.requested)
        return visit({page: 'guide', ...current.requested, origin: current.origin});
      return;
    case 'replan': {
      if (target.page !== 'shared' || !current?.target) return;
      const origin = current.shared?.origin.id ?? current.origin;
      return visit({page: 'guide', ...current.target, origin, mode: origin ? 'walk' : 'local'}, {replanned: true});
    }
    case 'route-overview': return visit({...target, ...current.target, mode: undefined, section: undefined}, {}, true);
    case 'mode': return visit({...target, ...current.target, mode: id, section: undefined}, {replanned: view.replanned}, true);
    case 'waypoint': {
      await waypoint.toggle(element);
      if (overview && !waypoint.locating()) drawOverview(true);
      return;
    }
    case 'passage-leg': {
      const leg = current?.approach?.passage?.[id];
      if (leg && leg.from !== leg.to)
        return visit({...home, origin: leg.from, destination: leg.to, world: target.world});
      return;
    }
    case 'travel-walk': {
      const {from, to} = element.dataset;
      const guide = tripAccess(current)?.waypoints ?? lastWalk?.plan?.access?.waypoints;
      const leg = guide?.some(point => point.id === from && point.walk === to)
        || current?.travel?.steps?.some(step => step.kind === 'walk' && step.from.id === from && step.to.id === to);
      if (leg && current?.fromSite) {
        if (guide?.some(p => p.branch && p.id === from && p.walk === to))
          return visit(target, {branch: from, panel: 'reading'});
        if (from === current.fromSite) return selectGrace(to);
        if (to === current.destination && current.continuation)
          return visit({page: 'guide', ...current.continuation, world: target.world});
      }
      if (leg) return visit({page: 'march', origin: from, destination: to, world: target.world});
      return;
    }
    case 'confirm-travel': {
      const prompt = current?.travel?.confirm ?? lastWalk?.plan?.confirm;
      if (!prompt || prompt.origin !== target.origin) return;
      const task = revision;
      if (prompt.missing.length) {
        const {status} = await progress.markGraces(prompt.missing, 'select');
        if (task !== revision) return;
        if (status !== 'saved') return reportSave(status);
      }
      travelAvailable = true;
      if (current?.target)
        return visit({...target, ...current.target, mode: 'travel', section: undefined}, {replanned: view.replanned}, true);
      return render(session.current);
    }
    case 'availability':
      travelAvailable = !travelAvailable;
      if (current?.target && (target.mode === 'travel' || lastWalk?.plan?.confirm?.missing.length === 0))
        return visit({...target, ...current.target, mode: travelAvailable ? 'travel' : 'local',
          section: undefined}, {replanned: view.replanned}, true);
      return render(session.current);
    case 'mechanism':
    case 'seal':
    case 'gate': {
      const gates = current?.gates ?? current?.approach?.gates ?? lastWalk?.plan.access?.gates ?? lastWalk?.plan.access?.local?.gates;
      const rule = action === 'mechanism' && switchAt(id);
      const allowed = action === 'mechanism' ? rule && !progress.value('claim', rule.claim) :
        action === 'seal' ? gates?.some(g => g.id === id) : lastWalk?.steps.some(s => s.gate?.id === id);
      if (allowed) {
        const task = revision;
        const {status} = await progress.change('mechanism', id);
        if (task !== revision) return;
        // Fit the unlocked walk without overwriting the previous trip’s view.
        // 解锁后按本段轨迹缩放，返回时保留原行程的视野。
        if (rule || (action === 'seal' && current.state === 'locked')) {
          clearTimeout(scrollTimer);
          session.remember({camera: undefined, scrollTop: page.scrollTop});
        } else saveReading();
        await render(session.current);
        saveNotice(status);
      }
      return;
    }
    case 'reachable': return visit({page: 'graces', origin: target.origin, world: target.world}, {walkable: true});
    case 'choose-end': return visit({page: 'graces', origin: target.origin, world: target.world});
    case 'walking-origins':
    case 'graces': {
      if (current?.shared || !current?.item) return visit({page: 'graces'});
      const goal = graceById.has(current.item.id) ? {destination: current.item.id} :
        {itemId: current.item.id, form: target.form, sourceId: target.sourceId, ...current.target, ...current.continuation};
      return visit({page: 'graces', ...goal, world: target.world, origin: target.origin},
        {walkable: action === 'walking-origins', unclaimed: view.unclaimed, guided: view.guided,
          origins: view.origins, lookup: view.lookup});
    }
    case 'filter': {
      const flags = id === 'all' ? {unclaimed: false, guided: false, origins: false} : {[id]: !view[id]};
      return render(session.remember({...flags, step: 0, previewId: undefined, scrollTop: 0}));
    }
    case 'classes': return visit({page: 'classes', origin: target.origin, start: element.dataset.start,
      gift: element.dataset.gift});
    case 'ingredient':
      return visit({page: 'guide', itemId: element.dataset.ingredient, siteId: id, ...departure(target)}, {lookup: readingPlace()});
    case 'member': {
      const member = current?.set?.members.find(m => m.id === id);
      if (!member || id === current.item.id) return;
      if (!member.target) return visit({page: 'guide', itemId: id, ...departure(target)});
      return visit({...target, ...member.target}, view, true);
    }
    case 'featured': {
      const {itemId, siteId, sourceId} = directory.entries[id];
      return visit({page: 'guide', itemId, siteId, sourceId, ...departure(target)});
    }
    case 'walks': return visit({page: 'graces'}, {walkable: true});
    case 'origin': return changeOrigin(id);
    case 'end': return selectGrace(id);
    case 'drop-origin': return visit({...target, origin: undefined, fromSite: undefined, fromItem: undefined}, {...view, guided: false, origins: false}, true);
    case 'reset-origin':
      map.highlight(null);
      return visit({...home, world: target.world}, {camera: map.camera(), panel: 'reading'}, true);
    case 'toggle-grace':
      reportSave((await progress.change('grace', id)).status);
      return render(session.current);
    case 'depart': return visit({page: 'graces', depart: id});
    case 'continue-item': return visit({page: 'guide', ...current.continuation, world: target.world});
    case 'world': return visit({...target, world: id, mode: undefined, section: undefined}, {}, true);
    case 'destination': return visit({page: 'march', depart: target.depart, origin: target.origin, world: target.depart ? undefined : target.world, destination: id});
    case 'select': case 'clear': case 'invert': case 'undo-graces': case 'manage-graces': case 'served': case 'overland': case 'reset-area':
    case 'lit': case 'locate': return graces.act(action, id);
    case 'home': return visit({...home, ...departure(target)}, {camera: map.camera(), panel: 'reading'});
    case 'cycle': return visit({page: 'cycle', origin: target.origin}, {camera: map.camera()});
    case 'legacy': case 'legacy-report': case 'legacy-open': case 'review-claim':
    case 'import': case 'merge': case 'cancel-import': case 'undo-import': case 'switch':
    case 'new-character': case 'new-cycle': case 'rename': case 'refresh-cycle':
      if (target.page !== 'cycle') return;
      if (['switch', 'new-character', 'new-cycle', 'legacy-open'].includes(action)) travelAvailable = false;
      return cycles.perform(action, id);
    case 'expand': return sheet.toggle();
    case 'collapse': return sheet.change('closed');
    case 'back': return session.canGoBack ? session.back() : visit(home, {}, true);
    case 'retry': return render(map.camera()?.manual ? session.remember({camera: map.camera()}) : session.current);
    case 'landmark': {
      const place = findPlaces(view.query, worldState(target)).find(site => site.row === Number(id));
      if (!place) return;
      const task = ++revision;
      const start = await departurePoint(target);
      if (task !== revision) return;
      await setPlane(place.layer);
      if (task !== revision) return;
      keepingGuide = false;
      map.setLines([]);
      map.setRelief({world: target.world, grace: target.origin});
      showDeparture(start);
      if ($('panel').offsetWidth === $('map').clientWidth) sheet.change('summary');
      map.focusPlace(place);
      session.remember({camera: map.camera()});
      return;
    }
    case 'full-search': {
      const fixed = graces.selection() === 'origin';
      return visit({...home, world: target.world, origin: fixed ? undefined : target.origin},
        {query: id, panel: 'reading', arrival: fixed ? arrival() : undefined});
    }
    case 'query': return search(id);
    case 'offset': return search(view.query, Number(id), true);
    case 'sites': return render(session.remember({step: Number(id), previewId: undefined, scrollTop: 0}));
    case 'preview': return preview(id);
    case 'choose': {
      const selected = current?.choices?.flatMap(c => [c, ...(c.alternatives ?? [])])
        .find(c => c.site.siteId === id);
      if (selected) {
        const replaced = ['missing', 'withdrawn'].includes(current.state);
        return visit({page: 'guide', ...selected.target, ...departure(target),
          world: selected.terrain ?? target.world, mode: replaced && !target.fromSite ? 'local' : undefined}, {arrival: view.arrival});
      }
      break;
    }
    case 'grace-layer':
    case 'plane': {
      waypoint.clear();
      if (target.page === 'graces') {
        const patch = {layer: id, area: '', camera: undefined, scrollTop: 0, focusId: undefined};
        return render(session.remember(patch));
      }
      if (keepingGuide) {
        $('layerSelect').value = plane;
        toast('点选地点后即可预览所在图层。');
        return;
      }
      const entry = session.remember({camera: undefined});
      const task = ++revision;
      await setPlane(id);
      if (task !== revision) return;
      map.setLines([]);
      if (overview) drawOverview(false);
      else if (lastWalk && (current?.site?.position.layer === plane || lastWalk.lines.some(line => line.layer === plane) ||
          lastWalk.overview?.lines.some(line => line.layer === plane))) drawWalk(current, lastWalk, section);
      else if (nearby) drawCandidates(view.previewId);
      else if (continuation) next.plot(map, continuation, plane, false);
      else if (current?.choices) showLocations(entry.view);
      else {
        const start = await departurePoint(target);
        if (task === revision) showDeparture(start);
      }
      break;
    }
    case 'return-guide': return session.returnToGuide();
    case 'prepare': return visit({page: 'guide', itemId: id, ...departure(target)}, {lookup: readingPlace()});
    case 'item': {
      if (graceById.has(id)) return selectGrace(id);
      const fixing = target.page === 'graces' && graces.selection() === 'origin';
      const start = fixing ? {world: target.world} : departure(target);
      return visit({page: 'guide', itemId: id, form: element.dataset.form, ...start, sourceId: element.dataset.source},
        {fromKit: target.page === 'classes', arrival: fixing ? arrival() : view.arrival});
    }
    case 'step': return step(Number(id));
    case 'all': return step();
    case 'claim':
      if (id && (id === current?.recordId || current?.tasks?.some(t => t.recordId === id)))
        reportSave((await progress.change('claim', id)).status);
      break;
    case 'duplicate': case 'unused': case 'correct': {
      const key = current?.site?.mausoleumId;
      if (!key) return;
      const previous = progress.value('mausoleum', key);
      if (action === 'correct' ? previous !== id : key !== id || (action === 'duplicate' && previous))
        return reportSave('stale');
      const next = action === 'unused' ? false : current.item.id;
      reportSave((await progress.change('mausoleum', key, next, action === 'correct')).status);
      return;
    }
    case 'retry-save': return retrySave();
    case 'export': return progress.download();
  }
}

for (const layer of $('layers').children) {
  $('layerSelect').add(new Option(layer.textContent, layer.dataset.id));
}
async function changePlane(id) {
  try {
    await act('plane', id);
    return plane === id;
  } catch (error) {
    $('layerSelect').value = plane;
    if (error.name !== 'AbortError') toast('图层读取失败，请重试。');
    return false;
  }
}
$('layerSelect').addEventListener('change', event => changePlane(event.target.value));

// Centering a choice can move another row under a stationary pointer.
// 预览行居中时，静止的鼠标下可能换成另一行。只在鼠标移动或焦点变化时切换高亮。
let indicatedRow;
function indicateLocation(event) {
  if (keepingGuide || !current?.choices) return;
  const row = event.target.closest('[data-action="preview"]');
  if (event.type === 'pointermove' && row === indicatedRow) return;
  indicatedRow = row;
  const id = row?.dataset.id ?? session.current.view.previewId;
  map.highlight(id ? 'site:' + id : null);
}
page.addEventListener('toggle', event => {
  const panel = event.target;
  if (!panel.isConnected || !panel.matches('details.profile')) return;
  if (panel.open || panel.dataset.touched) session.remember({folded: panel.open ? undefined : panel.dataset.anchor});
}, true);
page.addEventListener('click', event => {
  const profile = event.target.closest('details.profile');
  if (profile) profile.dataset.touched = 'true';
});
page.addEventListener('change', event => {
  const control = event.target;
  const {location, view} = session.current;
  if (control.matches('select[data-field="form"]')) {
    void visit({page: 'guide', itemId: location.itemId, ...departure(location), form: control.value || undefined}, {arrival: view.arrival});
    return;
  }
  if (location.page !== 'classes' || !control.matches('select[data-field]')) return;
  const [left, right] = page.querySelectorAll('.equipment select');
  const start = left.value;
  const compare = start === right?.value ? left.dataset.previous : right?.value;
  const gift = page.querySelector('select[data-field="gift"]')?.value || undefined;
  void visit({...location, start, compare, gift}, {...view, scrollTop: page.scrollTop}, true);
});
page.addEventListener('focusin', indicateLocation);
page.addEventListener('pointermove', indicateLocation);
page.addEventListener('pointerleave', indicateLocation);

document.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  act(button.dataset.action, button.dataset.id, button).catch(error => {
    if (error.name !== 'AbortError') {
      console.error(error);
      toast('操作未完成，请重试。');
    }
  });
});

let composing = false;
function queueSearch() {
  clearTimeout(searchTimer);
  const term = input.value;
  searchTimer = setTimeout(() => search(term, 0, !!session.current.view.query), 135);
}
input.addEventListener('compositionstart', () => {
  composing = true;
  clearTimeout(searchTimer);
});
input.addEventListener('compositionend', () => {
  composing = false;
  queueSearch();
});
input.addEventListener('input', event => {
  if (!composing && !event.isComposing) queueSearch();
});
input.form.addEventListener('submit', async event => {
  event.preventDefault();
  if (composing || event.isComposing) return;
  clearTimeout(searchTimer);
  await search(input.value, 0, !!session.current.view.query);
  page.querySelector('.grace-row [data-action="origin"]:enabled, [data-action="item"], [data-action="landmark"], .grace-choice')?.closest('button')?.focus();
});
page.addEventListener('scroll', () => {
  if (!session) return;
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(saveReading, 100);
});
window.addEventListener('pagehide', saveReading);

export async function start({config, metadata}) {
  // Preload only a fresh world overview. setPlane reports read errors after the panel is ready.
  // 只为新开的全图提前读取地表。面板就绪后由 setPlane 统一处理读取失败。
  if (!history.state && !location.hash && (!location.search || location.search === '?page=explore'))
    loadPlane('M00').bytes.catch(() => {});
  const index = await request('catalog');
  const offline = config.pin.audience === 'public' && config.root === '../data/';
  directory = {...index, ...metadata, publicUrl: publicAddress(config.publicUrl, location, offline)};
  progress = await cycle(index, metadata.version.snapshotId, incoming => {
    const arrivals = Object.values(incoming.records).filter(row => row.kind === 'journey');
    if (arrivals.length) return request('verify-arrivals', arrivals);
  }, raw => request('prepare-legacy', raw), !!demo);
  graceById = new Map(directory.graces.map(g => [g.id, g]));
  const sites = new Set(index.sites);
  const known = new Set([...index.items, ...index.graces.map(g => g.id)]);
  session = createSession({
    historical: await historicalLocation(request), paired: !!demo,
    initial: {location: home, view: {panel: innerWidth < innerHeight ? 'summary' : 'reading'}},
    validateTarget: target => (!target.fromSite || sites.has(target.fromSite)) &&
      [target.itemId, target.fromItem].every(id => !id || known.has(id)) &&
      [target.origin, target.depart, target.destination].every(id => !id || graceById.has(id)),
    onRestore: render,
  });
  cycles = records({page, progress, request, render, report: reportSave, session});
  sheet = bindPanel(map, session);
  graces = graceDirectory({page, progress, waypoint, search: input, graces: directory.graces, counts: directory.counts, map, request, session, report: reportSave,
    available: () => travelAvailable,
    async locate(grace) {
      const task = revision;
      await setPlane(grace.position.layer);
      if (task !== revision) return;
      graces.syncMap();
      map.setRelief({world: session.current.location.world, grace: grace.id});
      map.focus(grace.position.point, 1.3);
    },
  });
  progress.shelf.events.addEventListener('invalidate', async () => {
    if (progress.store.state.pending || progress.store.state.busy) return;
    await progress.store.refresh();
    if ((current?.target && lastWalk) || current?.choices || continuation || nearby ||
        current?.approach || current?.waypoints || current?.blockedBy) {
      saveReading();
      await render(session.current);
    }
    else if (session.current.location.page === 'cycle' && !progress.shelf.importing) await cycles.show();
    else if (session.current.location.page === 'graces') await graces.updateMarks();
  });
  if (session.rejected) toast('链接中的目标无法还原，请重新选择。');
  if (!demo && !progress.store.state.canExport)
    toast('暂时无法读取本周目。可以继续浏览，或到“本周目”重新读取。');
  input.disabled = false;
  await render(session.current);
  if (demo) {
    if (!lastWalk?.steps.length || session.rejected) throw new Error('Missing preview route');
    window.addEventListener('message', ({origin, source, data}) => {
      if (origin === location.origin && source === parent && data?.kind === 'guide-review-step' &&
          data.key === demo && Number.isInteger(data.pos) && lastWalk.steps[data.pos]) step(data.pos);
    });
    parent.postMessage({kind: 'guide-review-ready', key: demo, version: config.pin.manifest.sha256,
      name: current.item.name, titles: lastWalk.steps.map(s => s.title), featured: directory.featured}, location.origin);
  }
}

export function showStartupError(error) {
  if (demo) parent.postMessage({kind: 'guide-review-error', key: demo}, location.origin);
  console.error(error);
  page.replaceChildren(...ui.title('地图暂时无法打开', '交界地行路图',
    recovery(error, true)), ui.actions(ui.button('重新打开', 'restart'), ui.button('导出诊断记录', 'diagnostics')));
  announce();
}

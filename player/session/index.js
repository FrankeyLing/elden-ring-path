const format = 'player-view@1';
const fields = {
  fromSite: 'fromSite', fromItem: 'fromItem', via: 'via', share: 'share', page: 'page', itemId: 'item', form: 'form', sourceId: 'source', siteId: 'site', claimId: 'claim',
  routeId: 'route', origin: 'from', mode: 'mode', section: 'section', depart: 'depart', destination: 'destination', world: 'world', then: 'then', start: 'start', compare: 'compare', gift: 'gift',
};
const pages = ['explore', 'guide', 'journey', 'cycle', 'graces', 'march', 'classes', 'nearby', 'chain'];
const modes = ['local', 'walk', 'travel'];
const text = value => typeof value === 'string' && value.length <= 2048 && !/[\x00-\x1f]/.test(value);
export const identifier = value => text(value) && !!value.trim();
const index = value => Number.isSafeInteger(value) && value >= 0;

function requireField(valid, field) {
  if (!valid) throw new TypeError('Invalid session field: ' + field);
}

// A pickup needs both keys. Rebuilding the address also drops the old route, mode and step.
// 取物点要保留地点和物品。重新生成行程地址时会清除旧路线、出行方式和步骤。
export function tripLocation(start, end, world) {
  const {siteId, itemId, destination, form, sourceId, claimId} = end ?? {};
  const departure = start?.siteId ? {fromSite: start.siteId, fromItem: start.itemId} : {origin: start?.destination};
  const target = itemId ? {itemId, siteId, form, sourceId, claimId} :
    destination ? {[start?.siteId ? 'itemId' : 'destination']: destination} : {};
  const address = {page: itemId ? 'guide' : 'explore', ...departure, ...target, world};
  return Object.fromEntries(Object.entries(address).filter(([, value]) => value != null));
}

// Swap only the two places. Directional legs, gates and step numbers belong to the old trip.
// 交换时只保留两处地点。路线、门槛和步骤编号都要按新方向重算。
export function reverseTrip(location, detail) {
  if (!detail?.item || !['explore', 'guide', 'march'].includes(location.page)) return;
  // A landmark only marks the end of the visible leg. Swap the original trip.
  // 地标只是当前路段的端点，交换时仍使用整趟行程的起终点。
  if (detail.branch) detail = detail.branch;
  const {origin, item, site, fromSite} = detail;
  const start = fromSite ?? location.origin ?? origin?.id;
  const pickup = site?.siteId;
  const end = pickup ?? item.id;
  if (!start || start === end || site?.access?.level === 'recorded') return;
  if (!pickup && !item.position) return;
  return tripLocation(pickup ? {siteId: end, itemId: item.id} : {destination: end},
    fromSite ? {itemId: origin.itemId, siteId: fromSite} : {destination: start}, location.world);
}

function route(value) {
  const location = {};
  const params = new URLSearchParams();
  if (value.share != null) {
    const {share} = value;
    requireField(typeof share === 'string' && share.length > 0 && share.length <= 65536 &&
      Object.keys(value).every(k => k === 'share' || k === 'page' && value.page === 'shared'), 'share');
    params.set('share', share);
    return {location: Object.freeze({page: 'shared', share}), search: '?' + params.toString()};
  }
  for (const key of Object.keys(value)) requireField(Object.hasOwn(fields, key), key);
  for (const [key, name] of Object.entries(fields)) {
    const item = value[key];
    if (item == null) continue;
    requireField(key === 'section' ? index(item) : identifier(item), key);
    location[key] = item;
    params.set(name, item);
  }
  requireField(pages.includes(location.page), 'page');
  if (location.fromItem) requireField(location.fromSite, 'fromItem');
  if (location.fromSite) requireField(['explore', 'guide'].includes(location.page) &&
    !location.origin && !location.mode && !location.depart && !location.routeId, 'fromSite');
  if (location.page === 'chain' || location.page === 'nearby')
    requireField(location.itemId && location.siteId && !location.section, 'connection');
  requireField((location.page === 'chain') === !!location.via, 'via');
  if (location.world) requireField(['intact', 'crater'].includes(location.world), 'world');
  if (location.mode) requireField(modes.includes(location.mode), 'mode');
  return {location: Object.freeze(location), search: '?' + params.toString()};
}

export async function historicalLocation(request) {
  const p = new URLSearchParams(window.location.search);
  if (p.has('share')) return;
  const keyNames = ['guide', 'demo', 'to'].filter(k => p.has(k));
  if (!keyNames.length) return;
  const proofKeys = ['entity', 'relation', 'endpoint', 'v', 'seq', 'rules'];
  const bad = {page: 'invalid'};
  if (keyNames.length !== 1 || [...p.keys()].some(k => p.getAll(k).length !== 1) ||
      ['item', 'form', 'site', 'source', 'claim', 'page', 'walk', 'route', 'start', 'compare', 'gift'].some(k => p.has(k))) return bad;
  const proof = proofKeys.some(k => p.has(k)) || p.has('member') ?
    Object.fromEntries(proofKeys.map(k => [k, p.get(k)])) : null;
  const selection = await request('historical', {key: p.get('guide') ?? p.get('demo'), node: p.get('to'),
    member: p.get('member'), proof});
  if (selection) return {page: 'guide', ...selection, origin: p.get('from')};
  const name = p.get('to');
  if (!proof && identifier(name)) return {missing: name, origin: p.get('from')};
  return bad;
}

function parseRoute(fallback) {
  const params = new URLSearchParams(window.location.search);
  const location = {};
  if (params.has('share')) {
    requireField(params.size === 1 && [...params.keys()].length === 1, 'share');
    return route({share: params.get('share')});
  }
  if (params.has('walk')) {
    requireField(params.getAll('walk').length === 1 && (!params.has('then') || params.getAll('then').length === 1)
      && !['item', 'depart', 'destination', 'page'].some(k => params.has(k)), 'walk');
    requireField(!params.has('route'), 'walk');
    location.routeId = params.get('walk');
    location.page = 'march';
  }
  for (const [key, name] of Object.entries(fields)) {
    if (!params.has(name)) continue;
    requireField(params.getAll(name).length === 1, name);
    const item = params.get(name);
    if (key === 'section') requireField(/^(0|[1-9]\d*)$/.test(item), name);
    location[key] = key === 'section' ? Number(item) : item;
  }
  if (location.form) requireField(location.itemId, 'form');
  if (location.page === 'classes' || location.start || location.compare || location.gift) {
    requireField([...params.keys()].every(name => ['start', 'compare', 'gift', 'page', 'from', 'paired'].includes(name)) &&
      (!location.page || location.page === 'classes'), 'classes');
    location.page = 'classes';
  }
  return route(Object.keys(location).length ? {page: 'explore', ...location} : fallback);
}

// The camera and reading position belong to this history entry, never to the link or cycle.
// 视野和阅读位置只跟随本条浏览记录，不会写入链接或周目进度。
function reading(value) {
  const view = {};
  const rules = {
    panel: panel => ['closed', 'summary', 'reading'].includes(panel), fromKit: flag => typeof flag === 'boolean',
    scrollTop: y => Number.isFinite(y) && y >= 0,
    term: text, area: text, layer: value => ['all', 'M00', 'M01', 'M10'].includes(value), walkable: v => typeof v === 'boolean',
    overland: flag => typeof flag === 'boolean', unclaimed: flag => typeof flag === 'boolean', guided: flag => typeof flag === 'boolean',
    origins: flag => typeof flag === 'boolean', frequency: value => ['each', 'landmarks'].includes(value), folded: identifier, parentItem: identifier,
    approach: identifier, branch: identifier, closedMethods: value => Array.isArray(value) && value.every(identifier),
    method: identifier, resume: flag => typeof flag === 'boolean', fromGrace: flag => typeof flag === 'boolean', replanned: flag => typeof flag === 'boolean', sharedStep: index, recipe: text, focusId: identifier, query: text, previewId: identifier, step: index,
  };
  for (const [key, item] of Object.entries(value)) {
    if (item == null) continue;
    if (key === 'camera') {
      const {plane, center, zoom, manual} = item;
      requireField(identifier(plane) && Array.isArray(center) && center.length === 2 &&
        Number.isFinite(center[0]) && Number.isFinite(center[1]) && Number.isFinite(zoom) && zoom > 0 &&
        typeof manual === 'boolean', key);
      view.camera = Object.freeze({plane, center: Object.freeze([...center]), zoom, manual});
    } else if (key === 'arrival') {
      const {name, goal} = item;
      const {location} = route(goal);
      requireField(identifier(name) && location.page === 'graces' &&
        !!location.itemId !== !!location.destination && !location.origin && !location.depart, key);
      view.arrival = Object.freeze({name, goal: location});
    } else if (key === 'lookup') {
      const {depth, name, step, guide} = item;
      requireField(index(depth) && identifier(name) && identifier(step), key);
      const lookup = {depth, name, step};
      if (guide != null) {
        // Keep only enough information to reopen the map after reloading a lookup.
        // 临时查询刷新后只需按原位置重读地图，不保存路线数据或嵌套查询。
        const {location} = route(guide.location);
        const graceTrip = location.page === 'explore' && location.fromSite &&
          location.itemId?.startsWith('grace_') && !location.siteId;
        requireField(location.page === 'shared' || graceTrip ||
          (location.page === 'guide' && location.itemId && location.siteId), key);
        const {camera, frequency, sharedStep, branch} = guide.view;
        requireField(camera && Object.keys(guide.view).every(field =>
          ['camera', 'frequency', 'sharedStep', 'branch'].includes(field)), key);
        lookup.guide = Object.freeze({location, view: reading({camera, frequency, sharedStep, branch})});
      }
      view.lookup = Object.freeze(lookup);
    } else {
      requireField(Object.hasOwn(rules, key) && rules[key](item), key);
      view[key] = item;
    }
  }
  return Object.freeze(view);
}

export function createSession({
  initial = {location: {page: 'explore'}}, historical, paired = false, validateTarget = () => true, onRestore,
} = {}) {
  const previousScroll = history.scrollRestoration;
  let depth = 0, current, closed = false, rejected = null;
  let controller = new AbortController();
  const resources = new Map();

  function invalidate() {
    const previous = controller;
    resources.clear();
    controller = new AbortController();
    previous.abort();
  }

  function write(method, target, view, cancel) {
    if (closed) throw new Error('Session closed');
    const entry = Object.freeze({location: target.location, view: reading(view)});
    const nextDepth = method === 'pushState' ? depth + 1 : depth;
    history[method]({format, search: target.search, depth: nextDepth, view: entry.view}, '',
      window.location.pathname + target.search + (paired ? '&paired=1' : ''));
    depth = nextDepth;
    current = entry;
    if (cancel) invalidate();
    return current;
  }

  function navigate(method, location, view = {}) {
    const target = route(location);
    requireField(validateTarget(target.location) === true, 'target');
    const result = write(method, target, view, true);
    rejected = null;
    return result;
  }

  function restore(reason) {
    let target, view = {};
    depth = 0;
    rejected = null;
    try {
      if (historical?.missing && reason === 'initial') {
        const next = {page: 'explore', origin: historical.origin};
        target = route(validateTarget(next) ? next : {page: 'explore'});
        view = {query: historical.missing, panel: 'reading'};
      } else {
        target = historical && reason === 'initial' ? route(historical) : parseRoute(initial.location);
      }
    } catch {
      rejected = {reason: 'invalid-link'};
    }
    if (!target || validateTarget(target.location) !== true) {
      rejected ??= {reason: 'unknown-target', requested: target.location};
      target = route({page: 'explore'});
    } else {
      const saved = history.state;
      if (saved?.format === format && saved.search === target.search) {
        try {
          view = reading(saved.view);
          if (index(saved.depth)) depth = saved.depth;
        } catch {
          rejected = {reason: 'invalid-view'};
        }
      } else if (!view.query && target.search === route(initial.location).search) view = initial.view ?? {};
    }
    write('replaceState', target, view, true);
    if (reason !== 'initial') onRestore?.(current, reason);
  }

  // One promise per resource and navigation. A failed request must not evict an unrelated success.
  // 每次导航对同一资源只发一次请求。读取失败时保留其他已成功的结果。
  async function load(key, request) {
    if (closed) throw new Error('Session closed');
    requireField(identifier(key) && typeof request === 'function', 'resource');
    const {signal} = controller;
    if (!resources.has(key)) {
      const task = new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return request(signal);
        }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
      resources.set(key, task);
    }
    const active = resources.get(key);
    try {
      const result = await active;
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (resources.get(key) === active) resources.delete(key);
      throw error;
    }
  }

  const pop = () => restore('popstate');
  const show = event => { if (event.persisted) restore('pageshow'); };
  restore('initial');
  history.scrollRestoration = 'manual';
  window.addEventListener('popstate', pop);
  window.addEventListener('pagehide', invalidate);
  window.addEventListener('pageshow', show);

  return Object.freeze({
    get current() { return current; },
    get canGoBack() { return depth > 0; },
    get depth() { return depth; },
    returnToGuide() {
      const target = current.view.lookup?.depth;
      if (target < depth) history.go(target - depth);
    },
    get rejected() { return rejected; },
    load, invalidate,
    push: (location, view) => navigate('pushState', location, view),
    replace: (location, view) => navigate('replaceState', location, view),
    remember: patch => write('replaceState', route(current.location), {...current.view, ...patch}, false),
    back: () => history.back(),
    forward: () => history.forward(),
    destroy() {
      if (closed) return;
      closed = true;
      window.removeEventListener('popstate', pop);
      window.removeEventListener('pagehide', invalidate);
      window.removeEventListener('pageshow', show);
      history.scrollRestoration = previousScroll;
      invalidate();
    },
  });
}

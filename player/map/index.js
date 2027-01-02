import {createDetail} from './detail.js';
import {createPlaces} from './places.js';
import {createRelief, terrainIndex} from './relief.js?route148_1';
import {bearing, drawLines, drawPins, lines, pins, point} from './marks.js?places';

const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const center = b => [(b.left + b.right) / 2, (b.top + b.bottom) / 2];
const positive = n => Number.isFinite(n) && n > 0;

export function createMap(host, {onSelect, onGroup, onHover, onCamera, onPlane, request, controls = true} = {}) {
  const root = document.createElement('div');
  root.className = 'erm-map';
  root.tabIndex = 0;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', '地图，方向键平移，加减键缩放，Home 键查看全图');
  root.innerHTML = '<canvas aria-hidden="true"></canvas><div class="erm-marks"></div>' +
    '<div class="erm-compass" aria-hidden="true">北</div>' +
    '<div class="erm-tools"><button type="button" data-tool="plus" aria-label="放大">+</button>' +
    '<button type="button" data-tool="minus" aria-label="缩小">−</button>' +
    '<button type="button" data-tool="fit">全图</button></div>' +
    '<div class="erm-list" role="group" aria-label="相邻地点" hidden></div>';
  const [canvas, layer, compass, tools, list] = root.children;
  const ctx = canvas.getContext('2d');
  if (!controls) compass.hidden = tools.hidden = true;
  host.append(root);

  let plane, bitmap, imageUrl;
  let generation = 0, frame = 0, closed = false, extent;
  let features = [], doors = [], spans = [], selected = null, opener, refocus, zoomCue;
  let inset = {top: 0, right: 0, bottom: 0, left: 0};
  let location = [0, 0], scale = 1, manual = false, notify = false;
  let wheel, overlay;
  function stopWheel() {
    wheel = undefined;
  }
  let tap;
  const detail = createDetail();
  const places = createPlaces(root, () => { overlay = undefined; paint(); });
  const pointers = new Map();
  const readIndex = terrainIndex(request);
  const relief = createRelief(root, request, paint, readIndex);

  function visible(width = root.clientWidth, heightPx = root.clientHeight) {
    const right = Math.max(inset.left + 1, width - inset.right);
    const bottom = Math.max(inset.top + 1, heightPx - inset.bottom);
    const height = bottom - inset.top;
    const reserved = [];
    if (controls && height >= 214) reserved.push({x: right - 34, y: inset.top + 34, w: 24, h: 24});
    if (controls && !(height < 156 && !inset.left))
      reserved.push({x: right - 35, y: bottom - 81, w: 24, h: 69});
    return {left: inset.left, top: inset.top, bottom, right, width: right - inset.left,
      height: bottom - inset.top, controls: reserved};
  }

  function camera() {
    return plane && {plane: plane.id, center: [...location], zoom: scale, manual};
  }

  function restore(view) {
    if (!plane || plane.id !== view.plane) throw new RangeError('Wrong map plane');
    move(view.center, view.zoom, view.manual);
  }

  function render() {
    frame = 0;
    const width = root.clientWidth, height = root.clientHeight;
    if (!plane || !width || !height) return;
    const b = visible(width, height), [cx, cy] = center(b);
    if (wheel) advanceWheel(performance.now(), b);
    root.toggleAttribute('data-zooming', !!wheel);
    root.toggleAttribute('data-short', b.height < 214);
    root.toggleAttribute('data-compact', b.height < 156 && !inset.left);
    if (extent) scale = fittedScale(extent, b);
    const x = cx - location[0] * scale, y = cy - location[1] * scale;
    const density = Math.min(devicePixelRatio, 2);
    bitmap.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    detail.update(plane, bitmap, {x, y, width, height, scale, density: devicePixelRatio});
    doors = relief?.update({id: plane.id, center: location, x, y, scale, density, width, height,
      moving: manual && notify, native: scale * plane.width / bitmap.naturalWidth}) ?? [];

    // Tile arrivals alone leave the path, labels and hit targets in place. Door markers can change.
    // 地形分块到达时，沿用原来的路线和标记。入口标记发生变化时才重新排布。
    const inputs = [features, spans, selected, inset, width, height, density, scale, x, y, ...doors];
    const focused = layer.contains(document.activeElement) && document.activeElement;
    if (!overlay || inputs.length !== overlay.inputs.length || inputs.some((v, i) => v !== overlay.inputs[i])) {
      const w = Math.round(width * density), h = Math.round(height * density);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      ctx.setTransform(density, 0, 0, density, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const project = p => [x + p[0] * scale, y + p[1] * scale];
      const symbols = places.draw(ctx, plane.id, project, scale, width, height);
      const segments = drawLines(ctx, spans, project);
      const items = doors.length ? features.concat(doors) : features;
      const occupied = drawPins(ctx, layer, items, selected, project, b, scale, segments, symbols);
      places.finish(b, occupied);
      overlay = {inputs, segments, occupied};
    }
    relief?.placeRuler(b, overlay.occupied, overlay.segments);
    if (opener) placeList(b);
    if (focused && !focused.isConnected) {
      const pin = [...layer.children].find(button => button.ids.includes(focused.dataset.id));
      (pin ?? root).focus({preventScroll: true});
    }
    if (refocus) {
      layer.querySelector('[aria-pressed="true"]')?.focus({preventScroll: true});
      refocus = false;
    }
    if (notify) {
      notify = false;
      onCamera?.(camera());
    }
  }

  function paint() {
    if (!frame && !closed) frame = requestAnimationFrame(render);
  }

  function limit(z, b = visible()) {
    if (!positive(z)) throw new RangeError('Invalid map zoom');
    return clamp(z, Math.min(b.width / plane.width, b.height / plane.height) * 0.55, 128);
  }

  function position(p, z, byHand) {
    const [x, y] = point(p);
    scale = z;
    location = [clamp(x, 0, plane.width), clamp(y, 0, plane.height)];
    manual = byHand;
    zoomCue = undefined;
    extent = undefined;
    notify = true;
  }

  function move(p, z, byHand) {
    if (!plane) return;
    stopWheel();
    position(p, limit(z), byHand);
    paint();
  }

  // Only an automatic overview reflows. A manual camera keeps its center and zoom across rotation.
  // 只有自动取景需要随布局变化重算。手动视野在转屏时保持中心和比例。
  function fittedScale({width, height, padding, maxZoom}, b) {
    const px = Math.min(padding, b.width * .22), py = Math.min(padding, b.height * .22);
    return limit(Math.min(maxZoom, (b.width - 2 * px) / width, (b.height - 2 * py) / height), b);
  }

  function fit(points, {padding = 46, maxZoom = 30} = {}) {
    if (!plane) return;
    if (!positive(maxZoom) || !Number.isFinite(padding) || padding < 0) throw new RangeError('Invalid map fit');
    const whole = !points?.length;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const pair of whole ? [[0, 0], [plane.width, plane.height]] : points) {
      const [x, y] = point(pair);
      left = Math.min(x, left);
      right = Math.max(x, right);
      top = Math.min(y, top);
      bottom = Math.max(y, bottom);
    }
    const box = {width: Math.max(1, right - left), height: Math.max(1, bottom - top),
      padding: whole ? 0 : padding, maxZoom: whole ? 128 : maxZoom};
    move([(left + right) / 2, (top + bottom) / 2], fittedScale(box, visible()), false);
    extent = box;
  }

  // Zoom about the pointer or pinch midpoint, keeping its map position under the gesture.
  // 缩放时以指针或双指中点为中心，手势下的地标会留在原处。
  function reanchor(z, from, to, bounds) {
    const anchor = center(bounds);
    position(location.map((n, i) => n + (from[i] - anchor[i]) / scale - (to[i] - anchor[i]) / z), z, true);
  }

  function transform(factor, from, to) {
    if (!plane) return;
    stopWheel();
    const b = visible();
    reanchor(limit(scale * factor, b), from, to, b);
    paint();
  }

  // Sample the easing curve in the frame that paints it, including the final position.
  // 绘制这一帧时直接计算当前倍率，最后一帧精确落在目标倍率上。
  function advanceWheel(now, b) {
    const {time, start, target, anchor} = wheel;
    const progress = clamp((now - time) / 145, 0, 1);
    const z = progress === 1 ? target : start * (target / start) ** (1 - (1 - progress) ** 3);
    reanchor(limit(z, b), anchor, anchor, b);
    if (progress === 1) stopWheel();
    else paint();
  }

  function zoom(factor, anchor) {
    // Reading a cue keeps the full itinerary in view. The first button zoom follows the turn.
    // 阅读文字时保留全程视野，首次按键放大时再对准转角。拖动或滚轮操作会取消这次定位。
    if (!anchor && factor > 1 && zoomCue) return move(zoomCue, scale * factor, true);
    const pivot = anchor ?? center(visible());
    transform(factor, pivot, pivot);
  }

  // Measure the displayed button, which may have moved away from its map coordinate.
  // 标记避让后可能偏离地图坐标，因此用按钮在屏幕上的实际位置摆放列表。
  function placeList(bounds) {
    if (!opener.isConnected || opener.ids.length !== list.childElementCount - 1 ||
        opener.ids.some((id, i) => id !== list.children[i + 1].dataset.place)) return closeList();
    const rootBox = root.getBoundingClientRect(), pin = opener.getBoundingClientRect();
    const x = pin.left - rootBox.left + pin.width / 2, y = pin.top - rootBox.top + pin.height / 2;
    const left = bounds.left + 6, top = bounds.top + 6;
    const bottom = bounds.bottom - 6;
    const reserve = bounds.controls.length && bounds.width >= 270 ? 64 : 6;
    const right = bounds.right - reserve;
    const gap = pin.width / 2 + 5;
    const width = Math.max(1, Math.min(252, right - left));
    const height = Math.max(1, Math.min(300, bottom - top, list.scrollHeight + 2));
    const beside = Math.max(x - left, right - x) - gap;
    const above = Math.max(y - top, bottom - y) - gap;
    const side = beside >= width || (above < Math.min(height, 135) && beside >= 144);
    const w = side ? Math.min(width, beside) : width;
    const h = side ? height : Math.min(height, Math.max(92, above));
    const px = side ? (right - x >= x - left ? x + gap : x - gap - w) : x - w / 2;
    const py = side ? y - h / 2 : (bottom - y >= y - top ? y + gap : y - gap - h);
    list.style.width = w + 'px';
    list.style.maxHeight = h + 'px';
    list.style.left = clamp(px, left, right - w) + 'px';
    list.style.top = clamp(py, top, bottom - h) + 'px';
  }

  function closeList() {
    list.hidden = true;
    list.replaceChildren();
    if (opener) {
      opener.removeAttribute('aria-expanded');
      (opener.isConnected ? opener : root).focus({preventScroll: true});
    }
    opener = null;
  }

  async function viewPassage(target) {
    const zoom = scale;
    if (plane.id !== target.layer && !await onPlane?.(target.layer)) return;
    if (closed || plane.id !== target.layer) return;
    relief.preview(target);
    if (!target.narrow) move(target.anchor, zoom, true);
    root.focus({preventScroll: true});
  }

  function choose(id) {
    const door = doors.find(pin => pin.id === id);
    if (door) {
      refocus = false;
      zoomCue = undefined;
      return viewPassage(door.target);
    }
    selected = id;
    zoomCue = features.find(pin => pin.id === id && pin.kind === 'directions')?.anchor;
    paint();
    onSelect?.(id);
  }

  function openGroup(el) {
    if (onGroup && !doors.some(pin => el.ids.includes(pin.id))) return onGroup([...el.ids]);
    if (opener === el) return closeList();
    opener?.removeAttribute('aria-expanded');
    opener = el;
    opener.setAttribute('aria-expanded', 'true');
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '收起 · ' + el.ids.length + ' 处地点';
    close.onclick = closeList;
    list.replaceChildren(close);
    const byId = new Map(features.concat(doors).map(pin => [pin.id, pin]));
    const points = el.ids.map(id => byId.get(id).anchor);
    const middle = [0, 1].map(axis => points.reduce((n, p) => n + p[axis], 0) / points.length);
    close.title = '按相对方位查看';
    for (const id of el.ids) {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.place = id;
      const {anchor, label} = byId.get(id);
      row.textContent = bearing(middle, anchor) + ' · ' + label;
      row.onclick = () => { closeList(); refocus = true; choose(id); };
      list.append(row);
    }
    list.hidden = false;
    list.scrollTop = 0;
    placeList(visible());
    close.focus({preventScroll: true});
  }

  async function setPlane({id, width, height, bytes, signal}) {
    if (closed || typeof id !== 'string' || !id || !positive(width) || !positive(height) || !bytes?.byteLength)
      throw new TypeError('Invalid map plane');
    const token = ++generation;
    const url = URL.createObjectURL(new Blob([bytes], {type: 'image/webp'}));
    const image = new Image();
    image.alt = '';
    image.draggable = false;
    image.width = width;
    image.height = height;
    image.style.width = width + 'px';
    image.style.height = height + 'px';
    image.src = url;
    try {
      await image.decode();
    } catch (error) {
      URL.revokeObjectURL(url);
      if (token !== generation || signal?.aborted) return false;
      throw error;
    }
    if (token !== generation || signal?.aborted) {
      URL.revokeObjectURL(url);
      return false;
    }
    closeList();
    if (layer.contains(document.activeElement)) root.focus({preventScroll: true});
    layer.replaceChildren();
    detail.clear();
    bitmap?.remove();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = url;
    bitmap = image;
    plane = {id, width, height};
    overlay = undefined;
    features = [];
    doors = [];
    spans = [];
    selected = null;
    refocus = false;
    places.clear();
    tap = undefined;
    pointers.clear();
    root.prepend(image);
    root.dataset.plane = id;
    const b = visible();
    move([width / 2, height / 2], Math.max(b.width / width, b.height / height), false);
    onHover?.(null);
    return true;
  }

  function local(e) {
    const bounds = root.getBoundingClientRect();
    return [e.clientX - bounds.left, e.clientY - bounds.top];
  }

  function gesture() {
    const [a, b] = pointers.values();
    return b ? {center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], span: Math.hypot(a[0] - b[0], a[1] - b[1])}
      : {center: a, span: 0};
  }

  root.onpointerdown = e => {
    if (e.button || e.target.closest('button,.erm-list,.erm-relief')) return;
    stopWheel();
    root.setPointerCapture(e.pointerId);
    const point = local(e);
    tap = pointers.size ? undefined : point;
    pointers.set(e.pointerId, point);
  };
  root.onpointermove = e => {
    if (!pointers.has(e.pointerId)) {
      if (!pointers.size && e.pointerType !== 'touch') places.hover(e.target === root ? local(e) : undefined);
      return;
    }
    const point = local(e);
    if (tap && Math.hypot(point[0] - tap[0], point[1] - tap[1]) > 5) tap = undefined;
    if (!tap) places.clear();
    const before = gesture();
    pointers.set(e.pointerId, point);
    const after = gesture();
    transform(before.span && after.span ? after.span / before.span : 1, before.center, after.center);
  };
  root.onpointerleave = () => places.hover();
  root.onpointerup = root.onpointercancel = root.onlostpointercapture = e => {
    if (!pointers.delete(e.pointerId)) return;
    if (tap && e.type === 'pointerup') {
      const [x, y] = local(e);
      if (Math.hypot(tap[0] - x, tap[1] - y) <= 5) {
        const site = places.tap([x, y]);
        if (site) focusPlace(site);
      }
    }
    tap = undefined;
  };
  function focusPlace(site) {
    if (site.layer !== plane?.id) return;
    places.pin(site.row);
    move(site.point, Math.max(1.4, Math.min(scale, 3)), true);
    overlay = undefined;
    root.focus({preventScroll: true});
  }
  root.onwheel = e => {
    if (list.contains(e.target) || e.target.closest('.erm-relief')) return;
    if (!plane || !e.deltaY) return;
    e.preventDefault();
    const factor = Math.exp(-clamp(e.deltaY * (e.deltaMode ? 32 : 1), -130, 130) * .0025);
    const anchor = local(e);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return zoom(factor, anchor);
    const time = performance.now(), b = visible();
    const target = limit((wheel?.target ?? scale) * factor, b);
    if (wheel) advanceWheel(time, b);
    wheel = {time, start: scale, target, anchor};
    paint();
  };
  root.onkeydown = e => {
    const key = e.key;
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (key === 'Escape' && !list.hidden) {
      closeList();
      e.stopPropagation();
    } else if (e.target !== root) return;
    else if (key === 'Escape') places.clear();
    else if (key === '+' || key === '=') zoom(1.5);
    else if (key === '-') zoom(1 / 1.5);
    else if (key === 'Home') fit();
    else if (key.startsWith('Arrow')) {
      const dx = key === 'ArrowLeft' ? -48 : key === 'ArrowRight' ? 48 : 0;
      const dy = key === 'ArrowUp' ? -48 : key === 'ArrowDown' ? 48 : 0;
      move([location[0] + dx / scale, location[1] + dy / scale], scale, true);
    } else return;
    e.preventDefault();
  };
  tools.onclick = e => {
    const action = e.target.closest('button')?.dataset.tool;
    if (action === 'fit') {
      places.clear();
      fit();
    }
    if (action === 'plus' || action === 'minus') zoom(action === 'plus' ? 1.5 : 1 / 1.5);
  };
  layer.onclick = e => {
    places.clear();
    const el = e.target.closest('button');
    if (el?.ids.length > 1) openGroup(el);
    else if (el) {
      if (opener) closeList();
      choose(el.dataset.id);
    }
  };
  root.addEventListener('click', event => {
    if (opener && !event.target.closest('button,.erm-list,.erm-relief')) closeList();
  });
  const hover = e => onHover?.(e.target.closest('button')?.dataset.id ?? null);
  const leave = () => onHover?.(null);
  layer.addEventListener('focusin', hover);
  layer.addEventListener('focusout', leave);
  layer.onpointerover = hover;
  layer.onpointerout = leave;
  const resize = new ResizeObserver(paint);
  resize.observe(root);

  return Object.freeze({
    setPlane, fit, camera, restore, zoom, focusPlace,
    setWorld(state) { places.clear(); places.configure(state); },
    async graceHeights() { return (await readIndex()).graces; },
    setRelief(context) { relief?.focus(context); },
    setPins(input) {
      features = pins(input);
      zoomCue = undefined;
      if (!list.hidden) closeList();
      if (!features.some(pin => pin.id === selected)) selected = null;
      paint();
    },
    setLines(input) { spans = lines(input); paint(); },
    setInsets({left = 0, right = 0, top = 0, bottom = 0}) {
      if (![left, right, top, bottom].every(value => Number.isFinite(value) && value >= 0))
        throw new RangeError('Invalid map insets');
      inset = {left, right, top, bottom};
      for (const [edge, size] of Object.entries(inset)) root.style.setProperty('--erm-' + edge, size + 'px');
      paint();
    },
    highlight(id) { selected = id; zoomCue = undefined; paint(); },
    focusPin(id) {
      const feature = features.find(pin => pin.id === id);
      if (!feature) return false;
      selected = id;
      zoomCue = undefined;
      refocus = true;
      if ([...layer.children].some(pin => pin.ids.includes(id))) paint();
      else move(feature.anchor, scale, true);
      return true;
    },
    focus(p, z = scale) { move(p, z, true); },
    // Pin and line sets are replaced as a unit. Retain them without copying the route or the bitmap.
    // 标记和线段总是整组替换。临时定位时保留原来的引用即可，无需复制路线或底图。
    bookmark() {
      const resetRelief = relief?.bookmark();
      const view = camera(), pins = features, paths = spans, active = selected, fitBox = extent;
      function restoreBookmark() {
        restore(view);
        resetRelief?.();
        features = pins;
        spans = paths;
        selected = active;
        extent = fitBox;
      }
      return {view, restore: restoreBookmark};
    },
    destroy() {
      closed = true;
      generation++;
      stopWheel();
      resize.disconnect();
      detail.clear();
      places.destroy();
      relief?.destroy();
      cancelAnimationFrame(frame);
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      root.remove();
    },
  });
}

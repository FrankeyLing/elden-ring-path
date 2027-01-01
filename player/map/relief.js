import {distanceTo, fadeAt, heightOptions, localSheet, sheetsFor, visibleSheets} from './sheets.js?route148_1';
import {meadow} from './hypsometry.js';
import {rulerLeft} from './marks.js';
import {crossesDoorway, doorwayView, passages} from './passages.js?route148_1';
import {reliefCache} from './relief-cache.js?route148_1';

function controls(root, surface, change) {
  const bar = document.createElement('div');
  bar.className = 'erm-relief';
  bar.hidden = true;
  bar.innerHTML = '<select aria-label="地形高度"></select>' +
    '<select aria-label="室内画风"><option value="survey">青灰测绘</option><option value="paper">暖纸蚀刻</option></select>' +
    '<label><span><span>地形</span>透明<span>度</span></span><span>0%</span>' +
    '<input type="range" aria-label="地形透明度" aria-valuetext="0%" min="0" max="100" value="0"></label>';
  const [level, style, mix] = bar.children;
  const range = mix.querySelector('input');
  const percent = range.previousElementSibling;
  // Keep zoom fading independent. A drag only changes the opacity of the existing plate.
  // 缩放淡入与手动调节相互独立，拖动滑块时只改变已有地形图的透明度。
  range.oninput = () => {
    surface.style.transition = 'none';
    percent.textContent = range.value + '%';
    range.setAttribute('aria-valuetext', percent.textContent);
    legend.style.visibility = range.valueAsNumber === 100 ? 'hidden' : '';
    surface.style.setProperty('--erm-ink', (100 - range.valueAsNumber) / 100);
  };
  const ruler = document.createElement('div');
  ruler.className = 'erm-ruler';
  ruler.hidden = true;
  const legend = document.createElement('div');
  legend.className = 'erm-tints';
  legend.hidden = true;
  legend.innerHTML = '低<i style="background:linear-gradient(90deg,' +
    meadow.map(c => 'rgb(' + c + ')').join(',') + ')"></i>高<span>等高距 2 米</span>';
  root.append(bar, ruler, legend);
  let field = false;
  let previous, rulerWidth;
  level.onchange = () => change(level.value);
  style.onchange = () => change();
  return {
    update(options, current, indoor, scale, enabled, tinted) {
      field = enabled && tinted;
      if (!field) legend.hidden = true;
      bar.hidden = !enabled;
      style.hidden = !indoor;
      level.hidden = options.length <= 1;
      const signature = options.map(o => o.id + o.name).join('|');
      if (signature !== previous) {
        level.replaceChildren(...options.map(o => new Option(o.name, o.id)));
        previous = signature;
      }
      level.value = current;
      const unit = [1, 2, 5, 10, 20, 50, 100, 200, 500].find(n => n * scale >= 36);
      ruler.hidden = !unit || !enabled;
      if (!ruler.hidden) {
        rulerWidth = Math.round(unit * scale);
        ruler.style.width = rulerWidth + 'px';
        if (ruler.textContent !== unit + ' 米') ruler.textContent = unit + ' 米';
      }
      return indoor && style.value === 'survey';
    },
    placeRuler(bounds, occupied, segments) {
      if (ruler.hidden) { legend.hidden = true; return; }
      // Keep the key beside the scale only when both fit clear of the route and its markers.
      // 图例与比例尺一起避让路线和标记。空间不足时只保留比例尺。
      const extra = 188;
      const start = field ? rulerLeft(bounds, rulerWidth + extra, occupied, segments, 17) : undefined;
      const left = start == null ? rulerLeft(bounds, rulerWidth, occupied, segments) : start + extra;
      ruler.hidden = left == null;
      if (!ruler.hidden) ruler.style.left = left + 'px';
      legend.hidden = start == null;
      if (!legend.hidden) legend.style.left = start + 'px';
    },
    hide() { bar.hidden = ruler.hidden = legend.hidden = true; },
  };
}

function covers(plate, {left, top, right, bottom, scale}) {
  return plate && plate.left <= left && plate.top <= top && plate.right >= right && plate.bottom >= bottom &&
    scale / plate.scale > .83 && scale / plate.scale < 1.22;
}

// One edition owns one index. A route can read the heights without starting the tile renderer.
// 同一版地图共用地形索引。读取赐福高度时不必启动地形绘制。
export function terrainIndex(request) {
  let pending;
  return () => pending ??= request('terrain', 'index').then(bytes => {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (data.version !== 1 || !Array.isArray(data.tiles)) throw new Error('Unsupported terrain index');
    return data;
  }).catch(error => {
    pending = undefined;
    throw error;
  });
}

export function createRelief(root, request, paint, readIndex = terrainIndex(request)) {
  if (!request || typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') return;
  const surface = document.createElement('canvas');
  surface.className = 'erm-etching';
  surface.setAttribute('aria-hidden', 'true');
  root.querySelector('.erm-marks').before(surface);
  const ctx = surface.getContext('bitmaprenderer');
  if (!ctx) return;
  const tool = controls(root, surface, id => { choice = id ?? choice; paint(); });
  let cache, index, loading, retry = 0, disabled = false, plane, source, rows;
  let context = {}, choice, plate, scope, pending, debounce, lastPaint = 0;
  let doors, preview, lastFade;

  function clearLayer() {
    delete root.dataset.relief;
    delete root.dataset.doorways;
    delete root.dataset.scene;
    delete root.dataset.floor;
  }
  function hide() {
    if (surface.hidden && !scope) return;
    surface.hidden = true;
    tool.hide();
    scope = pending = undefined;
    cache?.visible([]);
    clearLayer();
  }
  function destroy() {
    disabled = true;
    clearTimeout(debounce);
    cache?.destroy();
    cache = null;
    hide();
  }
  function display(view, bitmap) {
    if (view.scope !== pending?.scope || disabled) return bitmap.close();
    if (surface.width !== bitmap.width) surface.width = bitmap.width;
    if (surface.height !== bitmap.height) surface.height = bitmap.height;
    ctx.transferFromImageBitmap(bitmap);
    plate = {...view, sheets: new Set(view.tiles), links: new Set(view.windows.map(win => win.link))};
    lastPaint = performance.now();
  }
  function prepare() {
    if (loading || performance.now() < retry) return;
    loading = readIndex().then(data => {
      if (disabled) return;
      cache = reliefCache(request, paint, display, destroy);
      doors = passages(data);
      index = data;
      paint();
    }).catch(() => { retry = performance.now() + 5000; }).finally(() => { loading = null; });
  }

  // A completed plate follows the live camera while the next one is being drawn.
  // 手势移动时按实时视野变换旧图，新图绘好后原地接替。
  function update({id, center, x, y, width, height, density, scale, native, moving}) {
    if (disabled) return;
    if (preview && (preview.layer !== id || native < .58 || distanceTo(center, preview.bounds) > 90)) {
      preview = undefined;
      choice = undefined;
    }
    if (native < .58) return hide();
    if (!index) return prepare();
    if (plane !== id || source !== context.world) {
      plane = id;
      source = context.world;
      rows = sheetsFor(index.tiles, id, source);
    }
    const [origin, altitude] = index.graces?.[context.grace] ?? [];
    const scene = context.scene ?? origin;
    // A manual preview keeps the route intact until the player chooses another step.
    // 查看入口另一侧时保留行程，选择新步骤后恢复跟随。
    const here = preview ??
      {...context, scene, height: context.height ?? (!context.frame && scene === origin ? altitude : undefined)};
    const sheet = localSheet(rows, here, center);
    const indoor = sheet?.kind === 'scene';
    const w = width / scale, h = height / scale;
    const left = -x / scale, top = -y / scale, right = left + w, bottom = top + h;
    const bounds = [left - .1 * w, top - .1 * h, right + .1 * w, bottom + .1 * h];
    const nearby = visibleSheets(rows, bounds, center, sheet, here.scene);
    if (!nearby.length) return hide();
    const opacity = fadeAt(native);
    const fields = nearby.filter(t => t.kind !== 'scene');
    // A marker is directional. Show only the face on the side the player is exploring.
    // 门形标记具有方向，只显示玩家正在查看的这一侧。
    const primary = sheet ? [sheet] : fields.length ? fields : nearby;
    const options = heightOptions(here, sheet, primary.slice(0, 4), index.interval);
    const selected = options.find(o => o.id === choice) ?? options[0];
    const pins = primary.flatMap(t => doors.get(t.id) ?? []);
    const tiles = cache.visible(nearby, opacity === 0);
    const ready = tiles.length > 0;
    const windows = doorwayView(tiles, pins, bounds, selected);
    const cool = tool.update(options, selected.id, nearby.some(t => t.kind === 'scene'), scale,
      opacity > .12 && ready, !indoor && plate?.tinted);
    const foreground = indoor && (preview || here.anchor || choice != null) && tiles.includes(sheet) ? sheet.id : undefined;
    const markers = opacity > .35 ? pins : [];
    const {low, high} = selected;
    const floor = foreground ? selected.floor : undefined;
    const slope = foreground ? selected.slope : undefined;
    scope = [id, source, sheet?.id, foreground, indoor && cool, selected.id, low, high, floor, slope].join(':');
    // The next frame must still be rendered even when the old view can bridge the wait.
    // 暂留旧图时照常请求新图，绘制完成后原位接替。
    const ratio = Math.min(density, Math.sqrt(4200000 / (width * height * 1.44)));
    const resolution = scale * ratio;
    const covered = covers(plate, {left, top, right, bottom, scale: resolution});
    const automatic = choice == null;
    const crossing = covered && !surface.hidden && automatic && plate.automatic &&
      plate.source === source && plate.cool === cool && crossesDoorway(plate.windows, windows, center);
    surface.hidden = !opacity || (plate?.scope !== scope && !crossing);
    if (!surface.hidden) {
      surface.style.transform = 'translate(' + (x + plate.left * scale) + 'px,' + (y + plate.top * scale) +
        'px) scale(' + scale / plate.scale + ')';
      if (opacity !== lastFade) {
        surface.style.transition = '';
        surface.style.setProperty('--erm-fade', opacity);
        lastFade = opacity;
      }
      root.dataset.relief = plate.indoor && plate.cool ? 'survey' : 'paper';
      if (plate.foreground) root.dataset.scene = plate.foreground;
      else delete root.dataset.scene;
      if (plate.floor != null) root.dataset.floor = String(plate.floor);
      else delete root.dataset.floor;
      if (plate.windows.length) root.dataset.doorways = String(plate.windows.length);
      else delete root.dataset.doorways;
    } else clearLayer();
    // A gesture lasts until its terrain catches up. Panning back cancels a redundant delivery.
    // 手势引起的重绘会持续到地形跟上视野。若已拖回原处，就忽略尚在绘制的旧图。
    const reusable = covered && plate.scope === scope && plate.cool === cool &&
      (moving || (tiles.length === plate.tiles.length && windows.length === plate.windows.length)) &&
      tiles.every(tile => plate.sheets.has(tile)) && windows.every(win => plate.links.has(win.link));
    if (!ready || opacity === 0 || reusable) {
      pending = undefined;
      return markers;
    }
    pending = {scope, moving: moving || (pending?.scope === scope && pending.moving)};
    const latest = {left: left - w * .1, top: top - h * .1, right: right + w * .1, bottom: bottom + h * .1,
      width: Math.ceil(width * ratio * 1.2), height: Math.ceil(height * ratio * 1.2),
      viewport: {left, top, width, height, scale},
      scale: resolution, tiles, windows, cool, indoor, foreground, low, high, floor, slope, scope, source, automatic,
      localRaster: pending.moving || nearby.length > 60};
    const age = performance.now() - lastPaint;
    if (plate?.scope !== scope || age > 100 || tiles.length === nearby.length) cache.draw(latest);
    else if (!debounce) debounce = setTimeout(() => { debounce = 0; paint(); }, 100);
    return markers;
  }
  return {
    update, destroy, placeRuler: tool.placeRuler,
    preview(target) {
      preview = target;
      choice = undefined;
      paint();
    },
    focus(next) {
      if (preview) { preview = undefined; choice = undefined; }
      if (next.scene !== context.scene || next.grace !== context.grace || next.part !== context.part || next.height !== context.height ||
          next.anchor !== context.anchor || next.world !== context.world) choice = undefined;
      context = next;
      paint();
    },
    bookmark() {
      const saved = context, option = choice, manual = preview;
      return () => { context = saved; choice = option; preview = manual; };
    },
  };
}

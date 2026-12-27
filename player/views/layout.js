export function bindPanel(map, session) {
  const panel = document.getElementById('panel');
  const handle = document.getElementById('handle');
  const resume = document.getElementById('resume');
  const search = document.getElementById('search');
  const atlas = document.getElementById('map');
  const page = document.getElementById('page');
  const expand = handle.querySelector('[data-action="expand"]');
  const surface = panel.parentNode;
  const viewport = window.visualViewport;
  let previous;
  let fromList;

  const bottomPanel = () => panel.offsetWidth === surface.clientWidth;

  function visibleHeight() {
    const height = viewport?.scale === 1 ? Math.min(innerHeight, viewport.height) : innerHeight;
    document.body.style.setProperty('--surface-height', height + 'px');
    document.body.toggleAttribute('data-keyboard', innerHeight - height > 90);
  }
  visibleHeight();
  viewport?.addEventListener('resize', visibleHeight);
  window.addEventListener('resize', visibleHeight);

  function insets() {
    const bottom = bottomPanel();
    map.setInsets({
      left: panel.hidden || bottom ? 0 : panel.offsetLeft + panel.offsetWidth,
      bottom: !panel.hidden && bottom ? panel.offsetHeight : 0,
      top: document.getElementById('layers').offsetHeight ? 72 : 58,
    });
  }
  const watch = new ResizeObserver(insets);
  watch.observe(panel);
  watch.observe(surface);

  function layout(state) {
    const active = document.activeElement;
    if (active !== page && page.contains(active) && active.matches(':focus-visible')) page.focus({preventScroll: true});
    panel.dataset.state = state;
    panel.hidden = state === 'closed';
    resume.hidden = !panel.hidden;
    expand.setAttribute('aria-label', state === 'reading' ? '缩为摘要' : '展开详情');
    expand.setAttribute('aria-expanded', String(state === 'reading'));
    expand.textContent = state === 'reading' ? '⌄' : '⌃';
    panel.style.height = '';
    insets();
  }
  function change(state) {
    const closed = panel.hidden;
    if (state === 'closed') previous = page.contains(document.activeElement) ? document.activeElement : null;
    session.remember({panel: state});
    layout(state);
    if (panel.hidden) resume.focus({preventScroll: true});
    else if (closed) (previous?.isConnected ? previous : page).focus({preventScroll: true});
  }

  function toggle() {
    change(!panel.hidden && bottomPanel() && panel.dataset.state === 'reading' ? 'summary' : 'reading');
  }

  search.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' || event.isComposing || panel.hidden) return;
    const candidate = page.querySelector('[data-action="item"]');
    if (!candidate) return;
    event.preventDefault();
    candidate.focus();
  });
  // Let a keyboard user move from a candidate to its pin and return to the same row.
  // 键盘用户可从候选行进入对应标记，再回到刚才的行。
  atlas.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !fromList?.isConnected || panel.hidden) return;
    fromList.focus();
    fromList = null;
    event.preventDefault();
  });
  panel.addEventListener('keydown', event => {
    const candidate = event.target.closest('[data-action="preview"],[data-action="origin"]');
    if (candidate && event.key === 'ArrowRight' && !event.isComposing) {
      const id = (candidate.dataset.action === 'preview' ? 'site:' : '') + candidate.dataset.id;
      if (map.focusPin(id)) {
        event.preventDefault();
        fromList = candidate;
      }
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
        event.target.matches('input,select,textarea')) return;
    event.preventDefault();
    const layer = event.target.closest('details[open]');
    if (!layer) return change('closed');
    layer.open = false;
    layer.querySelector('summary')?.focus();
  });

  let drag;
  handle.addEventListener('pointerdown', event => {
    if (drag || !bottomPanel() || event.button || event.target.closest('button')) return;
    drag = {pointer: event.pointerId, y: event.clientY, height: panel.offsetHeight};
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId) return;
    const ratio = (drag.y - event.clientY + drag.height) / panel.parentNode.clientHeight;
    panel.style.height = Math.min(90, Math.max(10, ratio * 100)) + '%';
  });
  handle.addEventListener('pointercancel', event => {
    if (drag?.pointer !== event.pointerId) return;
    drag = null;
    layout(panel.dataset.state);
  });
  handle.addEventListener('lostpointercapture', event => {
    if (drag?.pointer !== event.pointerId) return;
    drag = null;
    if (!bottomPanel()) return layout(panel.dataset.state);
    const ratio = panel.offsetHeight / panel.parentNode.clientHeight;
    change(ratio < .19 ? 'closed' : ratio < .48 ? 'summary' : 'reading');
  });
  return {layout, change, toggle};
}

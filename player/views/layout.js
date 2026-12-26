export function bindPanel(map, session) {
  const panel = document.getElementById('panel');
  const handle = document.getElementById('handle');
  const resume = document.getElementById('resume');
  const screen = matchMedia('(orientation: portrait), (max-width: 720px)');

  function insets() {
    const bottom = screen.matches && innerHeight > 470;
    map.setInsets({
      left: panel.hidden || bottom ? 0 : panel.offsetLeft + panel.offsetWidth,
      bottom: !panel.hidden && bottom ? panel.offsetHeight : 0,
      top: 59,
    });
  }
  const watch = new ResizeObserver(insets);
  watch.observe(panel);
  screen.addEventListener('change', insets);

  function layout(state) {
    panel.dataset.state = state;
    panel.hidden = state === 'closed';
    resume.hidden = !panel.hidden;
    panel.style.height = '';
    insets();
  }
  function change(state) {
    session.remember({panel: state});
    layout(state);
  }
  let drag;
  handle.addEventListener('pointerdown', event => {
    if (!screen.matches || innerHeight <= 470 || event.target.closest('button')) return;
    drag = {y: event.clientY, height: panel.offsetHeight};
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (!drag) return;
    const ratio = (drag.y - event.clientY + drag.height) / panel.parentNode.clientHeight;
    panel.style.height = Math.min(90, Math.max(10, ratio * 100)) + '%';
  });
  handle.addEventListener('lostpointercapture', () => {
    if (!drag) return;
    drag = null;
    const ratio = panel.offsetHeight / panel.parentNode.clientHeight;
    change(ratio < .19 ? 'closed' : ratio < .48 ? 'summary' : 'reading');
  });
  return {layout, change};
}

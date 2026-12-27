// Keep a step tied to its forward trace and landing, even if the text or the approach changes.
// 以正向路线和落脚点标识步骤，修改文案或接入前段不会改变原来的位置。
export function anchor(route, part, point, coordinates) {
  return JSON.stringify([route, part, point, ...coordinates]);
}

// Old guides stored the step on screen. Only an explicit arrival promotes it to a completed step.
// 旧攻略保存的是屏幕上的步骤。玩家确认到达后才把它记成已走过的地标。
const pending = 'pending/';
export const pendingAnchor = value => pending + value;
export const anchorValue = value => typeof value === 'string' && value.startsWith(pending)
  ? value.slice(pending.length) : value;

export function validAnchor(value) {
  if (value === null || value === false) return true;
  try {
    value = anchorValue(value);
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 6 || JSON.stringify(parsed) !== value) return false;
    const [route, part, point, ...coordinates] = parsed;
    return typeof route === 'string' && /^(?:walk-|grace-)[a-z0-9_-]+$/.test(route) &&
      [part, point].every(n => Number.isSafeInteger(n) && n >= 0) && coordinates.every(Number.isFinite);
  } catch {
    return false;
  }
}

export function landmarks(steps) {
  return steps.flatMap((s, i) => {
    const next = steps[i + 1];
    // Only use named decisions in the guide. A sharp bend may have no junction at all.
    // 只采用指引中明确标出的岔路和入口。急转弯处未必有支路。
    const named = /岔路|岔口|分叉|山脚|入口|桥头|封印石堆|崖下气流/u.test(s.label) &&
      steps[i - 1]?.label !== s.label && !next?.crossing;
    return s.anchor && (s.crossing || !next || next.routeId !== s.routeId || named) ? [i] : [];
  });
}

export function guidance(steps, previous, frequency) {
  const keys = landmarks(steps);
  if (anchorValue(previous) !== previous) {
    const next = steps.findIndex(step => step.anchor === anchorValue(previous));
    if (next >= 0) return {keys, last: -1, next, frequency, resuming: true};
  }
  const last = previous ? steps.findIndex(s => s.anchor === previous) : -1;
  const each = frequency === 'each';
  const upcoming = each ? steps.findIndex((s, i) => i > last && s.anchor) : keys.find(i => i > last);
  const next = upcoming >= 0 ? upcoming : keys.at(-1);
  return {keys, last, next, frequency};
}

// Draw measured heights on either side of a change. No interpolated line crosses a gap.
// 只标出换层两侧的实测高度，断口之间不画插值线。
export function profile(steps, active) {
  const end = [active, active + 1, active - 1].find(i => steps[i]?.crossing && steps[i + 1]);
  if (end == null) return;
  const before = steps[end], after = steps[end + 1];
  if (!before.anchor || !after.anchor || before.routeId !== after.routeId) return;
  const dy = before.rise ?? (after.height - before.height);
  const lower = Math.abs(dy) < .05 ? null : dy > 0 ? end : end + 1;
  const view = document.createElement('details');
  view.className = 'profile';
  const caption = document.createElement('summary');
  caption.textContent = Math.abs(dy) < .05 ? '通行位置 · 两端同高' :
    '换层位置 · ' + (dy < 0 ? '下行 ' : '上行 ') + Math.abs(dy).toFixed(1) + ' 米';
  view.append(caption);
  for (const i of [end, end + 1]) {
    const point = document.createElement('button');
    point.type = 'button';
    point.dataset.action = 'step';
    point.dataset.id = i;
    point.setAttribute('aria-current', String(active === i));
    point.style.setProperty('--height', (i === lower ? 34 : 0) + 'px');
    point.textContent = [i + 1, steps[i].level, steps[i].label || steps[i].title].filter(Boolean).join(' · ');
    view.append(point);
  }
  return {end, view};
}

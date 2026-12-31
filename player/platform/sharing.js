import {passagePrompt} from './passages.js';
import {gateLabels, encodeShare, restoreShare, travelBlock, gateFor} from '../../core/dist/journey/index.js';

export function sharePayload(journey, mode, routes) {
  if (routes.audience !== 'public') return null;
  try {
    return encodeShare(journey, mode, routes);
  } catch (error) {
    if (error.code === 'invalid' && error.message === 'share.length') return null;
    throw error;
  }
}

// Resolve the original references before assessing the visitor's own conditions.
// 先还原原路的有序引用，再按来访者自己的进度核对条件。
export function openShare(text, routes, graph, facts) {
  return restoreShare(text, routes, (path, target) => {
    const blockers = [];
    const destination = routes.destination(target);
    if (destination?.unverifiedApproach)
      blockers.push('这段来路尚未核实。请先按当地攻略确认能否到达。');
    if (destination?.requiresPortal)
      blockers.push('途中需要使用传送门。抵达后请核对落脚处。');
    const seals = new Map(gateLabels());
    for (const {kind, from, to, ref} of path.sections) {
      if (kind === 'travel' && travelBlock(graph.rules, facts, from.nodeId, to.nodeId))
        blockers.push('请核对传送条件 · 从「' + from.name + '」到「' + to.name + '」。');
      const required = graph.requirements(ref.routeId);
      for (const key of required.gates) {
        if (!facts.fulfilled.has(key)) blockers.push(passagePrompt({id: key, label: seals.get(key)}).reminder);
      }
      if (required.terrain) blockers.push('原路采用陨石坑' + (required.terrain === 'intact' ? '出现前' : '出现后') + '的地形。');
      if (ref.sectionId === 'approach' && graph.direct(from.nodeId, to.nodeId)?.state === 'terrain')
        blockers.push('请核对「' + from.name + '」附近的陨石坑地形。');
    }
    return {reachable: blockers.length ? null : true, claimable: null,
      reasons: blockers.length ? blockers : ['抵达后请核对领取条件。']};
  });
}

export function previewReasons(restored, parts, opened) {
  const reasons = restored.state === 'preview' ? [...restored.assessment.reasons] : [];
  for (const {trace} of parts) {
    for (const gap of trace?.receipt.gaps ?? []) {
      const gate = gateFor(gap);
      if (gate && !opened.has(gate.id)) reasons.push('请核对' + gate.label + '是否已打开。');
    }
  }
  return [...new Set(reasons)];
}

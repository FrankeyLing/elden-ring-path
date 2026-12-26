import {isDigest} from '../release/index.js';
import {
  assessment, check, exact, JourneyError, label, readReferences, resolvePath, targetOf,
  type Assessment, type JourneyCatalog, type Mode, type Path, type SectionRef, type Target,
} from './contract.js';
import type {Journey} from './answers.js';

const format = 'journey-share@1';
const maxLength = 65536;
type Share = Readonly<{
  format: typeof format;
  manifest: string;
  target: Target;
  origin: string;
  mode: Mode;
  refs: readonly SectionRef[];
}>;

function parse(text: string): Share {
  check(typeof text === 'string' && text.length <= maxLength, 'share.length');
  let value: Share;
  try {
    value = JSON.parse(text);
  } catch {
    throw new JourneyError('invalid', 'share');
  }
  exact(value, ['format', 'manifest', 'target', 'origin', 'mode', 'refs'], 'share');
  const {manifest, mode, origin} = value;
  check(value.format === format && isDigest(manifest), 'share.version');
  check(['local', 'walk', 'travel'].includes(mode) && label(origin), 'share.mode/origin');
  return {format, manifest, mode, origin, target: targetOf(value.target), refs: readReferences(value.refs, mode)};
}

function publicOnly(catalog: JourneyCatalog): void {
  if (catalog.audience !== 'public') throw new JourneyError('restricted', 'share.audience');
}

// Assemble the public fields explicitly. Never serialize a query or the sender's rule assessment.
// 逐项写出公开字段，查询上下文和分享者的通行判断不会进入链接。
export function encodeShare(journey: Journey, mode: Mode, catalog: JourneyCatalog): string {
  publicOnly(catalog);
  const {manifest} = journey.query.version;
  if (manifest !== catalog.version.manifest) throw new JourneyError('stale', 'share.manifest');
  const target = targetOf(journey.query.target);
  const destination = catalog.destination(target);
  if (!destination) throw new JourneyError('target', 'share.target');
  const answer = journey.answers[mode];
  check(answer?.state === 'available', 'share.mode');
  const origin = journey.query.origin ?? destination.localOrigin;
  const refs = readReferences(answer.path.sections.map(s => s.ref), mode);
  resolvePath(catalog, target, destination, mode, origin, refs);
  const payload: Share = {format, manifest, target, origin, mode, refs};
  const text = JSON.stringify(payload);
  check(text.length <= maxLength, 'share.length');
  return text;
}

export function restoreShare(text: string, catalog: JourneyCatalog, assess: (path: Path, target: Target) => Assessment) {
  publicOnly(catalog);
  const {manifest, target, mode, origin, refs} = parse(text);
  const destination = catalog.destination(target);
  // A local guide encodes the pickup's own starting grace, not a departure chosen by the sender.
  // 当地攻略写入的是取物路线自带的赐福，分享者没有另选起点。
  const requestedOrigin = mode === 'local' ? undefined : origin;
  if (!destination) return {state: 'choose-target', requested: target, requestedOrigin} as const;
  if (manifest !== catalog.version.manifest) return {state: 'unavailable', target, requestedOrigin} as const;
  const original = resolvePath(catalog, target, destination, mode, origin, refs);
  const local = assessment(assess(original, target));
  return {state: local.reachable === true ? 'ready' : 'preview', target, original, assessment: local} as const;
}

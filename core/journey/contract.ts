import type {Progress} from '../progress/index.js';
import {isDigest, type Edition, type OpenEdition} from '../release/index.js';

export type Target = Readonly<{itemId: string; siteId: string; sourceId: string; claimId: string}>;
export type Mode = 'local' | 'walk' | 'travel';
export type JourneyQuery = Readonly<{
  version: OpenEdition['version'];
  sequence: number;
  revision: Progress['revision'];
  preference: string;
  target: Target;
  origin: string | null;
}>;
export type SectionRef = Readonly<{routeId: string; sectionId: string; direction: 'forward' | 'reverse'}>;
type Position = Readonly<{nodeId: string; layer: string}>;
export type Destination = Readonly<{localOrigin: string; endpoint: Position; requiresPortal?: boolean; unverifiedApproach?: boolean}>;
export type Section = Readonly<{
  from: Position;
  to: Position;
  kind: 'walk' | 'transition' | 'travel';
  walkingMeters: number;
  landmark: string;
  action: string;
  warnings: readonly string[];
  conditions: readonly string[];
}>;
export type JourneyCatalog = Readonly<{
  version: JourneyQuery['version'];
  audience: Edition['audience'];
  destination: (target: Target) => Destination | undefined;
  section: (ref: SectionRef, target: Target) => Section | undefined;
}>;

export class JourneyError extends Error {
  constructor(readonly code: 'invalid' | 'stale' | 'target' | 'restricted', field: string) {
    super(field);
    this.name = 'JourneyError';
  }
}

export function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new JourneyError('invalid', field);
}

export function label(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 2048 && !/[\x00-\x1f]/.test(value);
}

export function strings(values: readonly string[], field: string): readonly string[] {
  check(Array.isArray(values) && Array.from(values).every(label), field);
  return Object.freeze([...values]);
}

const targetKeys = ['itemId', 'siteId', 'sourceId', 'claimId'] as const;
const versionKeys = ['manifest', 'snapshotId', 'rulesVersion', 'programVersion', 'toolVersion'] as const;

export function exact(value: unknown, keys: readonly string[], field: string): void {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), field);
}

export function targetOf(target: Target): Target {
  exact(target, targetKeys, 'target');
  for (const key of targetKeys) check(label(target[key]), 'target.' + key);
  return Object.freeze({...target});
}

export function sameTarget(target: Target, result: Target) {
  if (targetKeys.some(key => result?.[key] !== target[key])) throw new JourneyError('target', 'target');
}

export function createJourneyQuery(query: JourneyQuery): JourneyQuery {
  const {version, sequence, revision, preference, target, origin} = query;
  check(isDigest(version?.manifest) && isDigest(version.snapshotId) &&
    versionKeys.every(key => label(version[key])), 'version');
  check(Number.isSafeInteger(sequence) && sequence >= 0, 'sequence');
  check(revision === null || label(revision), 'revision');
  check(label(preference), 'preference');
  check(origin === null || label(origin), 'origin');
  return Object.freeze({version: Object.freeze({...version}), sequence, revision, preference,
    target: targetOf(target), origin});
}

export function sameQuery(expected: JourneyQuery, result: JourneyQuery, version = expected.version) {
  for (const key of versionKeys) {
    if (expected.version[key] !== result?.version?.[key] || version[key] !== expected.version[key])
      throw new JourneyError('stale', 'version.' + key);
  }
  for (const key of ['sequence', 'revision', 'preference', 'origin'] as const) {
    if (expected[key] !== result[key]) throw new JourneyError('stale', key);
  }
  sameTarget(expected.target, result.target);
}

function samePosition(a: Position, b: Position) {
  return a.nodeId === b.nodeId && a.layer === b.layer;
}

function readReference(ref: SectionRef, field: string): SectionRef {
  exact(ref, ['routeId', 'sectionId', 'direction'], field);
  check(label(ref.routeId) && label(ref.sectionId) &&
    (ref.direction === 'forward' || ref.direction === 'reverse'), field);
  return Object.freeze({...ref});
}

export function readReferences(refs: readonly SectionRef[], mode: Mode): readonly SectionRef[] {
  check(Array.isArray(refs) && refs.length && refs.length <= 4096, mode + '.refs');
  return Array.from(refs, (ref, index) => readReference(ref, mode + '.refs[' + index + ']'));
}

// Both live plans and shared previews must resolve the same ordered, directed sections.
// 当前行程和原路预览都按相同顺序核对每个有方向的路段。
export function resolvePath(catalog: JourneyCatalog, target: Target, destination: Destination, mode: Mode,
                            origin: string, refs: readonly SectionRef[]) {
  check(label(origin) && (mode !== 'local' || origin === destination.localOrigin), 'origin');
  check(mode !== 'walk' || !destination.requiresPortal, 'walk.waygate');
  check(mode !== 'walk' || !destination.unverifiedApproach, 'walk.missing-approach');
  let previous: Position | undefined;
  let walkingMeters = 0;
  let transfers = 0;
  const sections = refs.map((ref, index) => {
    const field = mode + '.refs[' + index + ']';
    const part = catalog.section(ref, target);
    check(part, field + '.direction');
    const {from, to, kind, action, landmark} = part;
    check(label(from?.nodeId) && label(to?.nodeId) && label(from.layer) && label(to.layer), field + '.position');
    check(previous ? samePosition(previous, from) : from.nodeId === origin, field + '.junction');
    check(kind === 'transition' || kind === 'travel' ||
      (kind === 'walk' && from.layer === to.layer), field + '.layer');
    if (kind === 'travel') {
      check(from.nodeId !== to.nodeId && part.walkingMeters === 0, field + '.travel');
      transfers++;
    }
    check(Number.isFinite(part.walkingMeters) && part.walkingMeters >= 0, field + '.walkingMeters');
    walkingMeters += part.walkingMeters;
    check(label(landmark) && label(action), field + '.landmark/action');
    previous = to;
    return Object.freeze({ref, kind, from: Object.freeze({...from}), to: Object.freeze({...to}),
      walkingMeters: part.walkingMeters, action, landmark, warnings: strings(part.warnings, field + '.warnings'),
      conditions: strings(part.conditions, field + '.conditions')});
  });
  check(Number.isFinite(walkingMeters), mode + '.walkingMeters');
  check((mode === 'travel') === (transfers > 0), mode + '.transfers');
  if (!samePosition(sections.at(-1)!.to, destination.endpoint)) throw new JourneyError('target', mode + '.endpoint');
  return Object.freeze({mode, origin, walkingMeters, transfers, sections: Object.freeze(sections)});
}

export type Path = ReturnType<typeof resolvePath>;
export type Assessment = Readonly<{
  reachable: boolean | null;
  claimable: boolean | null;
  reasons: readonly string[];
}>;

export function assessment(value: Assessment): Assessment {
  check(value, 'assessment');
  const {reachable, claimable, reasons} = value;
  check([true, false, null].includes(reachable) && [true, false, null].includes(claimable), 'assessment');
  const checked = strings(reasons, 'assessment.reasons');
  check((reachable === true && claimable === true) || checked.length, 'assessment.reasons');
  return Object.freeze({reachable, claimable, reasons: checked});
}

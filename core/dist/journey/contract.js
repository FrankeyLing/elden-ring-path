import { isDigest } from '../release/index.js';
export class JourneyError extends Error {
    code;
    constructor(code, field) {
        super(field);
        this.code = code;
        this.name = 'JourneyError';
    }
}
export function check(ok, field) {
    if (!ok)
        throw new JourneyError('invalid', field);
}
export function label(value) {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 2048 && !/[\x00-\x1f]/.test(value);
}
export function strings(values, field) {
    check(Array.isArray(values) && Array.from(values).every(label), field);
    return Object.freeze([...values]);
}
const targetKeys = ['itemId', 'siteId', 'sourceId', 'claimId'];
const versionKeys = ['manifest', 'snapshotId', 'rulesVersion', 'programVersion', 'toolVersion'];
export function exact(value, keys, field) {
    check(value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), field);
}
export function targetOf(target) {
    exact(target, targetKeys, 'target');
    for (const key of targetKeys)
        check(label(target[key]), 'target.' + key);
    return Object.freeze({ ...target });
}
export function sameTarget(target, result) {
    if (targetKeys.some(key => result?.[key] !== target[key]))
        throw new JourneyError('target', 'target');
}
export function createJourneyQuery(query) {
    const { version, sequence, revision, preference, target, origin } = query;
    check(isDigest(version?.manifest) && isDigest(version.snapshotId) &&
        versionKeys.every(key => label(version[key])), 'version');
    check(Number.isSafeInteger(sequence) && sequence >= 0, 'sequence');
    check(revision === null || label(revision), 'revision');
    check(label(preference), 'preference');
    check(origin === null || label(origin), 'origin');
    return Object.freeze({ version: Object.freeze({ ...version }), sequence, revision, preference,
        target: targetOf(target), origin });
}
export function sameQuery(expected, result, version = expected.version) {
    for (const key of versionKeys) {
        if (expected.version[key] !== result?.version?.[key] || version[key] !== expected.version[key])
            throw new JourneyError('stale', 'version.' + key);
    }
    for (const key of ['sequence', 'revision', 'preference', 'origin']) {
        if (expected[key] !== result[key])
            throw new JourneyError('stale', key);
    }
    sameTarget(expected.target, result.target);
}
function samePosition(a, b) {
    return a.nodeId === b.nodeId && a.layer === b.layer;
}
function readReference(ref, field) {
    exact(ref, ['routeId', 'sectionId', 'direction'], field);
    check(label(ref.routeId) && label(ref.sectionId) &&
        (ref.direction === 'forward' || ref.direction === 'reverse'), field);
    return Object.freeze({ ...ref });
}
export function readReferences(refs, mode) {
    check(Array.isArray(refs) && refs.length && refs.length <= 4096, mode + '.refs');
    return Array.from(refs, (ref, index) => readReference(ref, mode + '.refs[' + index + ']'));
}
// Both live plans and shared previews must resolve the same ordered, directed sections.
// 当前行程和原路预览都按相同顺序核对每个有方向的路段。
export function resolvePath(catalog, target, destination, mode, origin, refs) {
    check(label(origin) && (mode !== 'local' || origin === destination.localOrigin), 'origin');
    check(mode !== 'walk' || !destination.requiresPortal, 'walk.waygate');
    check(mode !== 'walk' || !destination.unverifiedApproach, 'walk.missing-approach');
    let previous;
    let walkingMeters = 0;
    let transfers = 0;
    const sections = refs.map((ref, index) => {
        const field = mode + '.refs[' + index + ']';
        const part = catalog.section(ref, target);
        check(part, field + '.direction');
        const { from, to, kind, action, landmark } = part;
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
        return Object.freeze({ ref, kind, from: Object.freeze({ ...from }), to: Object.freeze({ ...to }),
            walkingMeters: part.walkingMeters, action, landmark, warnings: strings(part.warnings, field + '.warnings'),
            conditions: strings(part.conditions, field + '.conditions') });
    });
    check(Number.isFinite(walkingMeters), mode + '.walkingMeters');
    check((mode === 'travel') === (transfers > 0), mode + '.transfers');
    if (!samePosition(sections.at(-1).to, destination.endpoint))
        throw new JourneyError('target', mode + '.endpoint');
    return Object.freeze({ mode, origin, walkingMeters, transfers, sections: Object.freeze(sections) });
}
export function assessment(value) {
    check(value, 'assessment');
    const { reachable, claimable, reasons } = value;
    check([true, false, null].includes(reachable) && [true, false, null].includes(claimable), 'assessment');
    const checked = strings(reasons, 'assessment.reasons');
    check((reachable === true && claimable === true) || checked.length, 'assessment.reasons');
    return Object.freeze({ reachable, claimable, reasons: checked });
}

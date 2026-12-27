import { append, check, finish, identifier, keyOf, validate, verifyStamp, } from './model.js';
import { object, parseFile } from './file.js';
function isJourney(value) {
    if (!value || typeof value !== 'object')
        return false;
    const { ver, step, owned, completed } = value;
    return identifier(ver) && typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 &&
        Array.isArray(owned) && owned.every(identifier) && typeof completed === 'boolean';
}
// A canonical pickup slot outranks aliases, which outrank the old walk's checklist.
// 共享领取记录优先于旧地点记录，旧地点记录又优先于旧路线的完成状态。
export function migrateLegacy(progress, raw, stamp, map, accepts) {
    const review = [];
    if (progress.legacyVersion !== null)
        return { transaction: { before: progress, after: progress, changes: [] }, review, alreadyMigrated: true };
    verifyStamp(progress, stamp);
    check(progress.revision === null, 'Migrate into a new profile before merging');
    const file = object(parseFile(raw), ['format', 'version', 'records']);
    check(file.format === 'player-recovery@1' && identifier(file.version) && file.version === map.version &&
        Array.isArray(file.records), 'Missing legacy mapping or unsupported backup');
    const seen = new Set();
    const candidates = new Map();
    function add(original, target, value, priority) {
        const mark = { kind: target.kind, id: target.id, value };
        const key = keyOf(mark);
        const list = candidates.get(key) ?? [];
        list.push({ ...original, mark, priority });
        candidates.set(key, list);
    }
    function reward(original, target, obtained, priority) {
        const value = obtained && target.kind === 'mausoleum' ? target.remembranceId : obtained;
        add(original, target, value, priority);
    }
    for (const pair of file.records) {
        check(Array.isArray(pair) && pair.length === 2 && identifier(pair[0]) && !seen.has(pair[0]), 'Invalid legacy key');
        const [key, value] = pair;
        const original = { key, value };
        seen.add(key);
        if (key.startsWith('obtained:') || key.startsWith('grace:')) {
            check(key.split(':')[1] === file.version && typeof value === 'boolean', 'Invalid legacy record');
            const targets = map.rewards(key);
            if (targets.length !== 1)
                review.push({ ...original, reason: 'Missing or ambiguous reward' });
            else
                reward(original, targets[0], value, key.includes(':pickup:') ? 3 : value ? 2 : 1);
            continue;
        }
        if (!key.startsWith('journey-v1:')) {
            review.push({ ...original, reason: 'Outside cycle progress' });
            continue;
        }
        check(isJourney(value) && value.ver.startsWith(file.version + ':'), 'Invalid legacy journey');
        const route = map.journey(key.slice('journey-v1:'.length), value.ver);
        if (!route) {
            review.push({ ...original, reason: 'Unknown journey' });
            continue;
        }
        const owned = value.completed ? route.members.keys() : value.owned;
        for (const item of owned) {
            const target = route.members.get(item);
            if (target)
                reward(original, target, true, 0);
            else
                review.push({ ...original, reason: 'Unknown set member ' + item });
        }
        // A step number may move. Check its exact ground point and action before changing editions.
        // 路线重排后步数会变，迁移时须先核对地面位置和动作。
        const matches = route.markers.filter(marker => marker.mark === value.mark && marker.contact === value.contact);
        const match = matches[0];
        if (matches.length !== 1 || !match || !identifier(match.layer) || !identifier(match.direction) ||
            match.layer !== match.destination.layer || match.direction !== match.destination.direction) {
            review.push({ ...original, reason: 'Unverified landmark, layer or direction' });
            continue;
        }
        add(original, { kind: 'journey', id: match.destination.journeyId }, match.destination.landmarkId, 0);
    }
    const rows = [];
    for (const list of candidates.values()) {
        const highest = list.reduce((max, entry) => Math.max(max, entry.priority), 0);
        const best = list.filter(entry => entry.priority === highest);
        const { mark } = best[0];
        if (best.some(entry => entry.mark.value !== mark.value) || !accepts(mark, progress.dataVersion)) {
            for (const { key, value } of best)
                review.push({ key, value, reason: 'Conflicting or withdrawn target' });
            continue;
        }
        validate(mark, progress.dataVersion, accepts);
        rows.push(append(mark, [], { op: stamp.operationId, source: 'legacy', parents: [], value: mark.value }));
    }
    return { transaction: finish(progress, stamp, rows, 'legacy', { legacyVersion: file.version }),
        review, alreadyMigrated: false };
}

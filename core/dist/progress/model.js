export const format = 'player-progress@1';
export const kinds = ['grace', 'mechanism', 'claim', 'todo', 'mausoleum', 'journey'];
export class ProgressError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
export function check(ok, message) {
    if (!ok)
        throw new ProgressError('invalid', message);
}
export function identifier(s) {
    return typeof s === 'string' && s.length > 0 && s.length <= 2048 && s.trim() === s && !/[\u0000-\u001f]/.test(s);
}
export function validate(mark, version, accepts) {
    const { kind, id, value } = mark;
    check(kinds.includes(kind) && identifier(id), 'Invalid progress target');
    const named = kind === 'mausoleum' || kind === 'journey';
    check(value === null || value === false || (named ? identifier(value) : value === true), 'Invalid progress value');
    check(accepts(mark, version), 'Target or value outside the active catalog');
}
export const keyOf = ({ kind, id }) => kind + ':' + id;
export const head = (row) => row.history[row.history.length - 1];
export const current = (row) => row ? head(row).value : null;
export function readProgress(progress, kind, id) {
    return current(progress.records[keyOf({ kind, id })]);
}
export function createProgress({ characterId, cycleId, dataVersion }) {
    check([characterId, cycleId, dataVersion].every(identifier), 'Missing character, cycle or data version');
    return Object.freeze({ characterId, cycleId, dataVersion, format, revision: null, legacyVersion: null,
        records: Object.freeze({}), undo: Object.freeze({}) });
}
export function verifyStamp(progress, stamp) {
    if (stamp.expectedRevision !== progress.revision)
        throw new ProgressError('stale', 'Reopen the preview');
    const op = stamp.operationId;
    check(identifier(op) && op !== progress.revision &&
        !Object.values(progress.records).some(row => row.history.some(event => event.op === op)) &&
        !Object.values(progress.undo).some(receipt => receipt.operationId === op), 'Duplicate or invalid operation');
}
export function append(target, history, event) {
    const frozen = Object.freeze({ ...event, parents: Object.freeze(event.parents) });
    return Object.freeze({ kind: target.kind, id: target.id, history: Object.freeze([...history, frozen]) });
}
// New and restored receipts must serialize in the same field order.
// 新建和读回的撤销记录必须按相同的字段顺序导出。
export function receipt(operationId, choice, entries) {
    return Object.freeze({ operationId, choice, entries: Object.freeze(entries) });
}
export function finish(before, stamp, rows, slot, options = {}) {
    if (!rows.length && !options.undoing && !options.legacyVersion)
        return { before, after: before, changes: [] };
    const records = { ...before.records };
    const undo = { ...before.undo };
    const changes = [];
    const entries = rows.map(row => {
        const key = keyOf(row);
        const old = records[key];
        if (current(old) !== current(row)) {
            changes.push({ kind: row.kind, id: row.id, before: current(old), after: current(row) });
        }
        records[key] = row;
        return Object.freeze({ key, before: old ? head(old).op : null, after: head(row).op,
            conflict: options.conflicts?.has(key) ?? false });
    });
    if (slot !== 'legacy' && slot !== 'draft') {
        if (options.undoing)
            delete undo[slot];
        else
            undo[slot] = receipt(stamp.operationId, options.choice ?? null, entries);
    }
    const after = Object.freeze({ ...before, revision: stamp.operationId,
        legacyVersion: options.legacyVersion ?? before.legacyVersion, records: Object.freeze(records), undo: Object.freeze(undo) });
    return { before, after, changes };
}

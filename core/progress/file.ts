import {
  check, createProgress, format, identifier, keyOf, ProgressError, receipt, validate,
  type Accepts, type Event, type Kind, type Mark, type Progress, type Receipt, type Row, type Slot,
} from './model.js';

export const maxProgressBytes = 64 * 1024 * 1024;
const encoder = new TextEncoder();

function checkSize(raw: string) {
  check(typeof raw === 'string' && raw.length <= maxProgressBytes &&
    encoder.encode(raw).length <= maxProgressBytes, 'Progress file exceeds byte limit');
}

export function parseFile(raw: string): unknown {
  checkSize(raw);
  try {
    return JSON.parse(raw);
  } catch {
    throw new ProgressError('invalid', 'Malformed progress file');
  }
}

export function object(raw: unknown, fields: string[]): Record<string, unknown> {
  check(raw && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).length === fields.length && fields.every(key => Object.hasOwn(raw, key)), 'Incorrect file fields');
  return raw as Record<string, unknown>;
}

export function encodeProgress(progress: Progress): string {
  const records = Object.keys(progress.records).sort().map(key => progress.records[key]);
  const raw = JSON.stringify({...progress, records});
  checkSize(raw);
  return raw;
}

type Remap = (mark: Mark, from: string, to: string) => Mark | null;

// Parents must precede children, and every branch must lead to the final event.
// 父记录必须排在子记录之前，每条分支最终都要汇入末条记录。
function readRow(raw: unknown, from: string, to: string, accepts: Accepts, remap?: Remap) {
  const {kind, id, history} = object(raw, ['kind', 'id', 'history']);
  check(Array.isArray(history) && history.length, 'Missing operation history');
  const byOp = new Map<string, Event>();
  const leaves = new Set<string>();
  const target = {kind: kind as Kind, id: id as string};
  let mapped: Mark | undefined;
  const events = history.map(item => {
    const {op, source, parents, value} = object(item, ['op', 'source', 'parents', 'value']);
    check(identifier(op) && !byOp.has(op), 'Repeated operation in one history');
    check(source === 'player' || source === 'legacy' || source === 'merge' || source === 'undo', 'Bad operation source');
    check(Array.isArray(parents) && parents.length <= 2 && new Set(parents).size === parents.length &&
      parents.every(parent => byOp.has(parent)), 'Missing or invalid parent');
    if (source === 'merge') {
      // Devices can independently merge the same two parents before their next exchange.
      // 两台设备可能在下一次交换文件前分别合并过相同的两条分支。
      check(parents.length === 2, 'Missing merge branch');
    } else if (source === 'undo') check(parents.length === 1, 'Missing undo parent');
    else check(value !== null && parents.length <= (source === 'legacy' ? 0 : 1), 'Invalid edit');
    const mark = {...target, value: value as Mark['value']};
    validate(mark, from, () => true);
    const match = from === to ? mark : remap?.(mark, from, to);
    check(match && (!mapped || keyOf(mapped) === keyOf(match)), 'Ambiguous target in updated catalog');
    check(match.kind === kind && (typeof value === 'string'
      ? typeof match.value === 'string' : match.value === value), 'Invalid version mapping');
    validate(match, to, accepts);
    mapped = match;
    if (source === 'merge')
      check(parents.some(parent => byOp.get(parent)!.value === match.value), 'Invalid merge selection');
    const event: Event = Object.freeze({op, source, parents: Object.freeze(parents), value: match.value});
    byOp.set(op, event);
    leaves.add(op);
    for (const parent of parents) leaves.delete(parent);
    return event;
  });
  check(mapped && leaves.size === 1, 'Unmerged operation history');
  const row: Row = Object.freeze({kind: mapped.kind, id: mapped.id, history: Object.freeze(events)});
  return {oldKey: keyOf(target), row, byOp};
}

function descendsFrom(events: Map<string, Event>, start: Event, ancestor: string): boolean {
  const visited = new Set<string>();
  const stack = [...start.parents];
  while (stack.length) {
    const op = stack.pop()!;
    if (op === ancestor) return true;
    if (visited.has(op)) continue;
    visited.add(op);
    stack.push(...events.get(op)!.parents);
  }
  return false;
}

function readReceipt(raw: unknown, slot: Slot, rows: Map<string, ReturnType<typeof readRow>>): Receipt {
  const {operationId, choice, entries} = object(raw, ['operationId', 'choice', 'entries']);
  check(identifier(operationId) && Array.isArray(entries) && entries.length &&
    (choice === null || choice === 'local' || choice === 'incoming'), 'Invalid undo receipt');
  const seen = new Set<string>();
  const changes = entries.map(item => {
    const {key, before, after, conflict} = object(item, ['key', 'before', 'after', 'conflict']);
    check(typeof key === 'string' && !seen.has(key) && identifier(after) &&
      (before === null || identifier(before)) && typeof conflict === 'boolean', 'Invalid undo reference');
    seen.add(key);
    const record = rows.get(key);
    const next = record?.byOp.get(after);
    check(record && next && before !== after && (!before || record.byOp.has(before)), 'Unknown undo event');
    if (slot !== 'import') {
      check((slot === 'graces') === (record.row.kind === 'grace') && !conflict &&
        next.source === 'player' && after === operationId &&
        (next.parents[0] ?? null) === before, 'Undo does not match the player edit');
    } else if (conflict) {
      check(next.source === 'merge' && after === operationId && before === next.parents[0] &&
        next.value === record.byOp.get(next.parents[choice === 'local' ? 0 : 1]!)!.value, 'Invalid conflict receipt');
    } else if (before !== null) {
      check(descendsFrom(record.byOp, next, before), 'Import refers to a different branch');
    }
    return Object.freeze({key: keyOf(record.row), before, after, conflict});
  });
  check(changes.some(entry => entry.conflict) === (choice !== null), 'Unexpected import choice');
  return receipt(operationId, choice, changes);
}

export function decodeProgress(raw: string, dataVersion: string, accepts: Accepts, remap?: Remap): Progress {
  const file = object(parseFile(raw), ['format', 'characterId', 'cycleId', 'dataVersion',
    'revision', 'legacyVersion', 'records', 'undo']);
  if (file.format !== format || (file.dataVersion !== dataVersion && !remap))
    throw new ProgressError('incompatible', 'Unsupported progress format or missing version mapping');
  const {characterId, cycleId, revision, legacyVersion, records, undo} = file;
  check(identifier(characterId) && identifier(cycleId) && identifier(file.dataVersion), 'Missing profile');
  check(Array.isArray(records) && (legacyVersion === null || identifier(legacyVersion)) &&
    (identifier(revision) || (revision === null && !records.length && legacyVersion === null)), 'Missing revision');
  const base = createProgress({characterId, cycleId, dataVersion});
  const rows = new Map<string, ReturnType<typeof readRow>>();
  const mapped: Record<string, Row> = {};
  for (const item of records) {
    const entry = readRow(item, file.dataVersion, dataVersion, accepts, remap);
    const key = keyOf(entry.row);
    check(!rows.has(entry.oldKey) && !mapped[key], 'Duplicate progress target');
    rows.set(entry.oldKey, entry);
    mapped[key] = entry.row;
  }
  check(undo && typeof undo === 'object' && !Array.isArray(undo), 'Invalid undo history');
  const receipts: Partial<Record<Slot, Receipt>> = {};
  for (const [slot, receipt] of Object.entries(undo)) {
    check(slot === 'graces' || slot === 'edit' || slot === 'import', 'Unknown undo category');
    receipts[slot] = readReceipt(receipt, slot, rows);
  }
  return Object.freeze({...base, revision, legacyVersion, records: Object.freeze(mapped), undo: Object.freeze(receipts)});
}

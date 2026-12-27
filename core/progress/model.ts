export const format = 'player-progress@1';
export const kinds = ['grace', 'mechanism', 'claim', 'todo', 'mausoleum', 'journey'] as const;
export type Kind = typeof kinds[number];
export type Scope = Readonly<{characterId: string; cycleId: string; dataVersion: string}>;
export type Target = Readonly<{kind: Kind; id: string}>;
export type Value = boolean | string | null;
export type Mark = Target & Readonly<{value: Value}>;
export type Accepts = (mark: Mark, dataVersion: string) => boolean;
export type Stamp = Readonly<{operationId: string; expectedRevision: string | null}>;
export type Slot = 'graces' | 'edit' | 'import';
export type Event = Readonly<{
  op: string;
  source: 'player' | 'merge' | 'undo' | 'legacy';
  parents: readonly string[];
  value: Value;
}>;
export type Row = Target & Readonly<{history: readonly Event[]}>;
export type UndoEntry = Readonly<{key: string; before: string | null; after: string; conflict: boolean}>;
export type Receipt = Readonly<{
  operationId: string;
  choice: 'local' | 'incoming' | null;
  entries: readonly UndoEntry[];
}>;
export type Progress = Scope & Readonly<{
  format: typeof format;
  revision: string | null;
  records: Readonly<Record<string, Row>>;
  undo: Readonly<Partial<Record<Slot, Receipt>>>;
  legacyVersion: string | null;
}>;
export type Change = Target & Readonly<{before: Value; after: Value}>;
export type Transaction = Readonly<{before: Progress; after: Progress; changes: readonly Change[]}>;

export class ProgressError extends Error {
  constructor(readonly code: 'invalid' | 'incompatible' | 'stale' | 'occupied' | 'choice' | 'separate',
              message: string) {
    super(message);
  }
}

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ProgressError('invalid', message);
}

export function identifier(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= 2048 && s.trim() === s && !/[\u0000-\u001f]/.test(s);
}

export function validate(mark: Mark, version: string, accepts: Accepts): void {
  const {kind, id, value} = mark;
  check(kinds.includes(kind) && identifier(id), 'Invalid progress target');
  const named = kind === 'mausoleum' || kind === 'journey';
  check(value === null || value === false || (named ? identifier(value) : value === true), 'Invalid progress value');
  check(accepts(mark, version), 'Target or value outside the active catalog');
}

export const keyOf = ({kind, id}: Target): string => kind + ':' + id;
export const head = (row: Row): Event => row.history[row.history.length - 1]!;
export const current = (row?: Row): Value => row ? head(row).value : null;

export function readProgress(progress: Progress, kind: Kind, id: string): Value {
  return current(progress.records[keyOf({kind, id})]);
}

export function createProgress({characterId, cycleId, dataVersion}: Scope): Progress {
  check([characterId, cycleId, dataVersion].every(identifier), 'Missing character, cycle or data version');
  return Object.freeze({characterId, cycleId, dataVersion, format, revision: null, legacyVersion: null,
    records: Object.freeze({}), undo: Object.freeze({})});
}

export function verifyStamp(progress: Progress, stamp: Stamp): void {
  if (stamp.expectedRevision !== progress.revision) throw new ProgressError('stale', 'Reopen the preview');
  const op = stamp.operationId;
  check(identifier(op) && op !== progress.revision &&
    !Object.values(progress.records).some(row => row.history.some(event => event.op === op)) &&
    !Object.values(progress.undo).some(receipt => receipt.operationId === op), 'Duplicate or invalid operation');
}

export function append(target: Target, history: readonly Event[], event: Event): Row {
  const frozen = Object.freeze({...event, parents: Object.freeze(event.parents)});
  return Object.freeze({kind: target.kind, id: target.id, history: Object.freeze([...history, frozen])});
}

// New and restored receipts must serialize in the same field order.
// 新建和读回的撤销记录必须按相同的字段顺序导出。
export function receipt(operationId: string, choice: Receipt['choice'], entries: readonly UndoEntry[]): Receipt {
  return Object.freeze({operationId, choice, entries: Object.freeze(entries)});
}

export function finish(before: Progress, stamp: Stamp, rows: readonly Row[], slot: Slot | 'legacy' | 'draft',
                       options: {conflicts?: ReadonlySet<string>; choice?: Receipt['choice'];
                         undoing?: boolean; legacyVersion?: string} = {}): Transaction {
  if (!rows.length && !options.undoing && !options.legacyVersion) return {before, after: before, changes: []};
  const records = {...before.records};
  const undo = {...before.undo};
  const changes: Change[] = [];
  const entries = rows.map(row => {
    const key = keyOf(row);
    const old = records[key];
    if (current(old) !== current(row)) {
      changes.push({kind: row.kind, id: row.id, before: current(old), after: current(row)});
    }
    records[key] = row;
    return Object.freeze({key, before: old ? head(old).op : null, after: head(row).op,
      conflict: options.conflicts?.has(key) ?? false});
  });
  if (slot !== 'legacy' && slot !== 'draft') {
    if (options.undoing) delete undo[slot];
    else undo[slot] = receipt(stamp.operationId, options.choice ?? null, entries);
  }
  const after = Object.freeze({...before, revision: stamp.operationId,
    legacyVersion: options.legacyVersion ?? before.legacyVersion, records: Object.freeze(records), undo: Object.freeze(undo)});
  return {before, after, changes};
}

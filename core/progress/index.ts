import {
  append, check, current, finish, head, keyOf, ProgressError, validate, verifyStamp,
  type Accepts, type Change, type Event, type Mark, type Progress, type Receipt, type Row, type Slot,
  type Stamp, type Transaction, type Value,
} from './model.js';

export {
  createProgress, readProgress, ProgressError, type Accepts, type Change, type Kind, type Mark, type Progress,
  type Scope, type Slot, type Stamp, type Target, type Transaction, type Value,
} from './model.js';
export {decodeProgress, encodeProgress, maxProgressBytes} from './file.js';
export {migrateLegacy, type LegacyMap, type LegacyReview} from './legacy.js';

type Edit = Stamp & {changes: readonly Mark[]; correctMausoleum?: boolean};

export function editProgress(progress: Progress, edit: Edit, accepts: Accepts): Transaction {
  verifyStamp(progress, edit);
  const rows: Row[] = [];
  const seen = new Map<string, Value>();
  const graces = edit.changes.every(mark => mark.kind === 'grace');
  for (const mark of edit.changes) {
    validate(mark, progress.dataVersion, accepts);
    check(mark.value !== null, 'Only undo can restore an unregistered value');
    check(graces || mark.kind !== 'grace', 'Grace selection must be a separate operation');
    const key = keyOf(mark);
    if (seen.has(key)) {
      check(seen.get(key) === mark.value, 'Conflicting values for one target');
      continue;
    }
    seen.set(key, mark.value);
    const old = progress.records[key];
    if (current(old) === mark.value) continue;
    if (mark.kind === 'mausoleum' && current(old) && mark.value && !edit.correctMausoleum) {
      throw new ProgressError('occupied', 'Mausoleum already used this cycle');
    }
    rows.push(append(mark, old?.history ?? [], {op: edit.operationId, source: 'player',
      parents: old ? [head(old).op] : [], value: mark.value}));
  }
  return finish(progress, edit, rows, graces ? 'graces' : 'edit');
}

export function editGraces(progress: Progress, edit: Stamp & {
  ids: readonly string[]; mode: 'select' | 'clear' | 'invert';
}, accepts: Accepts): Transaction {
  check(['select', 'clear', 'invert'].includes(edit.mode), 'Unknown grace operation');
  const changes = edit.ids.map(id => {
    const lit = current(progress.records[keyOf({kind: 'grace', id})]) === true;
    return {kind: 'grace' as const, id, value: edit.mode === 'invert' ? !lit : edit.mode === 'select'};
  });
  return editProgress(progress, {...edit, changes}, accepts);
}

type Difference = Change & {conflict: boolean; ancestor: string | null};
type Choice = NonNullable<Receipt['choice']>;

function compare(local: Progress, incoming: Progress) {
  if (local.characterId !== incoming.characterId || local.cycleId !== incoming.cycleId)
    throw new ProgressError('separate', 'Save under a different character or cycle');
  if (local.dataVersion !== incoming.dataVersion)
    throw new ProgressError('incompatible', 'Map both progress files to the same edition first');
  const differences: Difference[] = [];
  const conflicts = new Set<string>();
  const updates = new Map<string, {remote: Row; unseen: Event[]; diverged: boolean}>();
  for (const remote of Object.values(incoming.records)) {
    const key = keyOf(remote);
    const home = local.records[key];
    const known = new Map(home?.history.map(event => [event.op, event]));
    const unseen: Event[] = [];
    let ancestor: string | null = null;
    for (const event of remote.history) {
      const match = known.get(event.op);
      if (!match) unseen.push(event);
      else {
        check(match.source === event.source && match.value === event.value &&
          match.parents.length === event.parents.length &&
          match.parents.every((op, i) => op === event.parents[i]), 'Different history for one operation');
        ancestor = event.op;
      }
    }
    if (!unseen.length) continue;
    const diverged = !!home && head(home).op !== ancestor;
    if (diverged && current(home) !== current(remote)) conflicts.add(key);
    updates.set(key, {remote, unseen, diverged});
    differences.push({kind: remote.kind, id: remote.id, before: current(home), after: current(remote),
      conflict: conflicts.has(key), ancestor});
  }
  return {differences, conflicts, updates};
}

function summary(differences: readonly Difference[]) {
  const groups = {graces: 0, mechanisms: 0, claims: 0, journeys: 0};
  for (const {kind} of differences) {
    if (kind === 'grace') groups.graces++;
    else if (kind === 'mechanism') groups.mechanisms++;
    else if (kind === 'claim' || kind === 'mausoleum') groups.claims++;
    else groups.journeys++;
  }
  return {groups, conflicts: differences.filter(record => record.conflict).length, differences};
}

export function previewImport(local: Progress, incoming: Progress) {
  const {differences} = compare(local, incoming);
  return {expectedRevision: local.revision, ...summary(differences)};
}

// A decision applies only to the two revisions that the player reviewed.
// 只有两边的修订都与预览一致时，才能沿用玩家的选择。
export function planMerge(local: Progress, incoming: Progress, operationId: string,
                          {review, choice, source = 'import'}: {
                            review?: {expectedRevision: string | null; incomingRevision: string | null};
                            choice?: Choice;
                            source?: 'import' | 'draft';
                          } = {}) {
  const compared = compare(local, incoming);
  const expectedRevision = local.revision, incomingRevision = incoming.revision;
  const overview = {expectedRevision, incomingRevision, ...summary(compared.differences)};
  if (overview.conflicts && (!choice || review?.expectedRevision !== expectedRevision ||
      review.incomingRevision !== incomingRevision)) return {summary: overview, transaction: null};
  const transaction = mergeCompared(local, incoming, {operationId, expectedRevision, ...(choice && {choice})}, compared, source);
  return {summary: overview, transaction};
}

export function mergeProgress(local: Progress, incoming: Progress, edit: Stamp & {choice?: Choice}): Transaction {
  return mergeCompared(local, incoming, edit, compare(local, incoming));
}

function mergeCompared(local: Progress, incoming: Progress, edit: Stamp & {choice?: Choice},
                       {conflicts, updates}: ReturnType<typeof compare>, source: 'import' | 'draft' = 'import'): Transaction {
  verifyStamp(local, edit);
  verifyStamp(incoming, {...edit, expectedRevision: incoming.revision});
  if (conflicts.size && edit.choice !== 'local' && edit.choice !== 'incoming')
    throw new ProgressError('choice', 'Resolve all conflicts with a single choice');
  const rows: Row[] = [];
  for (const [key, {remote, unseen, diverged}] of updates) {
    if (!diverged) {
      rows.push(remote);
      continue;
    }
    // Keep both branches even for a local choice, so replaying a file cannot reopen a conflict.
    // 即使玩家保留本机值，合并记录也要接续双方历史，避免同一文件再次触发冲突。
    const home = local.records[key]!;
    rows.push(append(home, [...home.history, ...unseen], {
      op: edit.operationId, source: 'merge', parents: [head(home).op, head(remote).op],
      value: conflicts.has(key) && edit.choice === 'local' ? current(home) : current(remote),
    }));
  }
  // Reconciling a draft must not replace the last file import's undo receipt.
  // 合并本页暂存时保留最近一次文件导入的撤销记录。
  return finish(local, edit, rows, source, {conflicts, choice: conflicts.size ? edit.choice! : null});
}

export function previewUndo(progress: Progress, slot: Slot) {
  const receipt = progress.undo[slot];
  const restore: Mark[] = [];
  const protectedEdits: Mark[] = [];
  const differences: Difference[] = [];
  for (const entry of receipt?.entries ?? []) {
    const row = progress.records[entry.key]!;
    const {kind, id} = row;
    const before = row.history.find(event => event.op === entry.before)?.value ?? null;
    const after = row.history.find(event => event.op === entry.after)!.value;
    differences.push({kind, id, before, after, conflict: entry.conflict, ancestor: entry.before});
    if (before === after) continue;
    if (head(row).op === entry.after) restore.push({kind, id, value: before});
    else protectedEdits.push({kind, id, value: current(row)});
  }
  return {expectedRevision: progress.revision, receipt, restore, protectedEdits, ...summary(differences)};
}

export function undoProgress(progress: Progress, edit: Stamp & {slot: Slot}): Transaction {
  verifyStamp(progress, edit);
  const {receipt, restore} = previewUndo(progress, edit.slot);
  check(receipt, 'No matching undo receipt');
  const rows = restore.map(mark => {
    const row = progress.records[keyOf(mark)]!;
    return append(row, row.history, {op: edit.operationId, source: 'undo',
      parents: [head(row).op], value: mark.value});
  });
  return finish(progress, edit, rows, edit.slot, {undoing: true});
}

// The adapter checks the revision and writes the entire snapshot in one storage transaction.
// 存储适配器须在同一事务内比对修订号并写入完整快照。
type Persist = (expectedRevision: string | null, next: Progress) => Promise<Progress>;
export async function commitProgress(transaction: Transaction, persist: Persist) {
  const {before, after, changes} = transaction;
  if (before === after) return {status: 'unchanged', saved: before} as const;
  try {
    const saved = await persist(before.revision, after);
    check(saved.characterId === after.characterId && saved.cycleId === after.cycleId &&
      saved.dataVersion === after.dataVersion, 'Wrong storage scope');
    if (saved.revision === after.revision) return {status: 'saved', saved} as const;
    for (const change of changes) {
      const value = current(saved.records[keyOf(change)]);
      if (change.kind === 'mausoleum' && change.after && value && value !== change.after)
        return {status: 'occupied', saved, id: change.id, value} as const;
    }
    if (after.undo.edit?.operationId === after.revision && changes.length && changes.every(change =>
      change.kind === 'claim' && change.after === true && current(saved.records[keyOf(change)]) === true))
      return {status: 'duplicate', saved} as const;
    return {status: 'stale', saved} as const;
  } catch (error) {
    return {status: 'unsaved', saved: before, pending: transaction, error} as const;
  }
}

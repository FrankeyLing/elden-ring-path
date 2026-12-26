import {
  append, check, finish, identifier, keyOf, validate, verifyStamp,
  type Accepts, type Mark, type Progress, type Row, type Stamp, type Target,
} from './model.js';
import {object, parseFile} from './file.js';

type Reward = {kind: 'claim' | 'grace'; id: string} | {kind: 'mausoleum'; id: string; remembranceId: string};
type Position = {layer: string; direction: string};
type Marker = Position & {
  mark: string;
  contact?: string;
  destination: Position & {journeyId: string; landmarkId: string};
};
export type LegacyMap = {
  version: string;
  rewards: (key: string) => readonly Reward[];
  journey: (id: string, version: string) => {
    members: ReadonlyMap<string, Reward>;
    markers: readonly Marker[];
  } | undefined;
};
type Original = {key: string; value: unknown};
export type LegacyReview = Original & {reason: string};
type Candidate = Original & {mark: Mark; priority: number};

function isJourney(value: unknown): value is {
  ver: string; step: number; mark?: string; contact?: string; owned: string[]; completed: boolean;
} {
  if (!value || typeof value !== 'object') return false;
  const {ver, step, owned, completed} = value as Record<string, unknown>;
  return identifier(ver) && typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 &&
    Array.isArray(owned) && owned.every(identifier) && typeof completed === 'boolean';
}

// A canonical pickup slot outranks aliases, which outrank the old walk's checklist.
// 共享领取记录优先于旧地点记录，旧地点记录又优先于旧路线的完成状态。
export function migrateLegacy(progress: Progress, raw: string, stamp: Stamp, map: LegacyMap, accepts: Accepts) {
  const review: LegacyReview[] = [];
  if (progress.legacyVersion !== null)
    return {transaction: {before: progress, after: progress, changes: []}, review, alreadyMigrated: true};
  verifyStamp(progress, stamp);
  check(progress.revision === null, 'Migrate into a new profile before merging');
  const file = object(parseFile(raw), ['format', 'version', 'records']);
  check(file.format === 'player-recovery@1' && identifier(file.version) && file.version === map.version &&
    Array.isArray(file.records), 'Missing legacy mapping or unsupported backup');
  const seen = new Set<string>();
  const candidates = new Map<string, Candidate[]>();
  function add(original: Original, target: Target, value: Mark['value'], priority: number) {
    const mark = {kind: target.kind, id: target.id, value};
    const key = keyOf(mark);
    const list = candidates.get(key) ?? [];
    list.push({...original, mark, priority});
    candidates.set(key, list);
  }
  function reward(original: Original, target: Reward, obtained: boolean, priority: number) {
    const value = obtained && target.kind === 'mausoleum' ? target.remembranceId : obtained;
    add(original, target, value, priority);
  }
  for (const pair of file.records) {
    check(Array.isArray(pair) && pair.length === 2 && identifier(pair[0]) && !seen.has(pair[0]), 'Invalid legacy key');
    const [key, value] = pair;
    const original = {key, value};
    seen.add(key);
    if (key.startsWith('obtained:') || key.startsWith('grace:')) {
      check(key.split(':')[1] === file.version && typeof value === 'boolean', 'Invalid legacy record');
      const targets = map.rewards(key);
      if (targets.length !== 1) review.push({...original, reason: 'Missing or ambiguous reward'});
      else reward(original, targets[0]!, value, key.includes(':pickup:') ? 3 : value ? 2 : 1);
      continue;
    }
    if (!key.startsWith('journey-v1:')) {
      review.push({...original, reason: 'Outside cycle progress'});
      continue;
    }
    check(isJourney(value) && value.ver.startsWith(file.version + ':'), 'Invalid legacy journey');
    const route = map.journey(key.slice('journey-v1:'.length), value.ver);
    if (!route) {
      review.push({...original, reason: 'Unknown journey'});
      continue;
    }
    const owned = value.completed ? route.members.keys() : value.owned;
    for (const item of owned) {
      const target = route.members.get(item);
      if (target) reward(original, target, true, 0);
      else review.push({...original, reason: 'Unknown set member ' + item});
    }
    // A step number may move. Check its exact ground point and action before changing editions.
    // 路线重排后步数会变，迁移时须先核对地面位置和动作。
    const matches = route.markers.filter(marker => marker.mark === value.mark && marker.contact === value.contact);
    const match = matches[0];
    if (matches.length !== 1 || !match || !identifier(match.layer) || !identifier(match.direction) ||
        match.layer !== match.destination.layer || match.direction !== match.destination.direction) {
      review.push({...original, reason: 'Unverified landmark, layer or direction'});
      continue;
    }
    add(original, {kind: 'journey', id: match.destination.journeyId}, match.destination.landmarkId, 0);
  }
  const rows: Row[] = [];
  for (const list of candidates.values()) {
    const highest = list.reduce((max, entry) => Math.max(max, entry.priority), 0);
    const best = list.filter(entry => entry.priority === highest);
    const {mark} = best[0]!;
    if (best.some(entry => entry.mark.value !== mark.value) || !accepts(mark, progress.dataVersion)) {
      for (const {key, value} of best) review.push({key, value, reason: 'Conflicting or withdrawn target'});
      continue;
    }
    validate(mark, progress.dataVersion, accepts);
    rows.push(append(mark, [], {op: stamp.operationId, source: 'legacy', parents: [], value: mark.value}));
  }
  return {transaction: finish(progress, stamp, rows, 'legacy', {legacyVersion: file.version}),
    review, alreadyMigrated: false};
}

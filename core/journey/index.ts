import {
  assessment, check, createJourneyQuery, exact, JourneyError, label, readReferences, resolvePath, sameQuery, sameTarget,
  type Assessment, type JourneyCatalog, type JourneyQuery, type Mode, type Path, type SectionRef, type Target,
} from './contract.js';

export {
  createJourneyQuery, JourneyError, type Assessment, type Destination, type JourneyCatalog, type JourneyQuery,
  type Mode, type Path, type Section, type SectionRef, type Target,
} from './contract.js';
export {graceNetwork} from './graces.js';
export {createPlanner, type Search} from './solve.js';
export {travelBlock, type Passage, type Step, type TravelRules, type Facts} from './passage.js';
export {encodeShare, restoreShare} from './share.js';

type Failure = Readonly<{
  state: 'blocked' | 'budget' | 'incomplete' | 'retry';
  reason: string;
  at?: string;
  alternativeOrigin?: string;
}>;
type Answer = {target: Target} & (Failure | {state: 'available'; refs: readonly SectionRef[]; assessment: Assessment});
export type JourneyResult = Readonly<{
  query: JourneyQuery;
  journeyId: string;
  answers: Partial<Record<Mode, Answer>>;
}>;

function unavailable(answer: Failure) {
  const {state, reason, at, alternativeOrigin} = answer;
  check(['blocked', 'budget', 'incomplete', 'retry'].includes(state) && label(reason), 'answer.state/reason');
  check((at === undefined || label(at)) && (alternativeOrigin === undefined || label(alternativeOrigin)),
    'answer.at/alternativeOrigin');
  return Object.freeze({state, reason, at, alternativeOrigin, reachable: state === 'blocked' ? false : null,
    claimable: null, complete: state === 'incomplete' ? false : null});
}

type Option = ReturnType<typeof unavailable> |
  (Assessment & {state: 'available'; complete: true; path: Path});
export type Journey = Readonly<{
  query: JourneyQuery;
  journeyId: string;
  answers: Readonly<Partial<Record<Mode, Option>>>;
}>;

// Reject the entire comparison before the caller can replace a still-readable route.
// 先核对整组走法，避免错误返回覆盖玩家正在阅读的路线。
export function acceptJourney(current: JourneyQuery, result: JourneyResult, catalog: JourneyCatalog): Journey {
  const query = createJourneyQuery(current);
  sameQuery(query, result?.query, catalog.version);
  check(label(result.journeyId), 'journeyId');
  const destination = catalog.destination(query.target);
  if (!destination) throw new JourneyError('target', 'destination');
  const modes: Mode[] = query.origin === null ? ['local'] : ['walk', 'travel'];
  exact(result.answers, modes, 'answers');
  const answers: Partial<Record<Mode, Option>> = {};
  for (const mode of modes) {
    const answer = result.answers[mode]!;
    sameTarget(query.target, answer?.target);
    if (answer.state !== 'available') answers[mode] = unavailable(answer);
    else {
      const path = resolvePath(catalog, query.target, destination, mode, query.origin ?? destination.localOrigin,
        readReferences(answer.refs, mode));
      answers[mode] = Object.freeze({state: 'available', complete: true, path, ...assessment(answer.assessment)});
    }
  }
  return Object.freeze({query, journeyId: result.journeyId, answers: Object.freeze(answers)});
}

export function readSection(journey: Journey, mode: Mode, index: number) {
  const answer = journey.answers[mode];
  check(answer?.state === 'available', 'mode');
  const {sections} = answer.path;
  check(Number.isSafeInteger(index) && index >= 0 && index < sections.length, 'section.index');
  const ticket = Object.freeze({query: journey.query, journeyId: journey.journeyId, mode, index,
    refs: Object.freeze(sections.map(s => s.ref))});
  return {ticket, section: sections[index]!};
}

type SectionTicket = ReturnType<typeof readSection>['ticket'];
export function acceptSection(current: SectionTicket, response: SectionTicket): void {
  sameQuery(current.query, response?.query);
  if (current.journeyId !== response.journeyId || current.mode !== response.mode ||
      current.index !== response.index || current.refs.length !== response.refs?.length ||
      current.refs.some(({routeId, sectionId, direction}, index) => {
        const other = response.refs[index];
        return routeId !== other?.routeId || sectionId !== other.sectionId || direction !== other.direction;
      })) throw new JourneyError('stale', 'section');
}

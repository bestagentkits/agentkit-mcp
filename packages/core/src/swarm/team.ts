import {
  type AssignmentView,
  CI_FIX_ROUNDS,
  CONTRACT_LIMITS,
  isTerminalAssignmentState,
  type RunRequest,
  type RunSnapshot,
  reviewReserve,
  WORKSPACE_RATES,
  WORKSPACE_START_SLICES,
  workspaceStartMicros,
} from '@agentkit-mcp/swarm';
import type { RequestProblem } from './failure.js';
import { SWARM_LIMITS } from './limits.js';
import { sharedFileWarnings } from './shared-files.js';
import { usd, usdNeeded } from './spend-limits.js';
import { type SwarmTerms, type TeamTask, type WorkInput, workersOf } from './terms.js';

/**
 * One request for several issues or tasks: what is wrong with a list, the plan a person sees, and what
 * came of each piece. All of it is plain code and free: no model decides what a run works on.
 */

/** One entry of the list a caller sent. */
export interface Piece {
  /** The issue, or the position in the list of tasks. */
  number: number;
  /** Null for an issue. */
  task: string | null;
  after: number[];
}
/** A problem, and what the corrected call does about it. Null when only the caller or the person can solve it. */
export type Finding = RequestProblem & { fix: string | null };
export const LEFT_OUT = 'The corrected call leaves it out';
/** A pull request an earlier run opened for an issue, or may have. */
export interface EarlierDraft {
  issue: number;
  url: string;
  certain: boolean;
}

const pickOf = ({ repository }: WorkInput) => (repository && !('provider' in repository) ? repository : undefined);
/** An issue or a task as a sentence names it. */
export const nameOf = (piece: { task: unknown; number: number }) =>
  piece.task === null ? `#${piece.number}` : `task ${piece.number}`;

/** A list of one that waits for nothing is the same request as that one alone. */
export function asSingle<T extends WorkInput>(input: T): T {
  const pick = pickOf(input);
  const [issue, ...moreIssues] = pick?.issues ?? [];
  if (issue && moreIssues.length === 0 && !issue.after?.length) {
    const { issues: _, ...rest } = pick as NonNullable<typeof pick>;
    return { ...input, repository: { ...rest, issue: issue.issue } };
  }
  const [task, ...moreTasks] = input.tasks ?? [];
  if (task && moreTasks.length === 0 && !task.after?.length) {
    const instructions = input.instructions ? `${input.instructions}\n\n${task.task}` : task.task;
    const { tasks: _, ...rest } = input;
    // Justified cast: only the optional `tasks` left the input.
    if (instructions.length <= CONTRACT_LIMITS.instructionChars) return { ...rest, instructions } as T;
  }
  return input;
}

export function piecesOf(input: WorkInput): Piece[] | null {
  const issues = pickOf(input)?.issues;
  if (issues) return issues.map(({ issue, after = [] }) => ({ number: issue, task: null, after }));
  return input.tasks?.map(({ task, after = [] }, index) => ({ number: index + 1, task, after })) ?? null;
}

/** Takes pieces out, and names every other one that was to wait for them. */
export function leaveOut(pieces: Piece[], gone: ReadonlySet<number>, findings: Finding[]): Piece[] {
  return pieces
    .filter(({ number }) => !gone.has(number))
    .map((piece) => {
      const lost = piece.after.filter((number) => gone.has(number));
      if (lost.length === 0) return piece;
      findings.push({
        issue: piece.number,
        code: 'waits_for_left_out',
        message: `${nameOf(piece)} was to start after ${lost.map((number) => nameOf({ ...piece, number })).join(' and ')}, which cannot be part of this request`,
        fix: 'The corrected call starts it without waiting',
      });
      return { ...piece, after: piece.after.filter((number) => !gone.has(number)) };
    });
}

/** The pieces that wait for each other, directly or through others. */
function circleOf(pieces: readonly Piece[]): Set<number> {
  let left = [...pieces];
  for (;;) {
    const numbers = new Set(left.map(({ number }) => number));
    const waited = new Set(left.flatMap(({ after }) => after));
    const rest = left.filter(({ number, after }) => waited.has(number) && after.some((other) => numbers.has(other)));
    if (rest.length === left.length) return numbers;
    left = rest;
  }
}

/** Every problem of the list itself, and what is left of it without them. */
export function checkList(pieces: readonly Piece[]): { kept: Piece[]; findings: Finding[] } {
  const findings: Finding[] = [];
  const first = new Map<unknown, number>();
  /** Where the results of a repeated task are found instead. */
  const instead = new Map<number, number>();
  let kept: Piece[] = [];
  for (const piece of pieces) {
    const earlier = first.get(piece.task ?? piece.number);
    if (earlier === undefined) {
      first.set(piece.task ?? piece.number, piece.number);
      kept.push(piece);
      continue;
    }
    if (piece.task !== null) instead.set(piece.number, earlier);
    findings.push({
      issue: piece.number,
      code: 'duplicate',
      message:
        piece.task === null ? `${nameOf(piece)} is named more than once` : `${nameOf(piece)} repeats task ${earlier}`,
      fix: 'The corrected call keeps the first',
    });
  }
  const known = new Set(kept.map(({ number }) => number));
  kept = kept.map((piece) => {
    const wanted = [...new Set(piece.after.map((number) => instead.get(number) ?? number))];
    for (const number of wanted) {
      if (known.has(number) && number !== piece.number) continue;
      findings.push({
        issue: piece.number,
        code: number === piece.number ? 'waits_in_a_circle' : 'unknown_after',
        message:
          number === piece.number
            ? `${nameOf(piece)} would wait for itself`
            : `${nameOf(piece)} is to start after ${nameOf({ ...piece, number })}, which is not in this request`,
        fix: 'The corrected call starts it without waiting',
      });
    }
    return { ...piece, after: wanted.filter((number) => known.has(number) && number !== piece.number) };
  });
  const circle = circleOf(kept);
  if (circle.size > 0) {
    const names = kept.filter(({ number }) => circle.has(number)).map(nameOf);
    findings.push({
      code: 'waits_in_a_circle',
      message: `${names.join(', ')} wait for each other, so none could start`,
      fix: 'The corrected call starts them without waiting for each other',
    });
    kept = kept.map((piece) =>
      circle.has(piece.number) ? { ...piece, after: piece.after.filter((number) => !circle.has(number)) } : piece,
    );
  }
  return { kept, findings };
}

/**
 * As many pieces as one request may hold, in the order given, but nothing without what it waits for.
 * The pieces must not wait in a circle or for anything outside the list.
 */
export function fitting(pieces: readonly Piece[], most: number): { kept: Piece[]; findings: Finding[] } {
  if (pieces.length <= most) return { kept: [...pieces], findings: [] };
  const chosen = new Set<number>();
  while (chosen.size < most) {
    const next = pieces.find(({ number, after }) => !chosen.has(number) && after.every((other) => chosen.has(other)));
    if (!next) break;
    chosen.add(next.number);
  }
  const kept = pieces.filter(({ number }) => chosen.has(number));
  const later = pieces.filter(({ number }) => !chosen.has(number));
  return {
    kept,
    findings: [
      {
        code: 'too_many',
        message: `This gateway takes ${most} ${most === 1 ? 'piece' : 'pieces'} of work in one request, and ${pieces.length} could start`,
        fix: `The corrected call keeps ${kept.map(nameOf).join(', ')}. Left for later requests: ${later.map(nameOf).join(', ')}`,
      },
    ],
  };
}

/** What a run is priced by: only coding has a workspace. */
export type PricedAs = Pick<SwarmTerms, 'profile' | 'priceVersion'> & Pick<WorkInput, 'workspace'>;

/** The least one agent needs to begin: a first model call and, where its time counts, its workspace. */
export const leastMicros = ({ profile, priceVersion, workspace }: PricedAs): number =>
  SWARM_LIMITS.smallestLimitMicros +
  (profile === 'coding'
    ? workspace
      ? WORKSPACE_RATES[workspace].sliceMicros * WORKSPACE_START_SLICES
      : workspaceStartMicros(priceVersion)
    : 0);

/**
 * A limit that would end a run before it begins. A closing review needs what is kept for it, and a
 * workspace is paid before it starts. One agent without either gets as far as its limit allows.
 */
export function limitFinding(count: number, capMicros: number | null, pricedAs: PricedAs): Finding[] {
  const paysWorkspace = leastMicros(pricedAs) > SWARM_LIMITS.smallestLimitMicros;
  const hasReview = count > 1;
  if (capMicros === null || !(paysWorkspace || hasReview)) return [];
  const { reserveMicros } = reviewReserve({ capMicros: 0, runMs: SWARM_LIMITS.team.runMs });
  // Each further agent with a workspace of its own pays for its start too. Research has no such floor.
  const perAgent = leastMicros(pricedAs) - SWARM_LIMITS.smallestLimitMicros;
  const least = leastMicros(pricedAs) + (hasReview ? reserveMicros + (count - 1) * perAgent : 0);
  if (capMicros >= least) return [];
  const who = hasReview ? 'several pieces of work with a closing review need' : 'this work needs';
  const workspaces = hasReview ? 'a workspace for each' : 'a workspace';
  const what = paysWorkspace ? ` to begin, for the AI model and the first minutes of ${workspaces}` : '';
  return [
    {
      code: 'limit_too_low',
      message: `${usd(capMicros)} is not enough: ${who} at least ${usdNeeded(least)}${what}. Only the person can allow more`,
      fix: null,
    },
  ];
}

/** The caller's own call with these pieces instead of its list. */
export function correctedCall(input: WorkInput, kept: readonly Piece[]): Record<string, unknown> {
  const { files, tasks, privacy, repository, ...rest } = input;
  const position = new Map(kept.map(({ number }, index) => [number, index + 1]));
  const entry = ({ number, task, after }: Piece) => ({
    ...(task === null ? { issue: number } : { task }),
    ...(after.length > 0 ? { after: task === null ? after : after.flatMap((other) => position.get(other) ?? []) } : {}),
  });
  const entries = kept.map(entry);
  const call = {
    ...rest,
    ...(tasks ? { tasks: entries } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(privacy === 'private' ? { privacy } : {}),
    ...(repository ? { repository: { ...repository, issues: entries } } : {}),
  };
  // Through JSON, so that a field left out does not appear as undefined.
  return JSON.parse(JSON.stringify(call)) as Record<string, unknown>;
}

const ONLY_ISSUE = '\n\nWork only on issue #';
const ONLY_TASK = '\n\nWork only on this task. Other agents work on the other tasks of this request.';
const TASK = '\n\nYour task:\n';
const waiting = (piece: Piece) =>
  piece.after.length === 0
    ? ''
    : ` It starts after ${piece.after.map((number) => nameOf({ ...piece, number })).join(' and ')} and can read ${piece.after.length === 1 ? 'its result' : 'their results'}.`;

/** What one agent is told before the text of its issue. */
export const issueInstructions = (general: string, piece: Piece, repository: string) =>
  `${general}${ONLY_ISSUE}${piece.number} of ${repository}. Other agents work on the other issues of this request.${waiting(piece)}${piece.after.length > 0 ? ' Its pull request does not contain those changes.' : ''}`;
export const taskInstructions = (general: string, piece: Piece) =>
  `${general}${ONLY_TASK}${waiting(piece)}${TASK}${piece.task ?? ''}`;

const PLAN_TITLE_CHARS = 100;
const shorten = (text: string, most: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  // A cut inside a character pair would leave half of it.
  return line.length <= most ? line : `${line.slice(0, most - 1).replace(/[\ud800-\udbff]$/, '')}…`;
};
export const titleOf = (text: string, fallback: string) => shorten(text, 200) || fallback;

/** What follows the caller's instructions when an issue is quoted. No line of a quote can look like it. */
export const QUOTED_ISSUE = '\n\nGitHub issue ';
/** The title of the issue quoted in these instructions: its first lines, up to an empty one. */
function quotedTitle(instructions: string): string {
  const at = instructions.lastIndexOf(QUOTED_ISSUE);
  const lines =
    at < 0
      ? []
      : instructions
          .slice(at + QUOTED_ISSUE.length)
          .split('\n')
          .slice(1);
  const end = lines.findIndex((line) => !line.startsWith('> '));
  return (end < 0 ? lines : lines.slice(0, end)).map((line) => line.slice(2)).join(' ');
}

/** What a second draft is asked for, so that nobody agrees to it without knowing. */
export const draftLines = (drafts: readonly EarlierDraft[]) =>
  drafts.map(
    ({ issue, url, certain }) =>
      `#${issue} ${certain ? 'already has' : 'may already have'} a pull request: ${url}. A second one costs again.`,
  );

/** What `maxAssignments` leaves out of a run, by name, so that nothing is dropped without a word. */
export const laterLines = (later: readonly number[] | undefined, isIssues: boolean): string[] =>
  later?.length
    ? [
        `Not part of this run, left for a later one: ${later.map((number) => nameOf({ number, task: isIssues ? null : '' })).join(', ')}.`,
      ]
    : [];

type PlanFacts = Pick<
  SwarmTerms,
  'capMicros' | 'maxDurationMs' | 'capabilities' | 'reviewFeedback' | 'drafts' | 'later' | 'maxTokens' | 'maxToolCalls'
> & {
  tasks: (Pick<TeamTask, 'id' | 'number' | 'issue' | 'title' | 'after' | 'saved'> &
    Partial<Pick<TeamTask, 'instructions'>>)[];
};
/** The counted limits a person named, as they read them before and while the run works. */
export function countLines({ maxTokens, maxToolCalls }: Pick<SwarmTerms, 'maxTokens' | 'maxToolCalls'>): string[] {
  return [
    ...(maxTokens === undefined
      ? []
      : [`At most ${maxTokens.toLocaleString('en-US')} model tokens for everything together.`]),
    ...(maxToolCalls === undefined
      ? []
      : [`At most ${maxToolCalls.toLocaleString('en-US')} tool calls for everything together.`]),
  ];
}

/** The order of the work and what it may do, before anything is spent. Titles are quoted text of others. */
export function planLines(facts: PlanFacts): string[] {
  const { tasks, capMicros, maxDurationMs, capabilities, drafts = [] } = facts;
  const { reserveMicros, reserveMs } = reviewReserve({ capMicros, runMs: maxDurationMs });
  const name = ({ number, issue }: { number: number; issue: number | null }) =>
    nameOf({ number, task: issue === null ? '' : null });
  const names = new Map(tasks.map((task) => [task.id, name(task)]));
  const lines = tasks.map((task) => {
    const after = task.after.map((id) => names.get(id) ?? id).join(' and ');
    const saved =
      task.saved === undefined
        ? ''
        : task.saved === null
          ? '; starts anew, because no saved work is left'
          : '; goes on from its saved work';
    return `${name(task)} "${shorten(task.title, PLAN_TITLE_CHARS)}"${after ? `, after ${after}` : ''}${saved}`;
  });
  const workers = workersOf({ tasks });
  lines.push(
    workers === 1
      ? 'One agent works at a time, in this order.'
      : `Up to ${workers} agents work at once, in this order.`,
  );
  lines.push(
    ...laterLines(
      facts.later,
      tasks.some(({ issue }) => issue !== null),
    ),
  );
  lines.push(...sharedFileWarnings(tasks));
  if (capabilities.includes('repo.publish_draft')) {
    lines.push(
      `Up to ${tasks.length} draft pull requests, one for each issue. Each opens when its issue is finished, before anyone reviewed it.`,
    );
  }
  if (capabilities.includes('repo.update_draft')) {
    lines.push(
      `When checks of a draft fail, its agent may push further commits to it, ${CI_FIX_ROUNDS} times at most and within the same limit.`,
    );
  }
  if (facts.reviewFeedback)
    lines.push('The same attempts also cover changes requested by a reviewer with push access on that draft.');
  const counted = countLines(facts);
  lines.push(
    ...draftLines(drafts),
    `A closing review reads all results at the end. ${reserveMs / 60_000} minutes${reserveMicros > 0 ? ` and ${usd(reserveMicros)}` : ''} are kept for it.`,
    capMicros === null ? 'No spending limit.' : `Spending limit: ${usd(capMicros)} for everything together.`,
    ...counted,
    ...(counted.length > 0 ? ['None of these are kept for the closing review.'] : []),
    `It ends after ${maxDurationMs / 3_600_000} hours at the latest.`,
  );
  return lines;
}

/** The pieces of a run with a closing review, as its request holds them. */
export function piecesOfRun(request: RunRequest) {
  const closing = request.closing?.assignmentId;
  return request.assignments
    .filter(({ id }) => id !== closing)
    .map((assignment, index) => ({
      id: assignment.id,
      issue: assignment.target?.issue ?? null,
      number: assignment.target?.issue ?? index + 1,
      // An assignment never carries the title of its issue, which is text of others.
      title: assignment.target?.issue
        ? titleOf(quotedTitle(assignment.instructions), assignment.title)
        : assignment.title,
      after: assignment.dependsOn,
      instructions: assignment.instructions,
    }));
}
/** The plan in the order the work has now, which a move changes; numbers stay those of the request. */
export function planOfRun(request: RunRequest, now: readonly { id: string }[] = []): string[] {
  const place = new Map(now.map(({ id }, index) => [id, index]));
  return planLines({
    tasks: piecesOfRun(request).sort((a, b) => (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0)),
    capMicros: request.budget.capMicros,
    maxDurationMs: request.deadlineAt - request.createdAt,
    capabilities: request.capabilities,
    ...(request.github?.reviewFeedback && { reviewFeedback: true as const }),
    ...request.limits,
  });
}

/** What a list with `maxAssignments` named beyond what its run works on. */
export function leftOutOf(input: WorkInput, request: RunRequest): number[] {
  // A run whose content was deleted no longer says what it worked on.
  if (input.maxAssignments === undefined || request.assignments.length === 0) return [];
  return (piecesOf(input) ?? [])
    .filter(
      ({ number, task }) =>
        !request.assignments.some((assignment) =>
          task === null
            ? assignment.target?.issue === number
            : // A list of one without instructions is given the task alone.
              assignment.instructions === task || assignment.instructions.endsWith(`\n${task}`),
        ),
    )
    .map(({ number }) => number);
}

export interface OutcomeTask {
  id: string;
  number: number;
  title: string;
  state: 'finished' | 'not_finished' | 'stopped' | 'not_started';
  reason: string | null;
  /** Draft pull requests that exist, or may exist where nobody knows. */
  drafts: { url: string; certain: boolean }[];
  /** Ready files, for the artifact tools. */
  files: string[];
  actualMicros: number;
  /** What calls without a known cost may add. */
  unknownMicros: number;
  /** The next step for the person, in plain words. */
  next: string;
}
/** What came of a run with several pieces, composed from what is stored. It needs no model and no review. */
export interface OutcomeView {
  message: string;
  tasks: OutcomeTask[];
  review: { done: boolean; message: string; actualMicros: number; unknownMicros: number };
  /** Finished work that changes the same file, which may conflict. */
  overlaps: string[];
  /**
   * A `swarm_start` call for what is unfinished; it only lacks a new `idempotencyKey`. While the person
   * stopped all agents or this app, `message` says that it has to wait for them.
   */
  continueCall: Record<string, unknown> | null;
}

/** Runtimes before `run_cancelled` told a cancel of the whole run only by this message, and stored runs still do. */
const RUN_CANCELLED = 'The run was cancelled';
const isRunCancel = (reason: AssignmentView['reason'] | undefined) =>
  reason?.code === 'run_cancelled' || (reason?.code === 'cancelled' && reason.message === RUN_CANCELLED);
/** The runtime ends work itself too, for money or time. Only what a person ended counts as stopped. */
const isStopped = ({ state, reason }: AssignmentView) =>
  state === 'cancelled' && (reason?.code === 'cancelled' || isRunCancel(reason));
function stateOf(view: AssignmentView | undefined): OutcomeTask['state'] {
  if (!view) return 'not_started';
  if (view.state === 'succeeded') return 'finished';
  if (isStopped(view)) return 'stopped';
  return view.attempts > 0 ? 'not_finished' : 'not_started';
}
export const draftsOf = (effects: AssignmentView['effects']): OutcomeTask['drafts'] =>
  effects
    .filter(({ kind }) => kind === 'pull_request')
    .map(({ state, receipt, target }) => ({ url: receipt ?? target, certain: state === 'applied' }));

function nextOf(
  state: OutcomeTask['state'],
  drafts: OutcomeTask['drafts'],
  continues: boolean,
  allows: string | null,
): string {
  const [draft] = drafts;
  if (draft && !draft.certain) return 'Look on GitHub whether its draft pull request exists before doing it again.';
  if (state === 'finished') return draft ? 'Review its draft pull request.' : 'Read its result.';
  if (draft) return 'It has a draft pull request already. Finish the work there, or ask for a second one.';
  if (continues && allows) return `It can go on in a new run once the person ${allows}.`;
  return continues ? 'It can go on in a new run.' : 'It was stopped. Name it in a new request if it is still wanted.';
}

function continueCall(
  runId: string,
  request: RunRequest,
  open: ReturnType<typeof piecesOfRun>,
): Record<string, unknown> | null {
  const [first] = open;
  if (!first) return null;
  const { target } = request.assignments.find(({ id }) => id === first.id) ?? {};
  const position = new Map(open.map(({ id }, index) => [id, index + 1]));
  const general = first.instructions.slice(
    0,
    Math.max(0, first.instructions.lastIndexOf(target ? ONLY_ISSUE : ONLY_TASK)),
  );
  const numbers = new Map(open.map(({ id, number }) => [id, number]));
  const list = open.map(({ number, after, instructions }) => {
    const left = after.flatMap((id) => (target ? numbers.get(id) : position.get(id)) ?? []);
    const task = instructions.slice(instructions.indexOf(TASK, general.length) + TASK.length);
    return { ...(target ? { issue: number } : { task }), ...(left.length > 0 ? { after: left } : {}) };
  });
  return {
    goal: request.goal,
    ...(general && general !== request.goal ? { instructions: general } : {}),
    profile: request.profile,
    ...(request.privacy === 'private' ? { privacy: request.privacy } : {}),
    ...(target
      ? {
          repository: {
            repository: target.repository,
            baseBranch: target.baseBranch,
            issues: list,
            continueRun: runId,
          },
        }
      : { tasks: list }),
  };
}

export function outcomeOf(
  run: { id: string; request: RunRequest; snapshot: RunSnapshot | null; state: string },
  files: readonly { artifactId: string | null; assignmentId: string | null; direction: string }[],
  stopped?: string,
): OutcomeView {
  // What the person has to do before anything new can start.
  const allows = stopped
    ? stopped === 'app_stopped'
      ? 'allows the app to start work again'
      : 'allows agents to work again'
    : null;
  const { request, snapshot } = run;
  const views = new Map((snapshot?.assignments ?? []).map((view) => [view.id, view]));
  const pieces = piecesOfRun(request);
  const patchOnly = request.profile === 'coding' && !!request.tools;
  const open: typeof pieces = [];
  const tasks = pieces.map((piece): OutcomeTask => {
    const view = views.get(piece.id);
    const state = stateOf(view);
    const drafts = draftsOf(view?.effects ?? []);
    // What the person stopped on its own is not started again by itself, also when they ended the rest later.
    const stoppedAlone = state === 'stopped' && !isRunCancel(view?.reason);
    const continues = state !== 'finished' && !stoppedAlone && drafts.length === 0;
    if (continues) open.push(piece);
    return {
      id: piece.id,
      number: piece.number,
      title: piece.title,
      state,
      reason: state === 'finished' ? null : (view?.reason?.message ?? null),
      drafts,
      files: files.flatMap(({ artifactId, assignmentId, direction }) =>
        artifactId && direction === 'output' && assignmentId === piece.id ? [artifactId] : [],
      ),
      actualMicros: view?.actualMicros ?? 0,
      unknownMicros: view?.unknownMicros ?? 0,
      next:
        patchOnly && continues
          ? 'Review any saved patch privately. To start fresh, preview the work again for new read grants.'
          : nextOf(state, drafts, continues, allows),
    };
  });
  const review = views.get(request.closing?.assignmentId ?? '');
  const done = review?.state === 'succeeded';
  const finished = tasks.filter(({ state }) => state === 'finished').length;
  const what = pieces.some(({ issue }) => issue !== null) ? 'issues' : 'tasks';
  const reviewed = done ? 'The closing review is done' : 'Not reviewed';
  const caution = snapshot?.overlaps?.length
    ? ' Some patches change the same files. Review the overlaps before merging.'
    : '';
  const why = !done && review && isTerminalAssignmentState(review.state) ? review.reason?.message : undefined;
  const label = new Map(
    pieces.map(({ id, number, issue }) => [id, nameOf({ number, task: issue === null ? '' : null })]),
  );
  return {
    message: `${finished} of ${tasks.length} ${what} finished. ${reviewed}.${caution}${allows && open.length > 0 ? ` Nothing new starts until the person ${allows}, in the gateway console.` : ''}`,
    tasks,
    review: {
      done,
      message: why ? `${reviewed}: ${why}` : reviewed,
      actualMicros: review?.actualMicros ?? 0,
      unknownMicros: review?.unknownMicros ?? 0,
    },
    overlaps: (snapshot?.overlaps ?? []).map(({ path, assignmentIds }) => {
      const names = assignmentIds.map((id) => label.get(id) ?? id);
      return `${names.slice(0, -1).join(', ')} and ${names.at(-1)} ${names.length === 2 ? 'both' : 'all'} change ${path}`;
    }),
    continueCall: patchOnly ? null : continueCall(run.id, request, open),
  };
}

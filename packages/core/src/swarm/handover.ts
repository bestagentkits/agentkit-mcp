import { CONTRACT_LIMITS, type RepositoryTarget } from '@agentkit-mcp/swarm';
import type { JobPrincipal } from '../tasks/job-store.js';
import { fail, notFound, type SwarmFailure, type SwarmResult } from './failure.js';
import type { GitHubAccess, ResolvedWork } from './github-access.js';
import { SWARM_LIMITS } from './limits.js';
import type { RunContent } from './run-content.js';
import type { RunFilter, StoredRun, SwarmStore } from './store.js';
import {
  checkList,
  correctedCall,
  type EarlierDraft,
  type Finding,
  fitting,
  issueInstructions,
  LEFT_OUT,
  leaveOut,
  limitFinding,
  nameOf,
  type Piece,
  piecesOf,
  piecesOfRun,
  taskInstructions,
  titleOf,
} from './team.js';
import { CODING_CHECKS, MAIN_ID, type SwarmTerms, type TeamTask, type TermsFile, type WorkInput } from './terms.js';

// Only after GitHub resolved the target do we know which repository's limits to apply.
type CapFor = (repository: RepositoryTarget | null) => Promise<SwarmResult<number | null>>;

/** What a request works on, checked and complete. */
export interface Handover {
  capMicros: number | null;
  /** `later` holds what `maxAssignments` leaves out of this run. */
  work: ResolvedWork & { later?: number[] };
  files: TermsFile[];
}
interface HandoverDeps {
  store: SwarmStore;
  content: RunContent;
  /** Undefined without GitHub connections: a caller then gives the whole target itself. */
  github: GitHubAccess | undefined;
  /** A run as it is now, with its files on their way in once it is over. */
  current(run: StoredRun): Promise<StoredRun>;
  issuesPerRun: number;
  /** The price list of new requests. */
  priceVersion: string;
}

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });

/** The request for one piece of a list; null when its texts are too long together. */
function aloneOf(input: WorkInput, { number, task }: Piece): WorkInput | null {
  if (task === null) {
    const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
    if (!pick) return null;
    const { issues: _, ...named } = pick;
    return { ...input, repository: { ...named, issue: number } };
  }
  const instructions = `${input.instructions ?? input.goal}\n\n${task}`;
  if (instructions.length > CONTRACT_LIMITS.instructionChars) return null;
  const { tasks: _, ...rest } = input;
  return { ...rest, instructions };
}

const renumbered = (pieces: readonly Piece[]): Piece[] => {
  const places = new Map(pieces.map(({ number }, index) => [number, index + 1]));
  return pieces.map((piece, index) => ({
    ...piece,
    number: index + 1,
    after: piece.after.flatMap((number) => places.get(number) ?? []),
  }));
};

/**
 * One refusal for everything that was found. Nothing was stored or spent. With `usable`, the pieces that
 * can start, it holds a corrected call, and only then the problems speak of one.
 */
function refusal(findings: readonly Finding[], usable: { input: WorkInput; kept: readonly Piece[] } | null) {
  const corrects = usable !== null && usable.kept.length > 0 && findings.every(({ fix }) => fix !== null);
  const problems = findings.map(({ fix, ...problem }) => {
    if (!corrects) return problem;
    const isGone = problem.issue !== undefined && !usable.kept.some(({ number }) => number === problem.issue);
    // A repeated task has a position of its own, and its corrected call keeps the first.
    const done = isGone && !(usable.input.tasks && problem.code === 'duplicate') ? LEFT_OUT : fix;
    return { ...problem, message: `${problem.message}. ${done}` };
  });
  const [first] = problems;
  const said =
    problems.length === 1 && first ? first.message : `${problems.length} things about this request need a change`;
  const error: SwarmFailure = {
    ...fail('request_not_usable', `Nothing was started or spent. ${said}`).error,
    problems,
    ...(corrects ? { correctedCall: correctedCall(usable.input, usable.kept) } : {}),
  };
  return { ok: false as const, error };
}

/** What an earlier run left for one issue. */
interface Saved {
  finished: boolean;
  /** The file with its work; null when none is left. */
  file: { id: string; name: string } | null;
}
const savedNote = (saved: Saved | undefined) =>
  !saved
    ? ''
    : saved.file
      ? `\n\nAn earlier run started this work and saved it unfinished as a patch in the attached file ${saved.file.name}. Read it first, take over what still fits, and go on from there.`
      : '\n\nAn earlier run was to do this work, but nothing of it is left. Start anew.';

/**
 * Turns a request into work: one issue or task, or a list of them. A list is checked as a whole, with
 * GitHub and the runs of its owner, so a caller learns every problem at once and before anything is spent.
 */
export function createHandover({ store, content, github, current, issuesPerRun, priceVersion }: HandoverDeps) {
  /** What the named work of one agent is. Without GitHub connections a caller gives the whole target itself. */
  async function resolve(owner: string, input: WorkInput): Promise<SwarmResult<ResolvedWork>> {
    const { repository = null } = input;
    // Add the checks before quoting, so only issue text can be cut. Earlier approvals keep their saved instructions.
    const instructions = (input.instructions ?? input.goal) + (repository ? `\n\n${CODING_CHECKS}` : '');
    if (instructions.length > CONTRACT_LIMITS.instructionChars) {
      return fail('invalid_request', 'The instructions leave no room for the coding checks. Shorten them');
    }
    if (github) return github.resolve(owner, { ...input, instructions });
    if (repository && !('provider' in repository)) return fail('invalid_request', 'The repository is incomplete');
    return ok({ instructions, repository, installationId: null, userId: null });
  }

  /** Drafts earlier runs opened for these issues, so that nobody pays for the same work twice unasked. */
  async function earlierDrafts(
    owner: string,
    target: RepositoryTarget,
    issues: readonly number[],
  ): Promise<EarlierDraft[]> {
    const drafts = await store.draftsFor(owner, target.repositoryId, issues);
    return issues.flatMap((issue) => {
      const draft = drafts.find((each) => each.issue === issue);
      return draft ? [{ issue, url: draft.url, certain: draft.state === 'applied' }] : [];
    });
  }
  const draftFindings = (drafts: readonly EarlierDraft[]): Finding[] =>
    drafts.map(({ issue, url, certain }) => ({
      issue,
      code: 'draft_exists',
      message: `An earlier run ${certain ? 'already' : 'may have'} opened a pull request for #${issue}. Go on there, or send \`secondDraft\` if the person wants another one: ${url}`,
      fix: LEFT_OUT,
    }));

  /** What a finished run of this caller left for each of its issues. */
  async function earlierWork(
    filter: RunFilter,
    runId: string,
    privacy: SwarmTerms['privacy'],
    named: readonly number[],
  ) {
    const stored = await store.run(filter, runId);
    if (!stored) return notFound();
    if (stored.withheld && filter.client) {
      return fail('access_revoked', 'The owner ended the access of this client to the run');
    }
    const run = await current(stored);
    if (run.phase !== 'reconciling' && run.phase !== 'ended') {
      return fail('not_finished', `The run to continue is ${run.state}`);
    }
    const { contentState } = content.served(run, !filter.client);
    if (contentState === 'purging' || contentState === 'purged') {
      return fail(
        'content_deleted',
        'The saved work of that run was deleted',
        'Leave out `continueRun` to start these issues anew.',
      );
    }
    if (run.request.privacy !== privacy) {
      return fail('invalid_request', `That run was ${run.request.privacy}; go on with the same privacy`);
    }
    if (run.request.profile === 'coding' && run.request.tools) {
      return fail(
        'invalid_request',
        'Patches made with connected reads need owner review. Start fresh without continueRun',
      );
    }
    const files = await content.view(run);
    const patches = files.filter(({ direction, kind }) => direction === 'output' && kind === 'patch');
    const saved = new Map<number, Saved>();
    for (const { id, issue } of piecesOfRun(run.request)) {
      if (issue === null) continue;
      const view = run.snapshot?.assignments.find((assignment) => assignment.id === id);
      const own = patches.filter(({ assignmentId }) => assignmentId === id);
      const file = own.find(({ sha256 }) => sha256 === view?.checkpoint?.patch?.sha256) ?? own.at(-1);
      const finished = view?.state === 'succeeded';
      if (
        !finished &&
        named.includes(issue) &&
        (file ? file.state === 'pending' : run.contentState === 'open' && view?.checkpoint?.patch)
      ) {
        return fail(
          'not_finished',
          'The saved work of that run is still being stored',
          'Repeat this call in a moment.',
        );
      }
      // Without a change of its own, what that run was given for this issue is still the last one.
      const last = file?.artifactId
        ? file
        : files.find(({ direction, assignmentId }) => direction === 'input' && assignmentId === id);
      saved.set(issue, {
        finished,
        file: last?.artifactId ? { id: last.artifactId, name: last.name } : null,
      });
    }
    return ok({ saved, repositoryId: run.request.assignments[0]?.target?.repositoryId ?? null });
  }

  /** The work of one agent alone, as before there were lists. */
  async function single(
    filter: RunFilter,
    principal: JobPrincipal,
    input: WorkInput,
    earlier: { saved: Map<number, Saved>; repositoryId: number | null } | null,
    capFor: CapFor,
  ): Promise<SwarmResult<Handover>> {
    const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
    const issue = pick?.issue;
    const saved = issue === undefined ? undefined : earlier?.saved.get(issue);
    const work = await resolve(
      filter.owner,
      saved ? { ...input, instructions: `${input.instructions ?? input.goal}${savedNote(saved)}` } : input,
    );
    if (!work.ok) return work;
    const { repository } = work.value;
    let drafts: EarlierDraft[] = [];
    if (issue !== undefined && repository) {
      drafts = await earlierDrafts(filter.owner, repository, [issue]);
      const findings = [
        ...(earlier ? notContinued([{ number: issue, task: null, after: [] }], earlier, repository) : []),
        ...(pick?.secondDraft ? [] : draftFindings(drafts)),
      ];
      if (findings.length > 0) return refusal(findings.slice(0, 1), null);
    }
    const savedFor = new Map(saved?.file ? [[saved.file.id, MAIN_ID]] : []);
    const cap = await capFor(repository);
    if (!cap.ok) return cap;
    const capMicros = cap.value;
    const tooLow = limitFinding(1, capMicros, { profile: input.profile, priceVersion, workspace: input.workspace });
    if (tooLow.length > 0) return refusal(tooLow, null);
    const files = await attach(principal, input.files, savedFor, input.fileReading);
    return files.ok
      ? ok({ capMicros, work: { ...work.value, ...(drafts.length > 0 ? { drafts } : {}) }, files: files.value })
      : files;
  }

  /** The caller's own files, then saved work, each marked with the assignment that goes on with it. */
  async function attach(
    principal: JobPrincipal,
    own: readonly string[],
    savedFor: ReadonlyMap<string, string>,
    fileReading?: WorkInput['fileReading'],
  ): Promise<SwarmResult<TermsFile[]>> {
    const files = await content.attach(principal, [...own, ...savedFor.keys()], fileReading);
    if (!files.ok) return files;
    return ok(
      files.value.map((file) => {
        const assignmentId = savedFor.get(file.id);
        return assignmentId ? { ...file, assignmentId } : file;
      }),
    );
  }

  /** Issues the earlier run cannot hand on. */
  const notContinued = (
    pieces: readonly Piece[],
    earlier: { saved: Map<number, Saved>; repositoryId: number | null },
    target: RepositoryTarget,
  ): Finding[] =>
    pieces.flatMap((piece): Finding[] => {
      const saved = earlier.repositoryId === target.repositoryId ? earlier.saved.get(piece.number) : undefined;
      if (saved && !saved.finished) return [];
      return [
        saved
          ? {
              issue: piece.number,
              code: 'already_finished',
              message: `${nameOf(piece)} was finished in that run and is not paid for again`,
              fix: LEFT_OUT,
            }
          : {
              issue: piece.number,
              code: 'not_in_that_run',
              message: `${nameOf(piece)} was not part of the run to continue. Ask for it in a request of its own`,
              fix: LEFT_OUT,
            },
      ];
    });

  async function list(
    filter: RunFilter,
    principal: JobPrincipal,
    input: WorkInput,
    pieces: readonly Piece[],
    earlier: { saved: Map<number, Saved>; repositoryId: number | null } | null,
    capFor: CapFor,
  ): Promise<SwarmResult<Handover>> {
    const checked = checkList(pieces);
    const { findings } = checked;
    let { kept } = checked;
    const drop = (found: Finding[]) => {
      findings.push(...found);
      kept = leaveOut(kept, new Set(found.flatMap(({ issue }) => issue ?? [])), findings);
    };
    const general = input.instructions ?? input.goal;
    const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
    const resolved = new Map<number, ResolvedWork>();
    let drafts: EarlierDraft[] = [];
    let shared: ResolvedWork = { instructions: general, repository: null, installationId: null, userId: null };
    if (pick) {
      const { issues: _, ...named } = pick;
      const look = async (piece: Piece) => ({
        piece,
        answer: await resolve(filter.owner, {
          ...input,
          instructions: `${issueInstructions(general, piece, pick.repository)}${savedNote(earlier?.saved.get(piece.number))}`,
          repository: { ...named, issue: piece.number },
        }),
      });
      const [first, ...others] = kept;
      // One by itself first: what is wrong with the whole repository is then asked and said only once.
      const answers = first ? [await look(first)] : [];
      const blocked = (answer: SwarmResult<ResolvedWork>) =>
        !answer.ok && answer.error.code !== 'issue_not_usable' && answer.error.code !== 'invalid_request';
      if (!answers.some(({ answer }) => blocked(answer))) {
        // All that are named, also more than fit, but never more questions at once than for a full request.
        for (let at = 0; at < others.length; at += SWARM_LIMITS.team.issues) {
          answers.push(...(await Promise.all(others.slice(at, at + SWARM_LIMITS.team.issues).map(look))));
        }
      }
      const unusable: Finding[] = [];
      for (const { piece, answer } of answers) {
        if (answer.ok) {
          resolved.set(piece.number, answer.value);
          continue;
        }
        if (blocked(answer)) return answer;
        const { code, message } = answer.error;
        const closed = code === 'issue_not_usable';
        unusable.push({
          issue: piece.number,
          code,
          message: `${nameOf(piece)}: ${message}`,
          fix: closed ? LEFT_OUT : null,
        });
      }
      drop(unusable);
      const [target] = resolved.values();
      if (target?.repository) {
        const { repository, installationId } = target;
        // Every issue starts from the same commit, also when the branch moved between two answers.
        shared = { ...target, instructions: general, repository: { ...repository, issue: null } };
        const moved = [...resolved.values()].some(
          (each) => each.repository?.repositoryId !== repository.repositoryId || each.installationId !== installationId,
        );
        if (moved) return fail('github_unavailable', 'GitHub did not answer as expected');
        if (earlier) drop(notContinued(kept, earlier, repository));
        drafts = await earlierDrafts(
          filter.owner,
          repository,
          kept.map(({ number }) => number),
        );
        if (!pick.secondDraft) drop(draftFindings(drafts));
      }
    }
    // Only now, so that no place goes to an issue that cannot be used.
    const cap = await capFor(shared.repository);
    if (!cap.ok) return cap;
    const capMicros = cap.value;
    const usable = kept;
    const max = input.maxAssignments;
    let places = issuesPerRun;
    if (max !== undefined) {
      places = Math.min(issuesPerRun, max, usable.length);
      // The list is only what may be worked on, so a limit that cannot pay them all takes fewer.
      const pricedAs = { profile: input.profile, priceVersion, workspace: input.workspace };
      while (places > 1 && limitFinding(fitting(usable, places).kept.length, capMicros, pricedAs).length > 0)
        places -= 1;
    }
    const fit = fitting(usable, places);
    if (max === undefined) findings.push(...fit.findings);
    kept = fit.kept;
    const chosen = new Set(kept.map(({ number }) => number));
    const later =
      max === undefined ? [] : usable.filter(({ number }) => !chosen.has(number)).map(({ number }) => number);
    if (later.length > 0) {
      // One piece is the ordinary request for it, without a closing review.
      const [only] = kept;
      const alone = only && kept.length === 1 && findings.length === 0 ? aloneOf(input, only) : null;
      if (alone) {
        const answer = await single(filter, principal, alone, earlier, capFor);
        return answer.ok ? ok({ ...answer.value, work: { ...answer.value.work, later } }) : answer;
      }
      // Research tasks are numbered by their place in the run.
      if (input.tasks) kept = renumbered(kept);
    }
    const tasks = kept.map((piece): TeamTask => {
      const { number, task, after } = piece;
      const prefix = task === null ? 'issue' : 'task';
      const work = resolved.get(number);
      return {
        id: `${prefix}-${number}`,
        number,
        issue: task === null ? number : null,
        title: work?.title ?? titleOf(task ?? '', `Task ${number}`),
        instructions: work?.instructions ?? taskInstructions(general, piece),
        after: after.map((other) => `${prefix}-${other}`),
        ...(earlier ? { saved: earlier.saved.get(number)?.file?.name ?? null } : {}),
      };
    });
    for (const { number, instructions } of tasks) {
      if (instructions.length <= CONTRACT_LIMITS.instructionChars) continue;
      findings.push({
        issue: number,
        code: 'invalid_request',
        message: `The instructions and task ${number} are too long together; shorten them`,
        fix: null,
      });
    }
    const savedFor = new Map<string, string>();
    for (const { id, number } of tasks) {
      const file = earlier?.saved.get(number)?.file;
      if (file) savedFor.set(file.id, id);
    }
    const most = CONTRACT_LIMITS.inputs;
    let files: TermsFile[] = [];
    if (input.files.length + savedFor.size > most) {
      findings.push({
        code: 'too_many_files',
        message: `Agents get at most ${most} files, and saved work takes ${savedFor.size} of them. Attach at most ${Math.max(0, most - savedFor.size)} of your own`,
        fix: null,
      });
    } else {
      const attached = await attach(principal, input.files, savedFor, input.fileReading);
      if (attached.ok) files = attached.value;
      else findings.push({ code: attached.error.code, message: attached.error.message, fix: null });
    }
    findings.push(
      ...limitFinding(kept.length, capMicros, { profile: input.profile, priceVersion, workspace: input.workspace }),
    );
    if (findings.length > 0) return refusal(findings, { input, kept: max === undefined ? kept : usable });
    return ok({
      capMicros,
      work: { ...shared, tasks, ...(drafts.length > 0 ? { drafts } : {}), ...(later.length > 0 ? { later } : {}) },
      files,
    });
  }

  return {
    /** Everything a request needs, or one refusal with all that is wrong with it. */
    async gather(
      filter: RunFilter,
      principal: JobPrincipal,
      input: WorkInput,
      capFor: CapFor,
    ): Promise<SwarmResult<Handover>> {
      const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
      const pieces = piecesOf(input);
      const named = pieces?.map(({ number }) => number) ?? (pick?.issue === undefined ? [] : [pick.issue]);
      const earlier = pick?.continueRun ? await earlierWork(filter, pick.continueRun, input.privacy, named) : ok(null);
      if (!earlier.ok) return earlier;
      return pieces
        ? list(filter, principal, input, pieces, earlier.value, capFor)
        : single(filter, principal, input, earlier.value, capFor);
    },

    /** What became wrong with approved terms since they were shown; null when they still hold. */
    async recheck(owner: string, input: WorkInput, terms: SwarmTerms): Promise<SwarmResult<never> | null> {
      const { repository, tasks, capMicros } = terms;
      const issues = tasks ? tasks.flatMap(({ issue }) => issue ?? []) : repository?.issue ? [repository.issue] : [];
      const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
      const drafts = github && repository ? await earlierDrafts(owner, repository, issues) : [];
      const unseen = drafts.find(({ issue }) => !terms.drafts?.some((shown) => shown.issue === issue));
      if (pick?.secondDraft && unseen) {
        return fail(
          'approval_mismatch',
          `The person approved this before they could know of the pull request for #${unseen.issue}: ${unseen.url}`,
          'Ask again with a new idempotencyKey, so that they see it.',
        );
      }
      const findings = [
        ...(pick?.secondDraft ? [] : draftFindings(drafts)),
        ...limitFinding(tasks?.length ?? 1, capMicros, terms),
      ];
      return findings.length > 0 ? refusal(findings, null) : null;
    },
  };
}

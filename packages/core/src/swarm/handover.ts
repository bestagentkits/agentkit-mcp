import { CONTRACT_LIMITS, type RepositoryTarget } from '@agentkit-mcp/swarm';
import type { JobPrincipal } from '../tasks/job-store.js';
import { fail, notFound, type SwarmFailure, type SwarmResult } from './failure.js';
import type { GitHubAccess, ResolvedWork } from './github-access.js';
import type { RunContent } from './run-content.js';
import type { RunFilter, StoredRun, SwarmStore } from './store.js';
import {
  checkList,
  correctedCall,
  type Finding,
  issueInstructions,
  leaveOut,
  limitFinding,
  nameOf,
  type Piece,
  piecesOf,
  piecesOfRun,
  taskInstructions,
  titleOf,
} from './team.js';
import type { SwarmTerms, TeamTask, TermsFile, WorkInput } from './terms.js';

/** What a request works on, checked and complete. */
export interface Handover {
  work: ResolvedWork;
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
}

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });

/** One refusal for everything that was found. Nothing was stored or spent. */
function refusal(findings: readonly Finding[], call: Record<string, unknown> | null) {
  const [first] = findings;
  const said =
    findings.length === 1 && first ? first.message : `${findings.length} things about this request need a change`;
  const denied = fail('request_not_usable', `Nothing was started or spent. ${said}`);
  const error: SwarmFailure = {
    ...denied.error,
    problems: findings.map(({ fixed: _, ...problem }) => problem),
    ...(call && findings.every(({ fixed }) => fixed) ? { correctedCall: call } : {}),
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
      : '\n\nAn earlier run started this work, but none of it was saved. Start anew.';

/**
 * Turns a request into work: one issue or task, or a list of them. A list is checked as a whole, with
 * GitHub and the runs of its owner, so a caller learns every problem at once and before anything is spent.
 */
export function createHandover({ store, content, github, current, issuesPerRun }: HandoverDeps) {
  /** What the named work of one agent is. Without GitHub connections a caller gives the whole target itself. */
  async function resolve(owner: string, input: WorkInput): Promise<SwarmResult<ResolvedWork>> {
    if (github) return github.resolve(owner, input);
    const { repository = null } = input;
    if (repository && !('provider' in repository)) return fail('invalid_request', 'The repository is incomplete');
    return ok({ instructions: input.instructions ?? input.goal, repository, installationId: null, userId: null });
  }

  /** Drafts earlier runs opened for these issues, so that nobody pays for the same work twice unasked. */
  async function draftFindings(owner: string, target: RepositoryTarget, issues: readonly number[]): Promise<Finding[]> {
    const drafts = await store.draftsFor(owner, target.repositoryId, issues);
    return issues.flatMap((issue) => {
      const draft = drafts.find((each) => each.issue === issue);
      if (!draft) return [];
      const found =
        draft.state === 'applied'
          ? `An earlier run already opened a pull request for #${issue}`
          : `An earlier run may have opened a pull request for #${issue}`;
      return [
        {
          issue,
          code: 'draft_exists' as const,
          message: `${found}. Go on there, or send \`secondDraft\` if the person wants another one: ${draft.url}`,
          fixed: true,
        },
      ];
    });
  }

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
    const files = (await content.view(run)).filter(({ direction, kind }) => direction === 'output' && kind === 'patch');
    const saved = new Map<number, Saved>();
    for (const { id, issue } of piecesOfRun(run.request)) {
      if (issue === null) continue;
      const view = run.snapshot?.assignments.find((assignment) => assignment.id === id);
      const own = files.filter(({ assignmentId }) => assignmentId === id);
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
      saved.set(issue, {
        finished,
        file: file?.artifactId ? { id: file.artifactId, name: file.name } : null,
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
    if (issue !== undefined && repository) {
      const findings = [
        ...(earlier ? notContinued([{ number: issue, task: null, after: [] }], earlier, repository) : []),
        ...(pick?.secondDraft ? [] : await draftFindings(filter.owner, repository, [issue])),
      ];
      if (findings.length > 0) return refusal(findings.slice(0, 1), null);
    }
    const files = await content.attach(principal, [...input.files, ...(saved?.file ? [saved.file.id] : [])]);
    return files.ok ? ok({ work: work.value, files: files.value }) : files;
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
              fixed: true,
            }
          : {
              issue: piece.number,
              code: 'not_in_that_run',
              message: `${nameOf(piece)} was not part of the run to continue. Ask for it in a request of its own`,
              fixed: true,
            },
      ];
    });

  async function list(
    filter: RunFilter,
    principal: JobPrincipal,
    input: WorkInput,
    pieces: readonly Piece[],
    earlier: { saved: Map<number, Saved>; repositoryId: number | null } | null,
    capMicros: number | null,
  ): Promise<SwarmResult<Handover>> {
    const checked = checkList(pieces, issuesPerRun);
    const { findings } = checked;
    let { kept } = checked;
    const drop = (found: Finding[]) => {
      findings.push(...found);
      kept = leaveOut(kept, new Set(found.flatMap(({ issue }) => issue ?? [])), findings);
    };
    const general = input.instructions ?? input.goal;
    const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
    const resolved = new Map<number, ResolvedWork>();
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
      if (!answers.some(({ answer }) => blocked(answer))) answers.push(...(await Promise.all(others.map(look))));
      const unusable: Finding[] = [];
      for (const { piece, answer } of answers) {
        if (answer.ok) {
          resolved.set(piece.number, answer.value);
          continue;
        }
        if (blocked(answer)) return answer;
        const { code, message } = answer.error;
        const closed = code === 'issue_not_usable';
        unusable.push({ issue: piece.number, code, message: `${nameOf(piece)}: ${message}`, fixed: closed });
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
        if (!pick.secondDraft) {
          drop(
            await draftFindings(
              filter.owner,
              repository,
              kept.map(({ number }) => number),
            ),
          );
        }
      }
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
        fixed: false,
      });
    }
    const brought = kept.flatMap(({ number }) => earlier?.saved.get(number)?.file?.id ?? []);
    const most = CONTRACT_LIMITS.inputs;
    let files: TermsFile[] = [];
    if (input.files.length + brought.length > most) {
      findings.push({
        code: 'too_many_files',
        message: `Agents get at most ${most} files, and saved work takes ${brought.length} of them. Attach at most ${Math.max(0, most - brought.length)} of your own`,
        fixed: false,
      });
    } else {
      const attached = await content.attach(principal, [...input.files, ...brought]);
      if (attached.ok) files = attached.value;
      else findings.push({ code: attached.error.code, message: attached.error.message, fixed: false });
    }
    findings.push(...limitFinding(kept.length, capMicros));
    if (findings.length > 0) return refusal(findings, kept.length > 0 ? correctedCall(input, kept) : null);
    return ok({ work: { ...shared, tasks }, files });
  }

  return {
    /** Everything a request needs, or one refusal with all that is wrong with it. */
    async gather(
      filter: RunFilter,
      principal: JobPrincipal,
      input: WorkInput,
      capMicros: number | null,
    ): Promise<SwarmResult<Handover>> {
      const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
      const pieces = piecesOf(input);
      const named = pieces?.map(({ number }) => number) ?? (pick?.issue === undefined ? [] : [pick.issue]);
      const earlier = pick?.continueRun ? await earlierWork(filter, pick.continueRun, input.privacy, named) : ok(null);
      if (!earlier.ok) return earlier;
      return pieces
        ? list(filter, principal, input, pieces, earlier.value, capMicros)
        : single(filter, principal, input, earlier.value);
    },

    /** What became wrong with approved terms since they were shown; null when they still hold. */
    async recheck(owner: string, input: WorkInput, terms: SwarmTerms): Promise<SwarmResult<never> | null> {
      const { repository, tasks, capMicros } = terms;
      const issues = tasks ? tasks.flatMap(({ issue }) => issue ?? []) : repository?.issue ? [repository.issue] : [];
      const pick = input.repository && !('provider' in input.repository) ? input.repository : null;
      const findings = [
        ...(github && repository && !pick?.secondDraft ? await draftFindings(owner, repository, issues) : []),
        ...limitFinding(tasks?.length ?? 1, capMicros),
      ].map((finding) => ({ ...finding, fixed: false }));
      return findings.length > 0 ? refusal(findings, null) : null;
    },
  };
}

import { answer, checked } from './answer.js';
import type { GitHub, Repository } from './github.js';
import {
  type CommentRequest,
  CommentRequestSchema,
  Failure,
  type GitHubStatusRpc,
  type PermitRequest,
  PermitRequestSchema,
  type StatusReason,
} from './protocol.js';

/** Pages of 100 comments read to find an earlier one, counted from when the work was asked for. */
const SEARCHED_PAGES = 5;

const marker = (key: string) => `<!-- agentkit-status key=${key} -->`;

const REASONS: Record<StatusReason, string> = {
  partly: 'Only a part of the work was done.',
  cancelled: 'It was cancelled.',
  out_of_time: 'It ran out of time.',
  failed: 'It could not be finished.',
  day_limit: 'The limit for today is used up.',
  approval_required: 'This would need the approval of the owner.',
  busy: 'Other work is still running. Ask again when it has finished.',
  spending_limit: 'The spending limit does not allow it.',
  owner_stopped: 'The owner has stopped new work.',
  not_possible: 'It could not be started.',
};

const HEADLINES = {
  started: 'AgentKit started work on this issue.',
  finished: 'AgentKit finished work on this issue.',
  stopped: 'AgentKit stopped work on this issue before it was finished.',
  refused: 'AgentKit did not start work on this issue.',
} as const;

/** The whole comment. Nothing in it is text of a run, a person or an issue. */
function textOf(request: CommentRequest, repository: Repository): string {
  const pull = request.pullRequest;
  return [
    HEADLINES[request.state],
    ...(request.reason ? [REASONS[request.reason]] : []),
    ...(pull ? [`Draft pull request: https://github.com/${repository.name}/pull/${pull}`] : []),
    `[Open in AgentKit](${request.consoleUrl}) (for the owner)`,
    marker(request.key),
  ].join('\n\n');
}

interface IssueComment {
  id: number;
  body?: string | null;
  performed_via_github_app?: { id: number } | null;
}

/** Implements the status entrypoint. It keeps no state: the comment itself is the record. */
export class GitHubStatus implements GitHubStatusRpc {
  constructor(private readonly github: GitHub) {}

  permitted(input: PermitRequest) {
    return answer(async () => {
      const { installationId } = checked(PermitRequestSchema, input);
      return { permitted: await this.github.mayComment(installationId) };
    }, false);
  }

  comment(input: CommentRequest) {
    return answer(async () => {
      const request = checked(CommentRequestSchema, input);
      const { installationId } = request;
      if (!(await this.github.mayComment(installationId))) {
        throw new Failure('permission_missing', 'The GitHub App lacks this permission: issues: write');
      }
      const repository = await this.github.access(installationId, request.repositoryId);
      const base = `/repos/${repository.name.split('/').map(encodeURIComponent).join('/')}/issues`;
      const gone = 'issue_missing' as const;
      const call = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object, mayLack = false) =>
        this.github.call(installationId, repository.id, 'comment', method, `${base}${path}`, {
          ...(body ? { body } : {}),
          on: { 404: mayLack ? null : gone, 410: gone },
        });
      // Anybody can write the marker into a comment of their own, so the App that wrote it decides too.
      const ours = (found: IssueComment) =>
        found.performed_via_github_app?.id === this.github.appId && found.body?.includes(marker(request.key)) === true;

      let found: IssueComment | null = request.commentId
        ? await call('GET', `/comments/${request.commentId}`, undefined, true)
        : null;
      if (found && !ours(found)) found = null;
      const since = encodeURIComponent(new Date(request.since).toISOString());
      for (let page = 1; !found && page <= SEARCHED_PAGES; page++) {
        const list: IssueComment[] = await call(
          'GET',
          `/${request.issue}/comments?since=${since}&per_page=100&page=${page}`,
        );
        found = list.find(ours) ?? null;
        if (list.length < 100) break;
      }
      const body = textOf(request, repository);
      if (found) {
        if (found.body !== body) await call('PATCH', `/comments/${found.id}`, { body });
        return { commentId: found.id };
      }
      if (!request.create) return { commentId: null };
      const made = await call('POST', `/${request.issue}/comments`, { body });
      // A write whose answer cannot be read is looked for again by the next call.
      if (!Number.isSafeInteger(made.id)) throw new Failure('unavailable');
      return { commentId: made.id as number };
    }, false);
  }
}

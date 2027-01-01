import { type RepositoryTarget, RepositoryTargetSchema } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { logFailure } from '../observability/log-line.js';

/**
 * What the gateway asks of the service that holds the GitHub App (`apps/swarm-github`). The gateway
 * never holds a GitHub credential: it sends ids and names, and gets ids, names and quoted text back.
 */

interface Refused {
  ok: false;
  error: { message: string };
  reason: string;
}
type Answer<T> = Promise<({ ok: true } & T) | Refused>;

export interface GitHubIssue {
  title: string;
  body: string;
  truncated: boolean;
}
export interface GitHubRepositories {
  repositories: { repositoryId: number; repository: string; private: boolean; ready: boolean }[];
  /** Pass it back to read on; null at the end. */
  next: string | null;
  /** The connection is from before the gateway learned the person's organizations. Set by the gateway. */
  connectAgain?: true;
}
export interface GitHubConnector {
  /** One page of what this person can push to where the App is installed. Older deployments have none. */
  repositories?(request: {
    userId: number;
    login: string;
    installations: number[];
    cursor: string | null;
  }): Answer<GitHubRepositories>;
  /** Older deployments have no installation link yet. */
  installUrl?(): Promise<string | null>;
  /** Where the person signs in to GitHub. */
  authorizeUrl(request: { state: string; codeChallenge: string; redirectUri: string }): Answer<{ url: string }>;
  /** Who signed in. Their token never reaches the gateway. */
  identify(request: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Answer<{ userId: number; login: string; installations?: number[] }>;
  /** A repository that both the App and this person can work on, by current GitHub permissions. */
  resolve(request: {
    userId: number;
    repository: string;
    issue: number | null;
    baseBranch: string | null;
  }): Answer<{ installationId: number; target: RepositoryTarget; issue: GitHubIssue | null }>;
  /** Whether that still holds, whatever the repository and the person are called by now. */
  confirm(request: {
    userId: number;
    installationId: number;
    repositoryId: number;
  }): Answer<{ repository: string; login: string }>;
}

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const login = z.string().min(1).max(100);
const answers = {
  authorizeUrl: z.object({ ok: z.literal(true), url: z.url({ protocol: /^https$/ }).max(4_000) }),
  identify: z.object({
    ok: z.literal(true),
    userId: id,
    login,
    installations: z.array(id).max(300).optional(),
  }),
  resolve: z.object({
    ok: z.literal(true),
    installationId: id,
    target: RepositoryTargetSchema,
    issue: z.object({ title: z.string(), body: z.string(), truncated: z.boolean() }).nullable(),
  }),
  repositories: z.object({
    ok: z.literal(true),
    repositories: z
      .array(
        z.object({
          repositoryId: id,
          repository: RepositoryTargetSchema.shape.repository,
          private: z.boolean(),
          ready: z.boolean(),
        }),
      )
      .max(500),
    next: z.string().max(20).nullable(),
  }),
  confirm: z.object({ ok: z.literal(true), repository: RepositoryTargetSchema.shape.repository, login }),
};
const refusal = z.object({
  ok: z.literal(false),
  error: z.object({ message: z.string().max(1_000) }),
  reason: z.string().max(100),
});

const unavailable: Refused = {
  ok: false,
  error: { message: 'GitHub did not answer as expected' },
  reason: 'unavailable',
};

async function ask<T>(schema: z.ZodType<T>, call: () => Promise<unknown>): Promise<T | Refused> {
  let answer: unknown;
  try {
    answer = await call();
  } catch (error) {
    logFailure('gateway.swarm', 'github_unreachable', error);
    return unavailable;
  }
  const good = schema.safeParse(answer);
  if (good.success) return good.data;
  const refused = refusal.safeParse(answer);
  return refused.success ? refused.data : unavailable;
}

/** A missing link or slow service must never block access to the owner's connection. */
async function appLink(connector: GitHubConnector): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!connector.installUrl) return null;
    const url = await Promise.race([
      connector.installUrl(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2000);
      }),
    ]);
    return typeof url === 'string' &&
      /^https:\/\/github\.com\/(apps|github-apps)\/[\w-]+\/installations\/new$/.test(url)
      ? url
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The connector, with a lost service and an answer of another shape turned into one refusal. */
export function checkedConnector(connector: GitHubConnector): GitHubConnector {
  return {
    installUrl: () => appLink(connector),
    repositories: (request) =>
      ask(answers.repositories, () => {
        if (!connector.repositories) throw new Error('No repository list');
        return connector.repositories(request);
      }),
    authorizeUrl: (request) => ask(answers.authorizeUrl, () => connector.authorizeUrl(request)),
    identify: (request) => ask(answers.identify, () => connector.identify(request)),
    resolve: (request) => ask(answers.resolve, () => connector.resolve(request)),
    confirm: (request) => ask(answers.confirm, () => connector.confirm(request)),
  };
}

/** What a status comment is asked for: ids, a state and a fixed reason, never text. */
export interface StatusComment {
  installationId: number;
  repositoryId: number;
  issue: number;
  key: string;
  state: 'started' | 'finished' | 'stopped' | 'refused';
  reason:
    | 'partly'
    | 'cancelled'
    | 'out_of_time'
    | 'failed'
    | 'day_limit'
    | 'approval_required'
    | 'busy'
    | 'spending_limit'
    | 'owner_stopped'
    | 'not_possible'
    | null;
  pullRequest: number | null;
  consoleUrl: string;
  commentId: number | null;
  since: number;
  create: boolean;
}
/** The `GitHubStatus` entrypoint of `apps/swarm-github`: it can write one fixed comment, nothing else. */
export interface GitHubStatusConnector {
  permitted(request: { installationId: number; repositoryId: number }): Answer<{ permitted: boolean }>;
  comment(request: StatusComment): Answer<{ commentId: number | null }>;
}

const statusAnswers = {
  permitted: z.object({ ok: z.literal(true), permitted: z.boolean() }),
  comment: z.object({ ok: z.literal(true), commentId: id.nullable() }),
};

export function checkedStatusConnector(connector: GitHubStatusConnector): GitHubStatusConnector {
  return {
    permitted: (request) => ask(statusAnswers.permitted, () => connector.permitted(request)),
    comment: (request) => ask(statusAnswers.comment, () => connector.comment(request)),
  };
}

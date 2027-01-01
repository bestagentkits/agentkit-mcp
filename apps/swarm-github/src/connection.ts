import { answer, checked } from './answer.js';
import { GitHubDelivery } from './delivery.js';
import type { GitHub, Person, Repository } from './github.js';
import {
  type AuthorizeRequest,
  AuthorizeRequestSchema,
  type ConfirmRequest,
  ConfirmRequestSchema,
  FAILURE_REASONS,
  Failure,
  type FailureReason,
  type GitHubConnectionRpc,
  type IdentifyRequest,
  IdentifyRequestSchema,
  type RepositoriesRequest,
  RepositoriesRequestSchema,
  type ResolveForRequest,
  ResolveForRequestSchema,
} from './protocol.js';

/** Implements the connection entrypoint: who a person is on GitHub and what they may change there. */
export class GitHubConnection implements GitHubConnectionRpc {
  constructor(private readonly github: GitHub) {}

  installUrl() {
    return this.github.installUrl();
  }

  repositories(input: RepositoriesRequest) {
    return answer(async () => {
      const { userId, login, installations, cursor } = checked(RepositoriesRequestSchema, input);
      return this.github.pushable({ id: userId, login }, installations, cursor);
    }, false);
  }

  authorizeUrl(input: AuthorizeRequest) {
    return answer(async () => {
      const { state, codeChallenge, redirectUri } = checked(AuthorizeRequestSchema, input);
      return { url: this.github.authorizeUrl(state, codeChallenge, redirectUri) };
    }, false);
  }

  identify(input: IdentifyRequest) {
    return answer(async () => {
      const { code, codeVerifier, redirectUri } = checked(IdentifyRequestSchema, input);
      const { id, login, installations } = await this.github.identify(code, codeVerifier, redirectUri);
      return { userId: id, login, ...(installations && { installations }) };
    }, false);
  }

  resolve(input: ResolveForRequest) {
    return answer(async () => {
      const { userId, ...wanted } = checked(ResolveForRequestSchema, input);
      const { installationId, repository } = await this.pusher(userId, async () => {
        const id = await this.github.installationOf(wanted.repository);
        return { installationId: id, repository: wanted.repository };
      });
      const resolved = await new GitHubDelivery(this.github).resolve({ installationId, ...wanted });
      if (!resolved.ok) throw new Failure(resolved.reason, FAILURE_REASONS[resolved.reason].message, resolved.retryAt);
      // The name was asked twice; it must not have moved to another repository in between.
      if (resolved.target.repositoryId !== repository.id) throw new Failure('unavailable');
      return { installationId, target: resolved.target, issue: resolved.issue };
    }, false);
  }

  confirm(input: ConfirmRequest) {
    return answer(async () => {
      const { userId, installationId, repositoryId } = checked(ConfirmRequestSchema, input);
      // These ids come from a stored choice of somebody who could push, so a failing App is named as such.
      const found = await this.pusher(userId, async () => ({ installationId, repository: repositoryId }), [
        'installation_suspended',
        'permission_missing',
      ]);
      return { repository: found.repository.name, login: found.person.login };
    }, false);
  }

  /**
   * Until the person is known to have push access, every refusal reads the same. A more exact one would
   * tell whether a private repository exists and where the App is installed. `told` passes anyway.
   */
  private async pusher(
    userId: number,
    locate: () => Promise<{ installationId: number; repository: number | string }>,
    told: FailureReason[] = [],
  ): Promise<{ installationId: number; repository: Repository; person: Person }> {
    try {
      const { installationId, repository: wanted } = await locate();
      const repository = await this.github.access(installationId, wanted);
      const person = await this.github.collaborator(installationId, repository, userId);
      if (person) return { installationId, repository, person };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      const passed: FailureReason[] = ['rate_limited', 'unavailable', 'not_configured', ...told];
      if (passed.includes(error.reason)) throw error;
    }
    const { message } = FAILURE_REASONS.repository_unavailable;
    const install = await this.github.installUrl();
    throw new Failure('repository_unavailable', install ? `${message}. Install it here: ${install}` : message);
  }
}

import type { ArtifactRef, AttemptRef, PublishTerms, Result, SwarmCoordinator, SwarmError } from '@agentkit-mcp/swarm';
import {
  createGitHubDelivery,
  DELIVERY_LIMITS,
  type DeliverRequest,
  type DeliveryFailure,
  type GitHubDeliveryRpc,
} from '@agentkit-mcp/swarm-github/client';
import type { ContentStore } from './artifacts.js';

/** What the pull request says. Everything an agent wrote is its own claim. */
export interface PublishWork {
  /** Null when the agent changed no files, so there is nothing to publish. */
  patch: ArtifactRef | null;
  summary: string;
  evidence: string[];
  gaps: string[];
}
/** How the publishing ended for good. */
type Final = { state: 'published'; url: string } | { state: 'none'; message: string; unclear: boolean };
export type Published = Final | { state: 'later'; until: number };

/**
 * The delivery of one assignment, stored before the first request leaves. Every try sends the same
 * request, also one of a later attempt, whatever that attempt would say.
 */
interface StoredDelivery {
  request: Omit<DeliverRequest, 'patch'>;
  patch: ArtifactRef;
  /** Who began the effect, and may therefore still report it after its own end. */
  by: AttemptRef;
  /** The attempt that worked on it last. */
  holder: string;
  /** How many times it had to wait, and until when. */
  tries: number;
  until: number;
  /** The branch that a failed try left on GitHub. */
  branch: string | null;
  final: Final | null;
}

const PREFIX = 'delivery:';
const CAPABILITY = 'repo.publish_draft';
/** Longer than one request of the GitHub Worker, so a write whose answer was lost has ended by then. */
export const PUBLISH_WAIT_MS = 60_000;
const WAITS = 5;
/** What is left of the run's time for ending it well. */
const RESERVE_MS = 120_000;
/** Longer than one write to GitHub and the look for it afterwards. */
const LOOK_MS = 50_000;
/** What the GitHub Worker accepts, and what fits into one stored value. */
const SUMMARY_CHARS = 100_000;
const ITEM_CHARS = 2_000;
/** Files that a pull request names for each other change that overlaps with it. */
const OVERLAP_PATHS = 5;

const DOWNLOAD = 'The saved patch can still be downloaded.';

/**
 * Publishes finished work as one draft pull request. The effect of the coordinator says whether it
 * happened. Nothing is sent again after an unclear answer before GitHub was asked what is there.
 */
export class Publisher {
  private readonly storage: DurableObjectStorage;
  private readonly coordinator: SwarmCoordinator;
  private readonly content: ContentStore;
  private readonly service: () => GitHubDeliveryRpc | undefined;
  private readonly waitMs: () => number;
  /** Deliveries under way in this process, by assignment. */
  private readonly running = new Map<string, { attemptId: string; answer: Promise<Result<Published>> }>();

  constructor(
    storage: DurableObjectStorage,
    coordinator: SwarmCoordinator,
    content: ContentStore,
    service: () => GitHubDeliveryRpc | undefined,
    waitMs: () => number,
  ) {
    this.storage = storage;
    this.coordinator = coordinator;
    this.content = content;
    this.service = service;
    this.waitMs = waitMs;
  }

  /** Safe to repeat: a call that is under way is joined, and one that ended gives the same answer. */
  async publish(ref: AttemptRef, work: PublishWork): Promise<Result<Published>> {
    for (;;) {
      const terms = this.coordinator.publishTerms(ref);
      if (!terms.ok) return terms;
      const { assignmentId } = terms;
      const current = this.running.get(assignmentId);
      if (current?.attemptId === ref.attemptId) return current.answer;
      if (current) {
        // An attempt that was replaced can publish nothing more, but its last write may still count.
        await current.answer;
        continue;
      }
      const answer = this.attempt(ref, terms, work)
        .catch(() => {
          console.error('swarm run: publishing failed unexpectedly and will be repeated');
          return this.wait(terms, false, '', null);
        })
        .finally(() => this.running.delete(assignmentId));
      this.running.set(assignmentId, { attemptId: ref.attemptId, answer });
      return answer;
    }
  }

  /** The summary of work whose delivery has begun, so that a later attempt does not do that work again. */
  unpublished(ref: AttemptRef): Result<{ summary: string | null }> {
    const terms = this.coordinator.publishTerms(ref);
    if (!terms.ok) return terms;
    return { ok: true, summary: this.stored(terms.assignmentId)?.request.summary ?? null };
  }

  /**
   * After an attempt was removed: record a pull request that it opened without anyone hearing of it.
   * Publishes nothing, and never fails, because a deletion must not depend on GitHub.
   */
  async lookAfter({ attemptId }: AttemptRef): Promise<void> {
    const look = async (): Promise<void> => {
      for (const [key, { by, holder }] of [...this.storage.kv.list<StoredDelivery>({ prefix: PREFIX })]) {
        if (holder !== attemptId && by.attemptId !== attemptId) continue;
        const assignmentId = key.slice(PREFIX.length);
        await this.running.get(assignmentId)?.answer;
        await this.look(assignmentId);
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LOOK_MS);
    });
    // Handled here, because it can also fail after the time is up.
    const looked = look().catch(() => {
      console.error('swarm run: could not look for a draft pull request after an agent was removed');
    });
    await Promise.race([looked, late]);
    clearTimeout(timer);
  }

  /** Forget every request. A call that is still under way stores nothing afterwards. */
  clear(): void {
    const { kv } = this.storage;
    for (const [key] of [...kv.list({ prefix: PREFIX })]) kv.delete(key);
  }

  private async attempt(ref: AttemptRef, terms: PublishTerms, work: PublishWork): Promise<Result<Published>> {
    const { assignmentId } = terms;
    const begun = this.storage.transactionSync(() => {
      const stored = this.stored(assignmentId);
      if (stored?.final) return { answer: stored.final };
      if (stored && stored.until > Date.now()) return { answer: { state: 'later' as const, until: stored.until } };
      if (!stored && !work.patch) {
        return { answer: { state: 'none' as const, message: 'The agent changed no files.', unclear: false } };
      }
      const delivery = stored ?? newDelivery(ref, terms, work, work.patch as ArtifactRef);
      const grant = this.coordinator.beginEffect(ref, {
        key: effectKey(assignmentId),
        capability: CAPABILITY,
        kind: 'pull_request',
        target: `https://github.com/${terms.target.repository}/pulls`,
        digest: delivery.patch.sha256,
      });
      // A refused first call stores nothing, so an owner who paused the run can still change the work.
      if (!grant.ok) return { refusal: grant.error };
      const by = grant.effect === 'proceed' ? refOf(ref) : delivery.by;
      const kept: StoredDelivery = { ...delivery, by, holder: ref.attemptId };
      this.storage.kv.put(PREFIX + assignmentId, kept);
      // From here on the work is done, so it may still be published in the time of the closing review.
      this.coordinator.markDelivering(ref);
      return { grant, delivery: kept };
    });
    if (begun.refusal) return this.refused(assignmentId, begun.refusal);
    if (begun.answer) return { ok: true, ...begun.answer };
    const { grant, delivery } = begun;
    if (grant.effect === 'applied') return this.applied(delivery, grant.receipt ?? '');

    // Only the call that began the effect can say that it did not happen.
    const isFirst = grant.effect === 'proceed';
    const service = this.service();
    if (!service)
      return this.none(delivery, isFirst, `This Swarm runtime is no longer connected to GitHub. ${DOWNLOAD}`);
    const github = createGitHubDelivery(service);
    if (!isFirst) {
      const seen = await github.reconcile(identityOf(delivery));
      if (!seen.ok) return this.failed(ref, terms, delivery, isFirst, seen);
      if (seen.pullRequest) return this.applied(delivery, seen.pullRequest.url);
    }
    const patch = await this.content.get(delivery.patch.id, delivery.patch.sha256);
    if (!patch) return this.none(delivery, isFirst, 'The saved change is missing or damaged.');
    // Asked in the turn in which the delivery starts, because the steps above take a while.
    const allowed = this.coordinator.authorize(ref, CAPABILITY);
    if (!allowed.ok) {
      this.settle(delivery, isFirst);
      return this.refused(assignmentId, allowed.error);
    }
    const mayPublish = () => this.coordinator.authorize(ref, CAPABILITY).ok;
    const sent = await github.deliver({ ...delivery.request, patch }, mayPublish);
    if (sent.ok) return this.applied(delivery, sent.pullRequest.url);
    return this.failed(ref, terms, delivery, isFirst, sent);
  }

  /** What a refusal of the run means. Work that is over keeps its finished work, without a pull request. */
  private async refused(assignmentId: string, error: SwarmError): Promise<Result<Published>> {
    switch (error.code) {
      case 'cancelled':
      case 'deadline_exceeded': {
        const message = `The work was stopped before the pull request was opened. ${DOWNLOAD}${this.leftover(assignmentId)}`;
        return (await this.look(assignmentId)) ?? { ok: true, state: 'none', message, unclear: false };
      }
      case 'limit_reached':
        return { ok: true, state: 'later', until: Date.now() + this.waitMs() };
      case 'idempotency_conflict':
        return { ok: true, state: 'none', message: this.unclear(assignmentId), unclear: true };
      default:
        return { ok: false, error };
    }
  }

  private failed(
    ref: AttemptRef,
    terms: PublishTerms,
    delivery: StoredDelivery,
    isFirst: boolean,
    { reason, error, retryAt, branch }: DeliveryFailure,
  ): Result<Published> | Promise<Result<Published>> {
    // After a conflict the branch holds the work of someone else, so nobody may be told to delete it.
    if (branch || reason === 'delivery_conflict') this.update(terms.assignmentId, { branch });
    const message = `${error.message}.`;
    if (reason === 'outcome_unknown') {
      this.settle(delivery, false);
      return this.wait(terms, false, message, null);
    }
    if (reason === 'stopped') {
      const isAbsent = this.settle(delivery, isFirst);
      const allowed = this.coordinator.authorize(ref, CAPABILITY);
      return allowed.ok ? this.wait(terms, isAbsent, message, null) : this.refused(terms.assignmentId, allowed.error);
    }
    if (reason === 'rate_limited' || reason === 'unavailable') {
      return this.wait(terms, this.settle(delivery, isFirst), message, retryAt);
    }
    return this.none(delivery, isFirst, message);
  }

  /** Record that nothing was opened, or that this is unclear. Whether it is certain that nothing was. */
  private settle(delivery: StoredDelivery, isAbsent: boolean): boolean {
    const key = effectKey(delivery.request.assignmentId);
    if (isAbsent && this.coordinator.settleEffect(delivery.by, key, { status: 'absent' }).ok) return true;
    this.coordinator.settleEffect(delivery.by, key, { status: 'unknown' });
    return false;
  }

  private applied(delivery: StoredDelivery, url: string): Result<Published> {
    const final = { state: 'published' as const, url };
    this.storage.transactionSync(() => {
      const key = effectKey(delivery.request.assignmentId);
      this.coordinator.settleEffect(delivery.by, key, { status: 'applied', receipt: url });
      this.update(delivery.request.assignmentId, { final });
    });
    return { ok: true, ...final };
  }

  private none(delivery: StoredDelivery, isFirst: boolean, message: string): Result<Published> {
    return this.storage.transactionSync(() =>
      this.end(delivery.request.assignmentId, this.settle(delivery, isFirst), message),
    );
  }

  private end(assignmentId: string, isAbsent: boolean, message: string): Result<Published> {
    const text = isAbsent ? message + this.leftover(assignmentId) : this.unclear(assignmentId);
    const final = { state: 'none' as const, message: text, unclear: !isAbsent };
    this.update(assignmentId, { final });
    return { ok: true, ...final };
  }

  /** Tells the person of a branch without a pull request, because others can see the change there. */
  private leftover(assignmentId: string): string {
    const branch = this.stored(assignmentId)?.branch;
    return branch ? ` The branch ${branch} with the change may still be on GitHub; you can delete it.` : '';
  }

  private unclear(assignmentId: string): string {
    const branch = this.stored(assignmentId)?.branch;
    return `It is unclear whether a draft pull request was opened. Look for it on GitHub${branch ? `, on the branch ${branch}` : ''}.`;
  }

  /** Try again later, unless that was done often enough or the run would be over by then. */
  private wait(
    { assignmentId, deadlineAt }: PublishTerms,
    isAbsent: boolean,
    message: string,
    retryAt: number | null,
  ): Result<Published> {
    const tries = (this.stored(assignmentId)?.tries ?? 0) + 1;
    const now = Date.now();
    const until = retryAt === null ? now + this.waitMs() * 2 ** (tries - 1) : Math.max(retryAt, now + this.waitMs());
    if (tries > WAITS || until > deadlineAt - RESERVE_MS) return this.end(assignmentId, isAbsent, message);
    this.update(assignmentId, { tries, until });
    return { ok: true, state: 'later', until };
  }

  /** Look once for a pull request that may be there. Null when it is certain that none was opened. */
  private async look(assignmentId: string): Promise<Result<Final> | null> {
    const delivery = this.stored(assignmentId);
    if (!delivery) return null;
    if (delivery.final?.state === 'published') return { ok: true, ...delivery.final };
    // Without the effect it is known that nothing was opened.
    if (!this.coordinator.settleEffect(delivery.by, effectKey(assignmentId), { status: 'unknown' }).ok) return null;
    const service = this.service();
    const seen = service && (await createGitHubDelivery(service).reconcile(identityOf(delivery)));
    if (seen?.ok && seen.pullRequest) {
      this.applied(delivery, seen.pullRequest.url);
      return { ok: true, state: 'published', url: seen.pullRequest.url };
    }
    return { ok: true, state: 'none', message: this.unclear(assignmentId), unclear: true };
  }

  private stored(assignmentId: string): StoredDelivery | undefined {
    return this.storage.kv.get<StoredDelivery>(PREFIX + assignmentId);
  }

  /** Changes a record that is still there. One that was deleted meanwhile stays deleted. */
  private update(assignmentId: string, change: Partial<StoredDelivery>): void {
    const stored = this.stored(assignmentId);
    if (stored) this.storage.kv.put(PREFIX + assignmentId, { ...stored, ...change });
  }
}

function newDelivery(ref: AttemptRef, terms: PublishTerms, work: PublishWork, patch: ArtifactRef): StoredDelivery {
  // The GitHub Worker shows less, but looks for secrets in everything it gets.
  const items = (list: string[]) => list.slice(0, DELIVERY_LIMITS.checks).map((item) => item.slice(0, ITEM_CHARS));
  const gaps = [
    ...(terms.isUnreviewed ? ['Not reviewed when this draft opened. The review is in the results of the run.'] : []),
    ...terms.overlaps.map(overlapText),
    ...(terms.isCostKnown ? [] : ['The cost of some model calls is not known yet.']),
    ...work.gaps,
  ];
  return {
    request: {
      installationId: terms.github.installationId,
      userId: terms.github.userId,
      target: terms.target,
      runId: terms.runId,
      assignmentId: terms.assignmentId,
      patchSha256: patch.sha256,
      title: terms.title,
      summary: work.summary.slice(0, SUMMARY_CHARS),
      evidence: items(work.evidence),
      gaps: items(gaps),
      costMicros: terms.actualMicros,
    },
    patch,
    by: refOf(ref),
    holder: ref.attemptId,
    tries: 0,
    until: 0,
    branch: null,
    final: null,
  };
}

function overlapText({ title, paths }: PublishTerms['overlaps'][number]): string {
  const shown = paths.slice(0, OVERLAP_PATHS).join(', ');
  const rest = paths.length > OVERLAP_PATHS ? ` and ${paths.length - OVERLAP_PATHS} more` : '';
  return `"${title}" in the same run also changes ${shown}${rest}. The two changes were made apart, so check them together.`;
}

function identityOf({ request }: StoredDelivery) {
  const { installationId, target, runId, assignmentId, patchSha256 } = request;
  return { installationId, target, runId, assignmentId, patchSha256 };
}

function effectKey(assignmentId: string): string {
  return `${assignmentId}:draft-pr`;
}

function refOf({ attemptId, fence }: AttemptRef): AttemptRef {
  return { attemptId, fence };
}

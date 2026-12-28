import {
  type ArtifactRef,
  type AttemptRef,
  CI_FIX_ROUNDS,
  CONTRACT_LIMITS,
  type PublishTerms,
  type Result,
  type SwarmCoordinator,
  type SwarmError,
} from '@agentkit-mcp/swarm';
import { canKeepPatch } from '@agentkit-mcp/swarm/credentials';
import {
  type CheckResult,
  createGitHubDelivery,
  DELIVERY_LIMITS,
  type DeliverRequest,
  type DeliveryFailure,
  type GitHubDeliveryRpc,
  type PullRequest,
} from '@agentkit-mcp/swarm-github/client';
import type { ContentStore } from './artifacts.js';

/** What the pull request says. Everything an agent wrote is its own claim. */
export interface PublishWork {
  /** Null when the agent changed no files, so there is nothing to publish. */
  patch: ArtifactRef | null;
  summary: string;
  evidence: string[];
  gaps: string[];
  /** Set when the agent ended a fix for failing checks: which one. Only such work is pushed again. */
  fixedRound?: number;
  /** The agent could not end its fix, and why. Nothing of it is pushed. */
  unfixed?: string;
}
/** How long the checks of a draft are waited for. */
export interface CiTiming {
  pollMs: number;
  /** For checks to appear after a push. A repository without CI ends after this. */
  graceMs: number;
  /** For the checks of one push to finish. */
  waitMs: number;
}
export const CI_TIMING: CiTiming = { pollMs: 60_000, graceMs: 120_000, waitMs: 30 * 60_000 };

/** How the publishing ended for good. */
type Final = { state: 'published'; url: string } | { state: 'none'; message: string; unclear: boolean };
export type Published =
  | Final
  /** Something about the checks of the draft that the result should say. */
  | { state: 'published'; url: string; note: string }
  | { state: 'later'; until: number }
  /** A check failed or a reviewer requested changes. Both share the same round. */
  | { state: 'fix'; url: string; round: number; checks: CheckResult[]; review?: string };

/** What became of the checks of an open draft. */
interface Follow {
  number: number;
  url: string;
  /** The last commit that this run put on the branch, and the patch it was made of. */
  head: string;
  patchSha256: string;
  rounds: number;
  /** Since when the checks of `head` are waited for, and when they are looked at next. */
  since: number;
  until: number;
  /** A fix is asked of the agent. Empty for review feedback alone. */
  failing: CheckResult[] | null;
  /** Keep the id and digest, never the text. Recheck both on a retry and before pushing. */
  review?: { id: number; sha256: string } | null;
  /** A push that may have left, so that a repeat sends exactly the same. */
  push: {
    patch: ArtifactRef;
    by: AttemptRef;
    tries: number;
    unclear?: boolean;
    report?: Pick<DeliverRequest, 'summary' | 'evidence' | 'gaps'>;
  } | null;
  /** Set once nothing more happens; `note` is what the result says about it. */
  done: { note: string | null } | null;
}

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
  /** Only for a run whose terms cover pushing fixes. Records of earlier releases have none. */
  ci?: Follow;
}

const PREFIX = 'delivery:';
const CAPABILITY = 'repo.publish_draft';
const UPDATE = 'repo.update_draft';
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
const NOT_FOLLOWED = 'The checks of the draft pull request were not followed to the end.';
const NEVER_FOLLOWED = 'The checks of the draft pull request were not followed.';
const AWAITED = 'The checks of the draft pull request were not followed, because other tasks wait for this result.';
const UNCLEAR_PUSH = 'It is unclear whether the fix for the failing checks was pushed. Look at the draft.';
/** Kept free in the summary for what became of the checks. */
const NOTE_CHARS = 1_000;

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
  private readonly timing: () => CiTiming;
  /** Deliveries under way in this process, by assignment. */
  private readonly running = new Map<string, { attemptId: string; answer: Promise<Result<Published>> }>();

  constructor(
    storage: DurableObjectStorage,
    coordinator: SwarmCoordinator,
    content: ContentStore,
    service: () => GitHubDeliveryRpc | undefined,
    waitMs: () => number,
    timing: () => CiTiming,
  ) {
    this.storage = storage;
    this.coordinator = coordinator;
    this.content = content;
    this.service = service;
    this.waitMs = waitMs;
    this.timing = timing;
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
      if (stored?.final?.state === 'published' && terms.mayUpdate) {
        if (terms.isAwaited) return { answer: { ...stored.final, note: AWAITED } };
        if (stored.ci) return { follow: stored };
        return { adopt: stored };
      }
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
    if (begun.follow) return this.follow(ref, terms, begun.follow, work);
    if (begun.adopt) return this.adopt(ref, terms, begun.adopt, work);
    if (begun.refusal) return this.refused(terms, begun.refusal);
    if (begun.answer) return { ok: true, ...begun.answer };
    const { grant, delivery } = begun;
    // Publishing again from here goes on with the checks, so the answer is asked for once more.
    const opened = (pull: PullRequest) => this.opened(ref, terms, delivery, pull, work);
    if (grant.effect === 'applied') {
      const known = this.applied(delivery, grant.receipt ?? '');
      return terms.mayUpdate ? this.adopt(ref, terms, delivery, work) : known;
    }

    // Only the call that began the effect can say that it did not happen.
    const isFirst = grant.effect === 'proceed';
    const service = this.service();
    if (!service)
      return this.none(delivery, isFirst, `This Swarm runtime is no longer connected to GitHub. ${DOWNLOAD}`);
    const github = createGitHubDelivery(service);
    if (!isFirst) {
      const seen = await github.reconcile(identityOf(delivery));
      if (!seen.ok) return this.failed(ref, terms, delivery, isFirst, seen);
      if (seen.pullRequest) return opened(seen.pullRequest);
    }
    const patch = await this.content.get(delivery.patch.id, delivery.patch.sha256);
    if (!patch) return this.none(delivery, isFirst, 'The saved change is missing or damaged.');
    // Recovery can resume a delivery queued before patches were checked on write.
    if (!canKeepPatch(patch)) return this.none(delivery, isFirst, 'The saved change may contain credentials.');
    // Asked in the turn in which the delivery starts, because the steps above take a while.
    const allowed = this.coordinator.authorize(ref, CAPABILITY);
    if (!allowed.ok) {
      this.settle(delivery, isFirst);
      return this.refused(terms, allowed.error);
    }
    const mayPublish = () => this.coordinator.authorize(ref, CAPABILITY).ok;
    const sent = await github.deliver({ ...delivery.request, patch }, mayPublish);
    if (sent.ok) return opened(sent.pullRequest);
    return this.failed(ref, terms, delivery, isFirst, sent);
  }

  /**
   * A draft that was recorded without its checks, as when its attempt was removed just after it opened.
   * They are followed from here, or the result says that they were not.
   */
  private async adopt(
    ref: AttemptRef,
    terms: PublishTerms,
    delivery: StoredDelivery,
    work: PublishWork,
  ): Promise<Result<Published>> {
    const final = this.stored(terms.assignmentId)?.final;
    const url = final?.state === 'published' ? final.url : '';
    const service = this.service();
    const seen = service && (await createGitHubDelivery(service).reconcile(identityOf(delivery)));
    const pull = seen?.ok && seen.pullRequest;
    // Another draft can reuse the branch and marker. Only the original receipt grants a repair target.
    if (pull && pull.url === url && url.endsWith(`/pull/${pull.number}`))
      return this.opened(ref, terms, delivery, pull, work);
    return { ok: true, state: 'published', url, note: NEVER_FOLLOWED };
  }

  /** Record the draft and, when its checks are followed, start to do so. */
  private opened(
    ref: AttemptRef,
    terms: PublishTerms,
    delivery: StoredDelivery,
    pull: PullRequest,
    work: PublishWork,
  ): Result<Published> | Promise<Result<Published>> {
    if (!terms.mayUpdate) return this.applied(delivery, pull.url);
    if (terms.isAwaited) {
      this.applied(delivery, pull.url);
      return { ok: true, state: 'published', url: pull.url, note: AWAITED };
    }
    const now = Date.now();
    this.storage.transactionSync(() => {
      this.applied(delivery, pull.url);
      this.update(terms.assignmentId, {
        ci: {
          number: pull.number,
          url: pull.url,
          head: pull.headSha,
          patchSha256: delivery.request.patchSha256,
          rounds: 0,
          since: now,
          until: 0,
          failing: null,
          push: null,
          done: null,
        },
      });
      this.record(ref, delivery, pull.url, 'waiting', NOT_FOLLOWED);
    });
    const stored = this.stored(terms.assignmentId);
    return stored ? this.follow(ref, terms, stored, work) : this.applied(delivery, pull.url);
  }

  /**
   * One step of following the checks of an open draft: look at them, ask the agent for a fix, or push
   * the one it made. Bounded in pushes and time, and it never fails the finished work.
   */
  private async follow(
    ref: AttemptRef,
    terms: PublishTerms,
    delivery: StoredDelivery,
    work: PublishWork,
  ): Promise<Result<Published>> {
    const ci = delivery.ci as Follow;
    const { assignmentId } = terms;
    const answer = (note: string | null): Result<Published> =>
      note ? { ok: true, state: 'published', url: ci.url, note } : { ok: true, state: 'published', url: ci.url };
    const later = (until: number): Result<Published> => ({ ok: true, state: 'later', until });
    const end = (note: string | null): Result<Published> => {
      this.storage.transactionSync(() => {
        this.follows(assignmentId, { done: { note }, failing: null, review: null, push: null });
        this.record(ref, delivery, ci.url, 'done', note);
      });
      return answer(note);
    };
    if (ci.done) return answer(ci.done.note);
    const stopBy = terms.workEndsAt - RESERVE_MS;
    const allowed = this.coordinator.authorize(ref, UPDATE);
    if (!allowed.ok) {
      const { code } = allowed.error;
      // A stop for good or the end of the time leaves the draft as it is. A pause waits.
      if (code !== 'cancelled' && code !== 'deadline_exceeded') return allowed;
      return end(NOT_FOLLOWED);
    }
    // Written on every step: an attempt that was replaced while GitHub answered could not tell the run that
    // it follows these checks, and without that a cancel or the time would take the finished work along.
    const reviews = terms.mayUpdate && terms.github.reviewFeedback === true;
    if (ci.review && !reviews) return end('This run cannot act on a review of the draft.');
    const under = ci.push?.unclear ? unclearPush(ci) : ci.failing ? unfinished(ci.failing, ci.review) : NOT_FOLLOWED;
    this.record(ref, delivery, ci.url, ci.push || ci.failing ? 'fixing' : 'waiting', under);
    if (ci.push) return this.push(ref, terms, delivery, ci.push, end);
    if (ci.failing) {
      const failed = named(ci.failing);
      if (work.unfixed)
        return end(
          ci.review
            ? `${under} ${work.unfixed}`
            : `Checks of the draft fail (${failed}) and were not fixed: ${work.unfixed}`,
        );
      if (Date.now() >= stopBy)
        return end(
          ci.review
            ? `${under} There was no time left.`
            : `Checks of the draft fail (${failed}). There was no time left to fix them.`,
        );
      // Anything but the end of this very fix gets the agent the task again, so half a change is never pushed.
      if (work.fixedRound !== ci.rounds) {
        // A replacement must still have permission to work on this exact draft.
        const seen = await this.inspect(delivery, ci, !!ci.review);
        if (ci.review) {
          if (
            !seen?.ok ||
            seen.review?.id !== ci.review.id ||
            seen.review.sha256 !== ci.review.sha256 ||
            seen.pullRequest.headSha !== ci.head
          ) {
            return end('The review of this draft could no longer be confirmed. The draft was left alone.');
          }
          return {
            ok: true,
            state: 'fix',
            url: ci.url,
            round: ci.rounds,
            checks: ci.failing,
            review: seen.review.text,
          };
        }
        if (seen && !seen.ok) {
          return end(`Checks of the draft fail (${failed}) and were not fixed: ${seen.error.message}.`);
        }
        if (
          !seen ||
          seen.pullRequest.number !== ci.number ||
          seen.pullRequest.state !== 'open' ||
          !seen.pullRequest.draft ||
          seen.pullRequest.headSha !== ci.head
        )
          return end('The original draft could no longer be confirmed. The draft was left alone.');
        return { ok: true, state: 'fix', url: ci.url, round: ci.rounds, checks: ci.failing };
      }
      if (!work.patch || work.patch.sha256 === ci.patchSha256) {
        if (ci.review) return end('A reviewer requested changes. The agent changed nothing further.');
        return end(`Checks of the draft still fail (${failed}). The agent changed nothing further.`);
      }
      const { summary, evidence, gaps } = newDelivery(ref, terms, work, work.patch).request;
      const push = { patch: work.patch, by: refOf(ref), tries: 0, report: { summary, evidence, gaps } };
      this.follows(assignmentId, { push, until: 0 });
      return this.push(ref, terms, delivery, push, end);
    }
    if (ci.until > Date.now() && ci.until < stopBy) return later(ci.until);
    const seen = await this.inspect(delivery, ci, reviews);
    if (!seen) return end(null);
    const { pollMs, graceMs, waitMs } = this.timing();
    const waited = Date.now() - ci.since;
    const again = (note: string): Result<Published> => {
      const until = Date.now() + pollMs;
      if (waited >= waitMs || until >= stopBy) return end(note);
      this.follows(assignmentId, { until });
      return later(until);
    };
    if (!seen.ok) {
      const note = `The checks of the draft could not be read: ${seen.error.message}.`;
      const isPassing = ['rate_limited', 'unavailable', 'outcome_unknown'].includes(seen.reason);
      return isPassing ? again(note) : end(note);
    }
    const { pullRequest, ci: state, checks } = seen;
    if (pullRequest.state !== 'open' || !pullRequest.draft) {
      return end('The pull request is not an open draft any more, so its checks were left to you.');
    }
    if (pullRequest.headSha !== ci.head) {
      return again('The branch of the draft holds a commit that this run did not put there, so it was left alone.');
    }
    const failed = checks.filter(({ outcome }) => outcome === 'failed');
    const failing = failed.filter(({ unfixable }) => !unfixable);
    const isRunning = checks.some(({ outcome }) => outcome === 'pending');
    const review = reviews && seen.review?.sha256 && seen.review;
    if (review || (state === 'failed' && !(isRunning && waited < waitMs))) {
      if (!review && failing.length === 0 && failed.length > 0) {
        const why = 'they were cancelled, wait for an approval, or failed before this change too';
        const note = `Checks of the draft fail (${named(failed)}), which no change here would fix: ${why}.`;
        return waited < graceMs ? again(note) : end(note);
      }
      if (ci.rounds >= CI_FIX_ROUNDS) {
        if (review) return end(`A reviewer requested more changes after ${ci.rounds} fixes. Check the draft yourself.`);
        return end(
          `Checks of the draft still fail (${named(failing)}) after ${ci.rounds} fixes. Look at them yourself.`,
        );
      }
      if (Date.now() >= stopBy)
        return end(
          review
            ? 'A reviewer requested changes. There was no time left.'
            : `Checks of the draft fail (${named(failing)}). There was no time left.`,
        );
      const round = ci.rounds + 1;
      const signature = review ? { id: review.id, sha256: review.sha256 } : null;
      this.storage.transactionSync(() => {
        this.follows(assignmentId, { rounds: round, failing, review: signature, until: 0 });
        this.record(ref, delivery, ci.url, 'fixing', unfinished(failing, signature));
      });
      return { ok: true, state: 'fix', url: ci.url, round, checks: failing, ...(review && { review: review.text }) };
    }
    // Checks take a moment to appear, and more may follow the first ones.
    if (waited < graceMs && (state === 'none' || state === 'passed')) return again('');
    if (state === 'none') return end(null);
    if (state === 'passed') return end('The checks of the draft pull request passed.');
    return again('The checks of the draft pull request had not finished in time.');
  }

  private async push(
    ref: AttemptRef,
    terms: PublishTerms,
    delivery: StoredDelivery,
    push: NonNullable<Follow['push']>,
    end: (note: string) => Result<Published>,
  ): Promise<Result<Published>> {
    const ci = delivery.ci as Follow;
    const { assignmentId } = terms;
    const stopBy = terms.workEndsAt - RESERVE_MS;
    // A call that was never answered may have put the fix on the branch, whatever is found out later.
    const wasUnclear = push.unclear === true;
    const giveUp = (note: string) => end(wasUnclear ? unclearPush(ci) : note);
    const fix = ci.review ? 'the requested change' : 'the fix for the failing checks';
    const service = this.service();
    if (!service) return giveUp('This Swarm runtime is no longer connected to GitHub, so the fix was not pushed.');
    const content = await this.content.get(push.patch.id, push.patch.sha256);
    if (!content) return giveUp('The saved fix is missing or damaged, so it was not pushed.');
    if (!canKeepPatch(content)) return giveUp('The saved fix may contain credentials, so it was not pushed.');
    const key = `${assignmentId}:ci-push:${ci.rounds}`;
    const grant = this.coordinator.beginEffect(ref, {
      key,
      capability: UPDATE,
      kind: 'branch_push',
      target: `${ci.url}/commits`,
      digest: push.patch.sha256,
    });
    if (!grant.ok) {
      if (grant.error.code === 'limit_reached') {
        const until = Date.now() + this.waitMs();
        if (until >= stopBy) return giveUp(`There was no time left to push ${fix}.`);
        return { ok: true, state: 'later', until };
      }
      return { ok: false, error: grant.error };
    }
    // Only the attempt that began the effect can say that it did not happen.
    const by = grant.effect === 'proceed' ? refOf(ref) : push.by;
    this.storage.transactionSync(() => {
      this.follows(assignmentId, { push: { ...push, by, unclear: true } });
      this.record(ref, delivery, ci.url, 'fixing', unclearPush(ci));
    });
    const { request } = delivery;
    const sent = await createGitHubDelivery(service).update(
      {
        ...request,
        ...push.report,
        patch: content,
        patchSha256: push.patch.sha256,
        openedPatchSha256: request.patchSha256,
        previousHead: ci.head,
        previousPatchSha256: ci.patchSha256,
        ...(ci.review ? { review: { ...ci.review, pullRequest: ci.number } } : { pullRequest: ci.number }),
      },
      () => this.coordinator.authorize(ref, UPDATE).ok,
    );
    if (sent.ok) {
      this.storage.transactionSync(() => {
        const receipt = `https://github.com/${request.target.repository}/commit/${sent.headSha}`;
        const outcome = sent.changed ? ({ status: 'applied', receipt } as const) : ({ status: 'absent' } as const);
        this.coordinator.settleEffect(by, key, outcome);
        if (sent.changed) {
          // Retain the opening patch identity for reconciliation. Only a confirmed push owns its report.
          if (push.report?.evidence[0]?.startsWith('Verification: ')) {
            delivery.request = { ...request, ...push.report };
            this.update(assignmentId, { request: delivery.request });
          }
          const next = { head: sent.headSha, patchSha256: push.patch.sha256, since: Date.now() };
          this.follows(assignmentId, {
            ...next,
            failing: null,
            review: null,
            push: null,
            until: Date.now() + this.timing().pollMs,
          });
          this.record(ref, delivery, ci.url, 'waiting', NOT_FOLLOWED);
        }
      });
      if (!sent.changed)
        return end(
          ci.review
            ? 'The requested change made no difference to the draft.'
            : 'Checks of the draft still fail. The fix changed nothing in the draft.',
        );
      const until = Date.now() + this.timing().pollMs;
      if (until >= stopBy) return end('The fix was pushed to the draft. There was no time left to see its checks.');
      return { ok: true, state: 'later', until };
    }
    const tries = push.tries + 1;
    const isPassing = ['rate_limited', 'unavailable', 'outcome_unknown', 'stopped'].includes(sent.reason);
    const until = Math.max(sent.retryAt ?? 0, Date.now() + this.waitMs() * 2 ** push.tries);
    const isUnclear = wasUnclear || sent.reason === 'outcome_unknown';
    if (isPassing && tries <= WAITS && until < stopBy) {
      this.coordinator.settleEffect(by, key, { status: 'unknown' });
      this.follows(assignmentId, { push: { ...push, by, tries, unclear: isUnclear } });
      return { ok: true, state: 'later', until };
    }
    this.coordinator.settleEffect(by, key, { status: isUnclear ? 'unknown' : 'absent' });
    if (isUnclear) return end(unclearPush(ci));
    return end(
      ci.review
        ? `The requested change was not pushed. ${sent.error.message}.`
        : `The fix for the failing checks was not pushed: ${sent.error.message}.`,
    );
  }

  /** What GitHub says about the draft, or null when this runtime cannot ask. */
  private inspect({ request }: StoredDelivery, { number, head }: Follow, reviews: boolean) {
    const service = this.service();
    if (!service) return null;
    const { installationId, userId, target } = request;
    const draft = {
      runId: request.runId,
      assignmentId: request.assignmentId,
      target,
      headSha: head,
      patchSha256: request.patchSha256,
    };
    return createGitHubDelivery(service).inspect({
      installationId,
      repositoryId: target.repositoryId,
      pullRequest: number,
      userId,
      baseSha: target.baseSha,
      ...(reviews ? { reviews: draft } : { ci: draft }),
    });
  }

  /** Tell the run what of the checks is under way, and what the result says if nothing more happens. */
  private record(
    ref: AttemptRef,
    delivery: StoredDelivery,
    url: string,
    phase: 'waiting' | 'fixing' | 'done',
    note: string | null,
  ): void {
    this.coordinator.followDraft(ref, phase, told(delivery, url, note));
  }

  private follows(assignmentId: string, change: Partial<Follow>): void {
    const ci = this.stored(assignmentId)?.ci;
    if (ci) this.update(assignmentId, { ci: { ...ci, ...change } });
  }

  /** What a refusal of the run means. Work that is over keeps its finished work, without a pull request. */
  private async refused({ assignmentId, mayUpdate }: PublishTerms, error: SwarmError): Promise<Result<Published>> {
    switch (error.code) {
      case 'cancelled':
      case 'deadline_exceeded': {
        const message = `The work was stopped before the pull request was opened. ${DOWNLOAD}${this.leftover(assignmentId)}`;
        const found = await this.look(assignmentId);
        if (found?.ok && found.state === 'published' && mayUpdate) return { ...found, note: NEVER_FOLLOWED };
        return found ?? { ok: true, state: 'none', message, unclear: false };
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
      return allowed.ok ? this.wait(terms, isAbsent, message, null) : this.refused(terms, allowed.error);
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
      // At once, because the attempt that asked may have been replaced. The run refuses this where it follows
      // no checks, and keeps what it already knows about them.
      this.coordinator.followFoundDraft(delivery.by, key, told(delivery, url, NEVER_FOLLOWED));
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
    ...(terms.isUnreviewed ? ['Not reviewed when this draft opened.'] : []),
    ...terms.overlaps.map(overlapText),
    ...(terms.isCostKnown ? [] : ['The cost is not final: some model calls or workspace time are not settled yet.']),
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

function overlapText({ title, paths, sameLocation }: PublishTerms['overlaps'][number]): string {
  const shown = paths.slice(0, OVERLAP_PATHS).join(', ');
  const rest = paths.length > OVERLAP_PATHS ? ` and ${paths.length - OVERLAP_PATHS} more` : '';
  const note = sameLocation
    ? 'Both patches edit the same lines or insert at the same position. Check for conflicts before merging.'
    : 'The two changes were made apart, so check them together.';
  return `"${title}" in the same run also changes ${shown}${rest}. ${note}`;
}

/** The summary of finished work whose draft is open, with what is left to say about its checks. */
function told({ request }: StoredDelivery, url: string, note: string | null): string {
  const open = `The draft pull request is open at ${url}.`;
  const summary = request.summary.slice(0, CONTRACT_LIMITS.summaryChars - NOTE_CHARS);
  return `${summary}\n\n${note ? `${open} ${note}`.slice(0, NOTE_CHARS - 2) : open}`;
}

function unfinished(checks: CheckResult[], review: Follow['review']): string {
  return review
    ? 'The reviewer’s requested changes were not pushed.'
    : `Checks of the draft fail (${named(checks)}) and were not fixed.`;
}

function unclearPush(ci: Follow): string {
  return ci.review ? 'It is unclear whether the requested change was pushed. Look at the draft.' : UNCLEAR_PUSH;
}

/** Names of checks come from the repository, so they are cut. */
function named(checks: CheckResult[]): string {
  const names = checks.slice(0, 3).map(({ name }) => name.slice(0, 60));
  const more = checks.length - names.length;
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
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

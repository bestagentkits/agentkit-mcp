import {
  isTerminalRunState,
  type RunAccess,
  type RunCommand,
  type RunRequest,
  type RunSnapshot,
  type SwarmError,
  type SwarmEvent,
  type SwarmRuntime,
} from '@agentkit-mcp/swarm';
import type { ArtifactService } from '../artifacts/artifact-service.js';
import { type AuditEvent, type AuditSink, durableCommit, recordDurably } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES, type Scope } from '../auth/scopes.js';
import { jobPrincipal, MAX_ACTIVE_JOBS_PER_OWNER } from '../modules/gateway/catalog-refresh-jobs.js';
import type { RunBudget } from '../modules/gateway/run-budget.js';
import { logFailure } from '../observability/log-line.js';
import type { SqlDatabase } from '../store/sql.js';
import type { JobOrigin } from '../tasks/job-store.js';
import { fail, failWith, notFound, type SwarmFailure, type SwarmResult } from './failure.js';
import {
  createGitHubAccess,
  type GitHubAccessOptions,
  type GitHubView,
  purgeGitHubSignIns,
  type ResolvedWork,
} from './github-access.js';
import { type RunBilling, SimulatedLedger } from './ledger.js';
import {
  DEFAULT_RETENTION,
  type ModelPreset,
  type RetentionSettings,
  SWARM_CONTENT_COST,
  SWARM_DUE_COST,
  SWARM_LIMITS,
  SWARM_MODEL_PRESET,
  SWARM_PURGE_COST,
  SWARM_RUN_COST,
  SWARM_WRITES_COST,
} from './limits.js';
import { createReconciler } from './reconciler.js';
import {
  type ContentView,
  contentView,
  createRunContent,
  type DataHandlingView,
  dataHandling,
  type RunFileBytes,
  type RunFileView,
} from './run-content.js';
import {
  capWithin,
  dayOf,
  leftToday,
  NO_OPERATOR_LIMITS,
  type OperatorLimits,
  raiseRefusal,
  usd,
} from './spend-limits.js';
import {
  capOf,
  createSwarmStore,
  type GatewayRunState,
  type RunFilter,
  type SpendApproval,
  type StoredRun,
} from './store.js';
import {
  digestOf,
  presetTermsOf,
  repeats,
  runRequest,
  type SwarmTerms,
  stillRunnable,
  termsOf,
  type WorkInput,
  type WorkStart,
} from './terms.js';

/** The owner used the stop of Swarm or the stop of every agent (ADR 0059). */
const OWNER_STOPPED = 'The owner stopped these agents';

export interface SwarmServiceDeps {
  db: SqlDatabase;
  audit: AuditSink;
  runtime: SwarmRuntime;
  now(): number;
  /** The OAuth client of the console: the only one a person may decide from. */
  deciderClientId: string;
  /** Defaults to the simulated ledger, the only implementation. */
  billing?: RunBilling;
  /** Where files of runs go. Without it runs work on text alone. */
  artifacts?: ArtifactService | undefined;
  retention?: RetentionSettings;
  /** What the operator lets runs cost. Defaults to no limit. */
  operatorLimits?: OperatorLimits;
  /** The model of new requests. Defaults to the shipped preset. */
  preset?: ModelPreset;
  /** Set with SWARM_GITHUB_ENABLED: repositories are then named, and checked against GitHub. */
  github?: GitHubAccessOptions | undefined;
}

export interface QuoteView {
  terms: SwarmTerms;
  dataHandling: DataHandlingView;
  /** Prices are simulated: nobody is charged. */
  simulated: true;
  approvalRequired: true;
  /** Why a start would be refused right now, if it would. */
  blockedBy: 'emergency_stopped' | 'run_limit' | null;
  limits: { runningRuns: number; concurrentWorkers: number; attempts: number; maxDurationMs: number };
}
export interface ApprovalView {
  approvalId: string;
  state: 'pending' | 'approved' | 'denied' | 'used' | 'expired';
  clientId: string;
  terms: SwarmTerms;
  dataHandling: DataHandlingView;
  simulated: true;
  runId: string | null;
  createdAt: number;
  expiresAt: number;
}
export interface RunView {
  runId: string;
  state: GatewayRunState;
  /** Whether the run is over. Only then is there a result. */
  finished: boolean;
  goal: string;
  profile: SwarmTerms['profile'];
  /** Only for the owner on the console, who decides over the run's content. */
  privacy?: SwarmTerms['privacy'];
  repository: string | null;
  clientId: string;
  reason: SwarmError | null;
  /** The runtime did not answer: this is the last known state. */
  stale: boolean;
  cancelRequested: boolean;
  pausedByOwner: boolean;
  spend: RunSnapshot['spend'] & { chargedMicros: number; simulated: true; noticePercent: number };
  assignments: Pick<RunSnapshot['assignments'][number], 'id' | 'title' | 'state' | 'attempts' | 'reason'>[];
  lastSeq: number;
  jobId: string | null;
  createdAt: number;
  updatedAt: number;
  deadlineAt: number;
  expiresAt: number;
  content: ContentView;
}
export type StartView =
  | { status: 'approval_required'; approval: ApprovalView }
  | { status: 'started'; replayed: boolean; run: RunView };
export interface EventsView {
  runId: string;
  state: GatewayRunState;
  finished: boolean;
  events: SwarmEvent[];
  /** Pass it as `after` to continue, also after a lost connection. */
  nextAfter: number;
  lastSeq: number;
}
export interface ResultView {
  runId: string;
  state: GatewayRunState;
  reason: SwarmError | null;
  assignments: Pick<
    RunSnapshot['assignments'][number],
    'id' | 'title' | 'state' | 'reason' | 'summary' | 'artifacts' | 'effects' | 'checkpoint'
  >[];
  /** Attached and delivered files. `ready` ones can be fetched with the artifact tools or a link. */
  files: RunFileView[];
  content: ContentView;
  spend: RunView['spend'];
  /** False while some usage is still unclear; the final charge may change until then. */
  spendSettled: boolean;
  expiresAt: number;
}
export type ControlInput =
  | { action: 'pause' | 'resume' | 'cancel' | 'purge'; requestId?: string | undefined }
  | { action: 'steer'; text: string; assignmentId?: string | undefined; requestId?: string | undefined };
export type OwnerInput =
  | { action: 'raise_cap'; capMicros: number }
  | { action: 'resolve_approval'; requestId: string; decision: 'approved' | 'denied' };
/** A limit to set, in micro-dollars. Left out it stays; null asks to remove it. */
export interface LimitsInput {
  perRunMicros?: number | null | undefined;
  perDayMicros?: number | null | undefined;
}
export interface LimitsView {
  /** The owner's limits; null is no limit. They apply to runs that start from now on. */
  perRunMicros: number | null;
  perDayMicros: number | null;
  /** What the gateway allows each owner a day; null is no limit. */
  gatewayPerDayMicros: number | null;
  /** What is left of the day under both; null without a limit for the day. */
  leftTodayMicros: number | null;
  /** When the UTC day ends and its limits start again. */
  dayEndsAt: number;
  simulated: true;
}
export interface LimitsLoweredView extends LimitsView {
  /** Runs that go on under the terms they started with, of those the caller may see. */
  workingRuns: Pick<RunView, 'runId' | 'goal' | 'state'>[];
  /** What the change means, in plain words. */
  message: string;
}
export interface PageInput {
  limit: number;
  offset: number;
}

interface Viewer {
  owner: string;
  filter: RunFilter;
  access: RunAccess;
  decides: boolean;
}

/**
 * Every Swarm operation, for the MCP tools and the REST routes alike.
 *
 * - An agent (a person's client, or a delegated one) sees and controls only the runs its own client
 *   and session started, with `swarm:read` and `swarm:run`. Anything else is `not_found`.
 * - Nothing may be spent until a person approved exactly these terms: with `swarm:manage`, from the
 *   console's client, on a token that can neither start runs nor invoke tools, and never from the
 *   client that asked. The same person sees all of their runs, raises caps, answers approval
 *   requests of a run and uses the emergency stop. Tool approval modes play no part in this.
 * - A run starts with the terms stored with its approval, never with presets that changed since.
 */
export function createSwarmService(deps: SwarmServiceDeps) {
  const { db, audit, runtime, now } = deps;
  const store = createSwarmStore(db);
  const github = deps.github && createGitHubAccess(db, now, deps.github);
  const billing = deps.billing ?? new SimulatedLedger(db, now);
  const retention = deps.retention ?? DEFAULT_RETENTION;
  const preset = deps.preset ?? SWARM_MODEL_PRESET;
  const operator = deps.operatorLimits ?? NO_OPERATOR_LIMITS;
  const content = createRunContent({
    db,
    audit,
    runtime,
    now,
    artifacts: deps.artifacts,
    retention,
    ownerClientId: deps.deciderClientId,
  });
  /** A run for a caller, without content it may not see any more. */
  const shown = (run: StoredRun, viewer: { decides: boolean }): RunView => ({
    ...viewOf(content.served(run, viewer.decides)),
    ...(viewer.decides ? { privacy: run.request.privacy } : {}),
  });
  const { reconcile, observe } = createReconciler({
    db,
    store,
    runtime,
    billing,
    audit,
    now,
    maxActiveJobs: MAX_ACTIVE_JOBS_PER_OWNER,
    sendFiles: content.send,
  });

  type Denied = { ok: false; error: SwarmFailure };

  /** Private work runs only on a model approved for it: the one of the stored terms, or of the preset. */
  function privateGate(privacy: SwarmTerms['privacy'], model = preset.model): Denied | null {
    const approved =
      preset.approvedForPrivate && model.provider === preset.model.provider && model.model === preset.model.model;
    return privacy === 'standard' || approved
      ? null
      : fail(
          'private_unavailable',
          'Private runs are not available yet: no AI model here is approved for private work',
        );
  }

  async function refused(principal: Principal | undefined, action: string, denied: Denied): Promise<Denied> {
    await audit.record(principal, {
      action: `swarm.${action}`,
      outcome: 'denied',
      detail: { reason: denied.error.code },
    });
    return denied;
  }

  function agentGate(principal: Principal | undefined, scope: Scope): Denied | Viewer {
    if (principal?.kind !== 'user' && principal?.kind !== 'delegated') {
      return fail('principal_not_allowed', 'This token does not act for a person');
    }
    if (!hasScope(principal, scope)) return missing(scope);
    const self = jobPrincipal(principal);
    return {
      owner: self.owner,
      filter: { owner: self.owner, client: self },
      access: { as: 'client', principal: self },
      decides: false,
    };
  }

  function deciderGate(principal: Principal | undefined): Denied | Viewer {
    if (principal?.kind !== 'user') return fail('principal_not_allowed', 'Only a person can do this');
    if (!hasScope(principal, SCOPES.swarmManage)) {
      return missing(SCOPES.swarmManage);
    }
    const agentToken = principal.scopes.some((scope) => scope === SCOPES.swarmRun || scope === SCOPES.mcpInvoke);
    if (agentToken || principal.clientId !== deps.deciderClientId) {
      return fail('separation_of_duties', 'This client cannot decide for the owner');
    }
    const owner = principal.subject;
    return { owner, filter: { owner }, access: { as: 'owner', owner }, decides: true };
  }

  /** The owner on the console, or else an agent holding `scope`. */
  function viewerOf(principal: Principal | undefined, scope: Scope): Denied | Viewer {
    const decider = deciderGate(principal);
    return 'owner' in decider ? decider : agentGate(principal, scope);
  }

  const committed = (principal: Principal, event: AuditEvent) => durableCommit(db, audit, principal, event);

  /** The run as it is now: asks the runtime unless the stored state is final or a moment old. */
  async function current(run: StoredRun): Promise<StoredRun> {
    const fresh = run.phase !== 'starting' && !run.ending && now() - run.checkedAt < SWARM_LIMITS.freshMs;
    const known = isFinished(run) || fresh ? run : await reconcile(run);
    // Its files are fetched, or its content deleted, while somebody looks.
    return isFinished(known) ? content.settle(known) : known;
  }

  /**
   * A run the caller may see. After the owner revoked a client, that client still learns what became of
   * its runs and what they cost (`stateOnly`), but their results and controls are the owner's alone.
   */
  async function visible(
    principal: Principal | undefined,
    scope: Scope,
    action: string,
    runId: string,
    { stateOnly = false } = {},
  ) {
    const viewer = viewerOf(principal, scope);
    if ('ok' in viewer) return refused(principal, action, viewer);
    const run = await store.run(viewer.filter, runId);
    if (!run) return notFound();
    if (run.withheld && !viewer.decides && !stateOnly) {
      return refused(principal, action, fail('access_revoked', 'The owner ended the access of this client to the run'));
    }
    return { viewer, run };
  }

  /** Cancel or revoke runs right away where the runtime answers; the scheduled pass does the rest. */
  async function endNow(runs: StoredRun[]): Promise<void> {
    for (const run of runs) {
      try {
        const ended = await reconcile(run);
        if (isFinished(ended)) await content.settle(ended);
      } catch (error) {
        logFailure('gateway.swarm', 'stop_deferred', error);
      }
    }
  }

  /** What a run would work on. Without GitHub connections a caller gives the whole target itself. */
  async function workOf(owner: string, input: WorkInput): Promise<SwarmResult<ResolvedWork>> {
    if (github) return github.resolve(owner, input);
    const { repository = null } = input;
    if (repository && !('provider' in repository)) return fail('invalid_request', 'The repository is incomplete');
    return ok({ instructions: input.instructions ?? input.goal, repository, installationId: null });
  }

  /** The approved terms, once GitHub confirmed that this person may still push to the repository. */
  async function confirmedTerms(
    owner: string,
    approval: SpendApproval,
  ): Promise<SwarmResult<{ terms: SwarmTerms; github?: RunRequest['github'] }>> {
    const { terms, installationId } = approval;
    if (!github && installationId !== null) {
      return fail('coding_unavailable', 'This gateway no longer works on repositories through GitHub');
    }
    if (!github || !terms.repository) return ok({ terms });
    if (installationId === null) return fail('approval_expired', 'The approval can no longer be used');
    const confirmed = await github.confirm(owner, { repository: terms.repository, installationId });
    if (!confirmed.ok) return confirmed;
    const { repository, userId } = confirmed.value;
    return ok({ terms: { ...terms, repository }, github: { installationId, userId } });
  }

  /**
   * Start approved work. Its cap is the approved one or, when the caller named none and less is left
   * under the limits, that smaller amount. Other starts can use up what was left in the meantime:
   * nothing is stored then, and everything that depends on the cap is worked out again.
   */
  async function startApproved(
    principal: Principal,
    input: { work: WorkStart; origin: JobOrigin; approval: SpendApproval },
  ): Promise<SwarmResult<StartView>> {
    const { work, approval } = input;
    const self = jobPrincipal(principal);
    const { owner } = self;
    const confirmed = await confirmedTerms(owner, approval);
    if (!confirmed.ok) return confirmed.error.retryable ? confirmed : refused(principal, 'run.start', confirmed);
    const runId = `swr_${bareUuid()}`;
    for (let attempt = 0; attempt < SWARM_LIMITS.startTries; attempt += 1) {
      const at = now();
      const allowance = await store.allowance(owner, at, operator);
      const cap = capWithin(allowance, work.capMicros, approval.terms.capMicros);
      let created = false;
      if (cap.ok) {
        const terms = { ...confirmed.value.terms, capMicros: cap.value };
        const request = runRequest(
          terms,
          { runId, principal: self, approvalId: approval.id, github: confirmed.value.github },
          at,
        );
        created = await store.insertRun(
          {
            request,
            digest: await digestOf(work, terms),
            key: work.idempotencyKey,
            origin: input.origin,
            leaseId: crypto.randomUUID(),
            approval,
            retention: approval.terms.retention,
            installationId: approval.installationId,
            allowance,
          },
          at,
          committed(principal, {
            action: 'swarm.run.start',
            outcome: 'success',
            target: runId,
            detail: { approvalId: approval.id, capMicros: cap.value },
          }),
        );
      }
      const run = await store.runByKey(self, work.idempotencyKey);
      if (run) return ok({ status: 'started', replayed: !created, run: shown(await current(run), { decides: false }) });
      if (await store.mayNotStart(owner)) return fail('emergency_stopped', OWNER_STOPPED);
      if ((await store.working(owner)).length >= SWARM_LIMITS.runningRunsPerOwner) {
        return fail('run_limit', 'Another run is still running');
      }
      if (approval.limitsVersion !== allowance.owner.version) return limitsChanged();
      if (!cap.ok) return cap;
      const still = await store.approval(owner, approval.id);
      if (still?.state !== 'approved' || now() >= still.expiresAt) {
        return fail('approval_expired', 'The approval can no longer be used');
      }
    }
    return fail('limit_reached', 'Many runs are starting at this moment. Nothing was started or spent');
  }

  async function limitsOf(owner: string): Promise<LimitsView> {
    const at = now();
    const allowance = await store.allowance(owner, at, operator);
    return {
      perRunMicros: allowance.owner.perRunMicros,
      perDayMicros: allowance.owner.perDayMicros,
      gatewayPerDayMicros: operator.perOwnerDayMicros,
      leftTodayMicros: leftToday(allowance),
      dayEndsAt: dayOf(at).to,
      simulated: true,
    };
  }

  /** The runs a new limit does not reach, and how to end them. */
  function workingUnder(runs: StoredRun[], viewer: Viewer): Pick<LimitsLoweredView, 'workingRuns' | 'message'> {
    const own = runs.filter((run) => viewer.decides || isOwn(run, viewer));
    const applies = 'This applies to runs that start from now on.';
    const [first] = own;
    const message = first
      ? `${applies} Run ${first.id} is still working under ${first.capMicros === null ? 'no limit' : `its limit of ${usd(capOf(first) ?? 0)}`}. Cancel it if it should end now.`
      : runs.length > 0
        ? `${applies} A run that another app started is still working. The person can end it on the Swarm page.`
        : applies;
    return {
      workingRuns: own.map((run) => {
        const { runId, goal, state } = shown(run, viewer);
        return { runId, goal, state };
      }),
      message,
    };
  }

  return {
    /** What a run would do, and its cap. Stores nothing and spends nothing. */
    async preview(principal: Principal | undefined, input: WorkInput): Promise<SwarmResult<QuoteView>> {
      // With GitHub connected the answer quotes the repository, so it takes the right to work on it.
      const reads = github && input.repository ? SCOPES.swarmRun : SCOPES.swarmRead;
      const viewer = viewerOf(principal, reads);
      if ('ok' in viewer) return refused(principal, 'preview', viewer);
      const unavailable = privateGate(input.privacy);
      if (unavailable) return unavailable;
      const cap = capWithin(
        await store.allowance(viewer.owner, now(), operator),
        input.capMicros,
        SWARM_LIMITS.defaultCapMicros,
      );
      if (!cap.ok) return cap;
      const self = principal && jobPrincipal(principal);
      const work = await workOf(viewer.owner, input);
      if (!work.ok) return work;
      const files = await content.attach(self ?? { owner: viewer.owner, clientId: '', grantId: null }, input.files);
      if (!files.ok) return files;
      const terms = termsOf(input, work.value, files.value, retention, preset, cap.value);
      const stopped = await store.mayNotStart(viewer.owner);
      const full = (await store.working(viewer.owner)).length >= SWARM_LIMITS.runningRunsPerOwner;
      return ok({
        terms,
        dataHandling: dataHandling(terms),
        simulated: true,
        approvalRequired: true,
        blockedBy: stopped ? 'emergency_stopped' : full ? 'run_limit' : null,
        limits: {
          runningRuns: SWARM_LIMITS.runningRunsPerOwner,
          concurrentWorkers: SWARM_LIMITS.maxConcurrentWorkers,
          attempts: SWARM_LIMITS.maxAttempts,
          maxDurationMs: SWARM_LIMITS.runCeilingMs,
        },
      });
    },

    /**
     * One call to ask, continue and recover. The first call of a key asks a person to approve; the
     * same call after they did starts the run; every later one returns that run. Presets that changed
     * in between never change what was approved: a request that no longer runs as shown is refused.
     */
    async start(
      principal: Principal | undefined,
      input: WorkStart,
      origin: JobOrigin,
    ): Promise<SwarmResult<StartView>> {
      const viewer = agentGate(principal, SCOPES.swarmRun);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'run.start', 'ok' in viewer ? viewer : notFound());
      }
      const self = jobPrincipal(principal);
      const key = input.idempotencyKey;
      const existing = await store.runByKey(self, key);
      if (existing) {
        return (await repeats(input, existing.requestDigest, presetTermsOf(existing.request)))
          ? ok({ status: 'started', replayed: true, run: shown(await current(existing), viewer) })
          : fail('idempotency_conflict', 'This idempotencyKey already started other work');
      }
      if (await store.mayNotStart(viewer.owner)) return fail('emergency_stopped', OWNER_STOPPED);
      let approval = await store.approvalByKey(self, key);
      const unavailable = privateGate(input.privacy, approval?.terms.model);
      if (unavailable) return unavailable;
      const allowance = await store.allowance(viewer.owner, now(), operator);
      if (!approval) {
        const cap = capWithin(allowance, input.capMicros, SWARM_LIMITS.defaultCapMicros);
        if (!cap.ok) return cap;
        const work = await workOf(viewer.owner, input);
        if (!work.ok) return work;
        const files = await content.attach(self, input.files);
        if (!files.ok) return files;
        const terms = termsOf(input, work.value, files.value, retention, preset, cap.value);
        const digest = await digestOf(input, terms);
        const id = `swa_${bareUuid()}`;
        await store.insertApproval(
          {
            principal: self,
            id,
            key,
            digest,
            terms,
            installationId: work.value.installationId,
            limitsVersion: allowance.owner.version,
          },
          now(),
          committed(principal, {
            action: 'swarm.approval.request',
            outcome: 'approval_required',
            target: id,
            detail: { capMicros: terms.capMicros, profile: terms.profile },
          }),
        );
        approval = await store.approvalByKey(self, key);
        if (!approval) return fail('too_many_approvals', 'Too many requests wait for a decision');
      }
      if (!(await repeats(input, approval.termsDigest, approval.terms))) {
        return fail('approval_mismatch', 'This differs from what the approval was asked for');
      }
      if (approval.state === 'denied') return fail('approval_denied', 'This request was refused or withdrawn');
      if (approval.state === 'used' || now() >= approval.expiresAt) {
        return fail('approval_expired', 'The approval can no longer be used');
      }
      // The runtime would refuse the run, and the approval would be used up for nothing.
      if (!stillRunnable(approval.terms, preset)) {
        return fail(
          'approval_expired',
          'The AI model, its prices or its limits changed since this was asked for. Nothing was started or spent',
        );
      }
      if (approval.limitsVersion !== allowance.owner.version) return limitsChanged();
      if (approval.state === 'pending') {
        return ok({ status: 'approval_required', approval: approvalView(approval, now()) });
      }
      return startApproved(principal, { work: input, origin, approval });
    },

    async status(principal: Principal | undefined, runId: string): Promise<SwarmResult<RunView>> {
      const found = await visible(principal, SCOPES.swarmRead, 'run.read', runId, { stateOnly: true });
      return 'ok' in found ? found : ok(shown(await current(found.run), found.viewer));
    },

    /** The caller's runs, newest first, as last known. */
    async list(principal: Principal | undefined, page: PageInput): Promise<SwarmResult<{ runs: RunView[] }>> {
      const viewer = viewerOf(principal, SCOPES.swarmRead);
      if ('ok' in viewer) return refused(principal, 'run.list', viewer);
      return ok({ runs: (await store.runs(viewer.filter, page)).map((run) => shown(run, viewer)) });
    },

    /** Events after a cursor. Reading them again, or from any earlier cursor, is always possible. */
    async events(
      principal: Principal | undefined,
      runId: string,
      page: { after: number; limit: number },
    ): Promise<SwarmResult<EventsView>> {
      const found = await visible(principal, SCOPES.swarmRead, 'run.events', runId);
      if ('ok' in found) return found;
      const run = content.served(await current(found.run), found.viewer.decides);
      const deleted = run.contentState === 'purging' || run.contentState === 'purged' || run.runtimePurge;
      if (deleted) return fail('content_deleted', 'The events of this run were deleted');
      const view = { runId, state: run.state, finished: isFinished(run) };
      if (!run.snapshot) return ok({ ...view, events: [], nextAfter: page.after, lastSeq: 0 });
      const answer = await runtime.events(found.viewer.access, runId, page);
      if (!answer.ok) return failWith(answer.error);
      return ok({
        ...view,
        events: answer.events,
        nextAfter: answer.events.at(-1)?.seq ?? page.after,
        lastSeq: answer.lastSeq,
      });
    },

    async result(principal: Principal | undefined, runId: string): Promise<SwarmResult<ResultView>> {
      const found = await visible(principal, SCOPES.swarmRead, 'run.result', runId);
      if ('ok' in found) return found;
      const run = content.served(await current(found.run), found.viewer.decides);
      if (!isFinished(run)) return fail('not_finished', `The run is ${run.state}`);
      const spend = spendOf(run);
      return ok({
        runId,
        state: run.state,
        reason: run.reason,
        assignments: (run.snapshot?.assignments ?? []).map(
          ({ id, title, state, reason, summary, artifacts, effects, checkpoint }) => ({
            id,
            title,
            state,
            reason,
            summary,
            artifacts,
            effects,
            checkpoint,
          }),
        ),
        files: await content.view(run),
        content: contentView(run),
        spend,
        spendSettled: isSpendSettled(run),
        expiresAt: run.expiresAt,
      });
    },

    /** The bytes of one file of a run, for the person on the console. An agent has the artifact tools. */
    async file(
      principal: Principal | undefined,
      runId: string,
      artifactId: string,
    ): Promise<SwarmResult<RunFileBytes>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'run.file', viewer);
      const run = await store.run(viewer.filter, runId);
      if (!run) return notFound();
      const file = await content.read(run, artifactId);
      if (file.ok) await audit.record(principal, { action: 'swarm.run.file', outcome: 'success', target: artifactId });
      return file;
    },

    async control(principal: Principal | undefined, runId: string, input: ControlInput): Promise<SwarmResult<RunView>> {
      const found = await visible(principal, SCOPES.swarmRun, `run.${input.action}`, runId);
      if ('ok' in found) return found;
      const { viewer } = found;
      const run = await current(found.run);
      if (input.action === 'purge') {
        if (!isFinished(run)) return fail('not_finished', `The run is ${run.state}: cancel it first to delete it now`);
        await audit.record(principal, { action: 'swarm.run.purge', outcome: 'success', target: runId });
        return ok(shown(await content.delete(run), viewer));
      }
      if (isFinished(run)) {
        return input.action === 'cancel' ? ok(shown(run, viewer)) : fail('state_conflict', `The run is ${run.state}`);
      }
      const recorded = () =>
        audit.record(principal, { action: `swarm.run.${input.action}`, outcome: 'success', target: runId });
      if (input.action === 'cancel') {
        // Stored first: it happens even when the runtime does not answer now.
        await store.requestCancel(run, now());
        await recorded();
        const ending = await store.run(viewer.filter, runId);
        return ok(shown(ending ? await current(ending) : run, viewer));
      }
      if (run.phase === 'starting') return fail('state_conflict', 'The run has not started yet');
      if (input.action === 'resume' && run.ownerPaused && !viewer.decides) {
        return fail('owner_paused', 'The owner paused this run');
      }
      // Prefixed, so an agent can never use up the id of a cancel, a revocation or an owner's request.
      const commandId = `${viewer.decides ? 'owner' : 'client'}:${input.requestId ?? crypto.randomUUID()}`;
      const command: RunCommand =
        input.action === 'steer'
          ? {
              kind: 'steer',
              commandId,
              assignmentId: input.assignmentId ?? run.request.assignments[0]?.id ?? '',
              text: input.text,
            }
          : { kind: input.action, commandId };
      if (input.action === 'pause' && viewer.decides) await store.setOwnerPaused(run, true);
      const answer = await runtime.command(viewer.access, runId, command);
      if (!answer.ok) return failWith(answer.error);
      if (input.action === 'resume' && viewer.decides) await store.setOwnerPaused(run, false);
      if (input.action === 'resume' && !viewer.decides && (await store.run(viewer.filter, runId))?.ownerPaused) {
        // The owner paused while this request was on its way, and the owner's pause wins.
        const paused = await runtime.command({ as: 'owner', owner: viewer.owner }, runId, {
          kind: 'pause',
          commandId: `owner:${crypto.randomUUID()}`,
        });
        if (!paused.ok) return failWith(paused.error);
        await observe(run, paused.run);
        return fail('owner_paused', 'The owner paused this run');
      }
      await recorded();
      return ok(shown(await observe(run, answer.run), viewer));
    },

    /** Decisions about money and external effects of a running run, for the owner alone. */
    async decide(principal: Principal | undefined, runId: string, input: OwnerInput): Promise<SwarmResult<RunView>> {
      const action = `run.${input.action}`;
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, action, viewer);
      const stored = await store.run(viewer.filter, runId);
      if (!stored) return notFound();
      const run = await current(stored);
      if (run.phase !== 'running' || run.ending) return fail('state_conflict', 'The run is not running');
      let command: RunCommand;
      let detail: AuditEvent['detail'];
      if (input.action === 'raise_cap') {
        const { capMicros } = input;
        if (run.capMicros === null) return fail('invalid_request', 'This run has no limit to raise');
        if (capMicros < run.capMicros || capMicros > SWARM_LIMITS.maxCapMicros) {
          return fail(
            'invalid_request',
            `The new cap must be above ${run.capMicros} and at most ${SWARM_LIMITS.maxCapMicros}`,
          );
        }
        if (capMicros === run.capMicros) return ok(shown(run, viewer));
        const spend = spendOf(run);
        const used = spend.actualMicros + spend.heldMicros + spend.unknownMicros;
        if (capMicros > (spend.capMicros ?? run.capMicros) && capMicros <= used) {
          return fail('invalid_request', `The run already used ${used}; a new cap must be above that to continue it`);
        }
        const held = (await billing.lookup(runId))?.capMicros ?? run.capMicros;
        // What is already held stays held, so repeating a raise the runtime missed is never refused here.
        const over =
          capMicros > held &&
          raiseRefusal(await store.allowance(viewer.owner, run.createdAt, operator, runId), {
            heldMicros: held,
            capMicros,
          });
        if (over) return over;
        detail = { fromMicros: run.capMicros, capMicros };
        command = { kind: 'raise_cap', commandId: `cap:${capMicros}`, capMicros, approvalId: `cap:${capMicros}` };
      } else {
        const { requestId, decision } = input;
        detail = { requestId, decision };
        command = { kind: 'resolve_approval', commandId: `approval:${requestId}`, requestId, decision };
      }
      await recordDurably(db, audit, principal, {
        action: `swarm.${action}`,
        outcome: 'allowed',
        target: runId,
        detail,
      });
      if (input.action === 'raise_cap') {
        // The hold grows first, so the runtime never spends above what is held.
        const within = { startedAt: run.createdAt, operator };
        const raised = await billing.raise({ runId, capMicros: input.capMicros, within });
        if (!raised.ok) return failWith(raised.error);
      }
      const answer = await runtime.command(viewer.access, runId, command);
      if (!answer.ok) return failWith(answer.error);
      if (input.action === 'raise_cap') await store.setCap(run, input.capMicros);
      return ok(shown(await observe(run, answer.run), viewer));
    },

    async approvals(
      principal: Principal | undefined,
      page: PageInput,
    ): Promise<SwarmResult<{ approvals: ApprovalView[] }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'approval.list', viewer);
      const waiting = await store.pendingApprovals(viewer.owner, page, now());
      return ok({ approvals: waiting.map((approval) => approvalView(approval, now())) });
    },

    /** Approve or refuse a request to spend. Repeating the same decision changes nothing. */
    async decideApproval(
      principal: Principal | undefined,
      approvalId: string,
      decision: 'approved' | 'denied',
    ): Promise<SwarmResult<ApprovalView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'approval.decide', 'ok' in viewer ? viewer : notFound());
      }
      const approval = await store.approval(viewer.owner, approvalId);
      if (!approval) return notFound('approval');
      if (approval.clientId === principal.clientId) {
        return refused(principal, 'approval.decide', fail('self_approval', 'A client cannot approve its own request'));
      }
      if (approval.state === 'pending' && now() < approval.expiresAt) {
        if (decision === 'approved' && (await store.mayNotStart(viewer.owner))) {
          return fail('emergency_stopped', 'Swarm is stopped');
        }
        await store.decideApproval(
          approval,
          { state: decision, by: principal.subject },
          now(),
          committed(principal, {
            action: 'swarm.approval.decide',
            outcome: 'success',
            target: approvalId,
            detail: { decision, capMicros: approval.terms.capMicros, requestedBy: approval.clientId },
          }),
        );
      }
      const decided = (await store.approval(viewer.owner, approvalId)) ?? approval;
      if (decided.state === 'pending') {
        return now() < decided.expiresAt ? limitsChanged() : fail('approval_expired', 'This request has expired');
      }
      const effective = decided.state === 'used' ? 'approved' : decided.state;
      return effective === decision
        ? ok(approvalView(decided, now()))
        : fail('already_decided', `This request was already ${effective}`);
    },

    async controls(principal: Principal | undefined): Promise<SwarmResult<{ stoppedAt: number | null }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'controls.read', viewer);
      return ok({ stoppedAt: await store.stoppedAt(viewer.owner) });
    },

    /** The limits that apply to the owner's next run. */
    async limits(principal: Principal | undefined): Promise<SwarmResult<LimitsView>> {
      const viewer = viewerOf(principal, SCOPES.swarmRead);
      if ('ok' in viewer) return refused(principal, 'limits.read', viewer);
      return ok(await limitsOf(viewer.owner));
    },

    /**
     * Set a limit that is new or smaller, at once: for the person, and for an agent they told to. It
     * never makes one larger, also not when two callers change limits together. Runs that already work
     * keep their terms, and approvals that were not used yet no longer count.
     */
    async lowerLimits(principal: Principal | undefined, input: LimitsInput): Promise<SwarmResult<LimitsLoweredView>> {
      const viewer = viewerOf(principal, SCOPES.swarmRun);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'limits.lower', 'ok' in viewer ? viewer : notFound());
      }
      const { owner } = viewer;
      for (let attempt = 0; attempt < SWARM_LIMITS.startTries; attempt += 1) {
        const { owner: from } = await store.allowance(owner, now(), operator);
        const { perRunMicros = from.perRunMicros, perDayMicros = from.perDayMicros } = input;
        if (loosens(from.perRunMicros, perRunMicros) || loosens(from.perDayMicros, perDayMicros)) {
          return refused(
            principal,
            'limits.lower',
            fail('limit_not_lowered', 'This would raise or remove a limit. Nothing changed'),
          );
        }
        const same = perRunMicros === from.perRunMicros && perDayMicros === from.perDayMicros;
        const done =
          same ||
          (await store.setLimits(
            owner,
            { perRunMicros, perDayMicros, version: from.version },
            now(),
            committed(principal, {
              action: 'swarm.limits.lower',
              outcome: 'success',
              detail: {
                fromPerRunMicros: from.perRunMicros,
                fromPerDayMicros: from.perDayMicros,
                perRunMicros,
                perDayMicros,
              },
            }),
          ));
        if (done) return ok({ ...(await limitsOf(owner)), ...workingUnder(await store.working(owner), viewer) });
      }
      return fail('limit_reached', 'The limits are being changed at this moment. Nothing changed');
    },

    /** The GitHub account of the owner. Only the person sees or changes it, from the console. */
    async github(principal: Principal | undefined): Promise<SwarmResult<GitHubView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'github.read', viewer);
      return github ? ok(await github.view(viewer.owner)) : notFound('connection');
    },

    async connectGitHub(principal: Principal | undefined): Promise<SwarmResult<{ url: string }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'github.connect', viewer);
      return github ? github.begin(viewer.owner) : notFound('connection');
    },

    async completeGitHub(
      principal: Principal | undefined,
      input: { code: string; state: string },
    ): Promise<SwarmResult<GitHubView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'github.connect', 'ok' in viewer ? viewer : notFound());
      }
      if (!github) return notFound('connection');
      const done = await github.complete(
        viewer.owner,
        input,
        committed(principal, { action: 'swarm.github.connect', outcome: 'success' }),
      );
      return done.ok ? done : refused(principal, 'github.connect', done);
    },

    /** Runs that already started go on; no new one can name a repository. */
    async disconnectGitHub(principal: Principal | undefined): Promise<SwarmResult<GitHubView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'github.disconnect', 'ok' in viewer ? viewer : notFound());
      }
      if (!github) return notFound('connection');
      const commit = committed(principal, { action: 'swarm.github.disconnect', outcome: 'success' });
      return ok(await github.disconnect(viewer.owner, commit));
    },

    /** End all runs, void all approvals and block new starts until {@link liftStop}. */
    async stopAll(principal: Principal | undefined): Promise<SwarmResult<{ stoppedAt: number | null; runs: number }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'emergency_stop', 'ok' in viewer ? viewer : notFound());
      }
      const { owner } = viewer;
      await store.revoke(
        { owner, by: principal.subject, filesTo: deps.deciderClientId },
        now(),
        committed(principal, { action: 'swarm.emergency_stop', outcome: 'success' }),
      );
      const runs = await store.working(owner);
      await endNow(runs);
      return ok({ stoppedAt: await store.stoppedAt(owner), runs: runs.length });
    },

    /** Tell the runtime at once about the runs a stop of every agent marked to end. */
    async endStopped(owner: string): Promise<void> {
      await endNow((await store.working(owner)).filter((run) => run.ending !== null));
    },

    async liftStop(principal: Principal | undefined): Promise<SwarmResult<{ stoppedAt: number | null }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'emergency_stop.lift', 'ok' in viewer ? viewer : notFound());
      }
      await store.liftStop(
        viewer.owner,
        now(),
        committed(principal, { action: 'swarm.emergency_stop.lift', outcome: 'success' }),
      );
      return ok({ stoppedAt: await store.stoppedAt(viewer.owner) });
    },

    /** End the runs of one client and void its approvals, for example after signing it out. */
    async revokeClient(principal: Principal | undefined, clientId: string): Promise<SwarmResult<{ runs: number }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'client.revoke', 'ok' in viewer ? viewer : notFound());
      }
      const { owner } = viewer;
      await store.revoke(
        { owner, clientId, by: principal.subject, filesTo: deps.deciderClientId },
        now(),
        committed(principal, { action: 'swarm.client.revoke', outcome: 'success', target: clientId }),
      );
      const runs = await store.working(owner, clientId);
      await endNow(runs);
      return ok({ runs: runs.length });
    },

    /**
     * The scheduled pass: pick up unfinished runs nobody looks at, store or delete the content of
     * finished ones, then delete old records. Whatever does not fit waits for the next pass.
     */
    async maintain(budget: RunBudget): Promise<{ reconciled: number; failed: number; purged: number }> {
      const done = { reconciled: 0, failed: 0, purged: 0 };
      if (!budget.canAfford(SWARM_DUE_COST)) return done;
      budget.charge(SWARM_DUE_COST);
      for (const run of await store.due(now() - SWARM_LIMITS.reconcileAfterMs, SWARM_LIMITS.reconcileBatch)) {
        if (!budget.canAfford(SWARM_RUN_COST)) break;
        budget.charge(SWARM_RUN_COST);
        try {
          await reconcile(run);
          done.reconciled += 1;
        } catch (error) {
          logFailure('gateway.swarm', 'reconcile_failed', error);
          done.failed += 1;
          await store
            .defer(run, now())
            .catch((failure: unknown) => logFailure('gateway.swarm', 'defer_failed', failure));
        }
      }
      if (budget.canAfford(SWARM_DUE_COST)) {
        budget.charge(SWARM_DUE_COST);
        let waiting = await content.due(SWARM_LIMITS.contentBatch);
        while (waiting.length > 0) {
          for (const run of waiting) {
            if (!budget.canAfford(SWARM_CONTENT_COST)) break;
            budget.charge(SWARM_CONTENT_COST);
            try {
              await content.advance(run);
            } catch (error) {
              logFailure('gateway.swarm', 'content_failed', error);
              done.failed += 1;
            }
          }
          if (!budget.canAfford({ ...SWARM_CONTENT_COST, queries: SWARM_CONTENT_COST.queries + 1 })) break;
          budget.charge(SWARM_DUE_COST);
          waiting = await content.due(SWARM_LIMITS.contentBatch);
        }
      }
      if (deps.artifacts && budget.canAfford(SWARM_WRITES_COST)) {
        budget.charge(SWARM_WRITES_COST);
        try {
          const { left } = await deps.artifacts.checkWrites(SWARM_LIMITS.writeBatch, SWARM_LIMITS.contentWriteWatchMs);
          done.failed += left;
        } catch (error) {
          logFailure('gateway.swarm', 'writes_unchecked', error);
          done.failed += 1;
        }
      }
      if (budget.canAfford(SWARM_PURGE_COST)) {
        budget.charge(SWARM_PURGE_COST);
        done.purged = await store.purge(now(), retention.recordsMs, SWARM_LIMITS.purgeBatch);
      }
      if (budget.canAfford(SWARM_DUE_COST)) {
        budget.charge(SWARM_DUE_COST);
        done.purged += await purgeGitHubSignIns(db, now(), SWARM_LIMITS.purgeBatch);
      }
      return done;
    },
  };
}
export type SwarmService = ReturnType<typeof createSwarmService>;

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
const missing = (scope: Scope): { ok: false; error: SwarmFailure } => {
  const denied = fail('insufficient_scope', `This needs ${scope}`);
  return { ok: false, error: { ...denied.error, scope } };
};
/** Whether `to` allows more than `from`; null is no limit. */
const loosens = (from: number | null, to: number | null) => from !== null && (to === null || to > from);
const limitsChanged = () =>
  fail('approval_expired', 'The spending limits were changed since this was asked for. Nothing was started or spent');
const isOwn = (run: StoredRun, { filter: { client } }: Viewer) =>
  run.clientId === client?.clientId && run.grantId === client.grantId;
const bareUuid = () => crypto.randomUUID().replaceAll('-', '');

const isFinished = (run: StoredRun) => run.phase === 'reconciling' || run.phase === 'ended';

function spendOf(run: StoredRun): RunView['spend'] {
  const cap = capOf(run);
  const spend = run.snapshot?.spend ?? {
    capMicros: cap,
    actualMicros: 0,
    heldMicros: 0,
    unknownMicros: 0,
    remainingMicros: cap,
  };
  const { actualMicros, heldMicros, unknownMicros } = spend;
  return {
    ...spend,
    // Shown as it is charged, also when the runtime wrongly reports that the run has no cap.
    capMicros: cap,
    remainingMicros:
      cap === null ? null : (spend.remainingMicros ?? Math.max(0, cap - actualMicros - heldMicros - unknownMicros)),
    chargedMicros: cap === null ? actualMicros : Math.min(actualMicros, cap),
    simulated: true,
    noticePercent: run.noticePercent,
  };
}

/** Whether the charge is final. */
function isSpendSettled(run: StoredRun): boolean {
  if (run.phase !== 'ended') return false;
  const { capMicros, chargedMicros, unknownMicros } = spendOf(run);
  // Without a cap nothing bounds what a run spent after its last report, so only a final report settles it.
  const reported = run.snapshot !== null && isTerminalRunState(run.snapshot.state);
  if (capMicros === null && run.submittedAt !== null && !reported) return false;
  // Once the whole cap is charged, usage that is still unclear cannot change the charge.
  return unknownMicros === 0 || chargedMicros === capMicros;
}

function viewOf(run: StoredRun): RunView {
  const { request, snapshot } = run;
  return {
    runId: run.id,
    state: run.state,
    finished: isFinished(run),
    goal: request.goal,
    profile: request.profile,
    repository: request.assignments[0]?.target?.repository ?? null,
    clientId: run.clientId,
    reason: run.reason,
    stale: !isFinished(run) && run.reason?.code === 'runtime_unavailable',
    cancelRequested: run.ending === 'cancel' || run.ending === 'revoke' || snapshot?.cancelRequested === true,
    pausedByOwner: run.ownerPaused,
    spend: spendOf(run),
    assignments: (snapshot?.assignments ?? []).map(({ id, title, state, attempts, reason }) => ({
      id,
      title,
      state,
      attempts,
      reason,
    })),
    lastSeq: run.lastSeq,
    jobId: run.jobId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    deadlineAt: run.deadlineAt,
    expiresAt: run.expiresAt,
    content: contentView(run),
  };
}

function approvalView(approval: SpendApproval, now: number): ApprovalView {
  const open = approval.state === 'pending' || approval.state === 'approved';
  return {
    approvalId: approval.id,
    state: open && now >= approval.expiresAt ? 'expired' : approval.state,
    clientId: approval.clientId,
    terms: approval.terms,
    dataHandling: dataHandling(approval.terms),
    simulated: true,
    runId: approval.runId,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
  };
}

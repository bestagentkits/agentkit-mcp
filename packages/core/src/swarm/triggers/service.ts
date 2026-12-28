import * as z from 'zod/v4';
import { sha256Hex } from '../../artifacts/artifact-service.js';
import { type AuditSink, durableCommit } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { RateLimiter } from '../../modules/gateway/rate-limit.js';
import type { SqlDatabase } from '../../store/sql.js';
import { fail, notFound, type SwarmResult } from '../failure.js';
import { checkedConnector, type GitHubConnector } from '../github-connection.js';
import { accessUnchanged } from '../github-installation.js';
import { SWARM_LIMITS } from '../limits.js';
import type { PageInput, SwarmService } from '../service.js';
import { inputsFor } from '../terms.js';
import { isPersonOnConsole } from '../viewer.js';
import { type CommentAbility, createStatusComments, type StatusComments } from './comments.js';
import { type GitHubDelivery, TRIGGER_KINDS } from './github-delivery.js';
import {
  decideTrigger,
  type IgnoreReason,
  type RefuseReason,
  type Screened,
  screenDelivery,
  type TriggerRule,
  triggerLimit,
} from './policy.js';
import { createTriggerStore, type IntentKey, intentRunKey, type StoredRule, triggerClientId } from './store.js';

const DAY_MS = 86_400_000;
const login = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
  .transform((value) => value.toLowerCase());
const amount = z.number().int().min(1).max(SWARM_LIMITS.largestLimitMicros);

export const TriggerInput = z
  .object({
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
    triggers: z.array(z.enum(TRIGGER_KINDS)).min(1).max(TRIGGER_KINDS.length).default(['labeled', 'comment']),
    /** Besides the owner's own GitHub account. */
    actors: z.array(login).max(20).default([]),
    /** Defaults to the owner's own login. */
    assignee: login.optional(),
    perRunMicros: amount,
    perDayMicros: amount,
    perMonthMicros: amount
      .optional()
      .describe('Full caps of triggered runs in a UTC month. Omit for no monthly rule limit.'),
    expiresInDays: z.number().int().min(1).max(90).default(30),
    /**
     * On by default: the rule's runs may push fixes for failing checks to their drafts. False keeps
     * them to opening drafts.
     */
    updatesDraft: z.boolean().default(true),
    /** Left out, only an estimate is given and nothing is stored. */
    activate: z.boolean().default(false),
  })
  .strict()
  .refine((input) => input.perDayMicros >= input.perRunMicros, {
    path: ['perDayMicros'],
    message: 'The limit for a day must hold at least one run',
  })
  .refine((input) => input.perMonthMicros === undefined || input.perMonthMicros >= input.perRunMicros, {
    path: ['perMonthMicros'],
    message: 'The limit for a month must hold at least one run',
  });
export type TriggerInput = z.input<typeof TriggerInput>;

export type TriggerView = Omit<StoredRule, 'owner' | 'githubUserId' | 'installationId'>;
const viewOf = ({ owner: _, githubUserId: __, installationId: ___, ...view }: StoredRule): TriggerView => view;

/** What a failing App or gateway is called, so that it is not read as a person without access. */
const CONFIRM_FAILURES: Record<string, { reason: string; retryable: boolean }> = {
  unavailable: { reason: 'github_unavailable', retryable: true },
  rate_limited: { reason: 'github_unavailable', retryable: true },
  installation_suspended: { reason: 'app_suspended', retryable: false },
  permission_missing: { reason: 'app_permission_missing', retryable: false },
  not_configured: { reason: 'github_not_configured', retryable: true },
};

export interface TriggerQuote {
  /** Null after a dry run. */
  trigger: TriggerView | null;
  estimate: {
    perRunMicros: number;
    perDayMicros: number;
    perMonthMicros?: number;
    reservedThisMonthMicros?: number;
    runsPerDay: number;
    model: string;
    simulated: true;
  };
  /** What the owner's limits say now. A trigger never asks: what would need a person is refused. */
  decision: { wouldStart: boolean; blockedBy: string | null; why?: string };
  /** Runs of a rule may push fixes for failing checks to their draft, if the person agrees to that. */
  updatesDraft: boolean;
  /** Whether a status comment can be written on issues of this repository. */
  comments: CommentAbility;
}

export type DeliveryOutcome =
  | { outcome: 'started' | 'linked'; runId: string }
  | { outcome: 'duplicate'; runId: string | null }
  | { outcome: 'ignored'; reason: IgnoreReason | 'no_rule' }
  | { outcome: 'refused'; reason: RefuseReason | string; retryable: boolean };

export interface TriggerServiceDeps {
  db: SqlDatabase;
  audit: AuditSink;
  now(): number;
  deciderClientId: string;
  swarm: SwarmService;
  github: GitHubConnector;
  rateLimiter: RateLimiter;
  comments?: StatusComments;
  /** The one account this gateway is pinned to, when it is (`GATEWAY_OWNER_SUBJECT`). */
  ownerSubject?: string | undefined;
}

/**
 * Which GitHub events may start work (ADR 0070). A person on the console makes a rule for a
 * repository; a delivery that passes it starts a run of that person through the one start path, with
 * the rule's limit, and only when that start needs no question.
 */
export function createTriggerService(deps: TriggerServiceDeps) {
  const { db, audit, now, swarm } = deps;
  const comments = deps.comments ?? createStatusComments({ db, now, connector: undefined, consoleUrl: '' });
  const store = createTriggerStore(db);
  const connector = checkedConnector(deps.github);

  const runner = (rule: Pick<TriggerRule, 'id' | 'owner'>): Principal => ({
    subject: rule.owner,
    clientId: triggerClientId(rule.id),
    scopes: [SCOPES.swarmRead, SCOPES.swarmRun],
    expiresAt: 0,
    kind: 'user',
  });

  function person(principal: Principal | undefined): SwarmResult<Principal> {
    if (!principal || !isPersonOnConsole(principal, deps.deciderClientId) || !hasScope(principal, SCOPES.swarmManage)) {
      return fail('separation_of_duties', 'Only the person on the console manages triggers');
    }
    return { ok: true, value: principal };
  }

  const connectedUser = async (owner: string) =>
    (await db
      .prepare('SELECT github_user_id AS userId, login FROM swarm_github_accounts WHERE owner = ?')
      .bind(owner)
      .first<{ userId: number; login: string }>()) ?? null;

  const committed = (principal: Principal, action: string, target: string, rule?: TriggerRule) =>
    durableCommit(db, audit, principal, {
      action: `swarm.trigger.${action}`,
      outcome: 'success',
      target,
      ...(rule && {
        detail: {
          perRunMicros: rule.perRunMicros,
          perDayMicros: rule.perDayMicros,
          perMonthMicros: rule.perMonthMicros ?? null,
        },
      }),
    });

  async function create(principal: Principal | undefined, sent: TriggerInput): Promise<SwarmResult<TriggerQuote>> {
    const who = person(principal);
    if (!who.ok) return who;
    const input = TriggerInput.parse(sent);
    const owner = who.value.subject;
    const account = await connectedUser(owner);
    if (!account) return fail('github_not_connected', 'Connect GitHub on the Swarm page first');
    const checkingAt = now();
    const found = await connector.resolve({
      userId: account.userId,
      repository: input.repository,
      issue: null,
      baseBranch: null,
    });
    if (!found.ok) return fail('repository_not_allowed', found.error.message);
    const id = `swt_${crypto.randomUUID().replaceAll('-', '')}`;
    const preview = await swarm.preview(
      runner({ id, owner }),
      inputsFor(true).preview.parse({
        goal: 'Resolve a GitHub issue',
        profile: 'coding',
        repository: { repository: found.target.repository },
        capMicros: input.perRunMicros,
      }),
      true,
    );
    if (!preview.ok) return preview;
    const { model } = preview.value.terms.model;
    // The approval comes first: a run that works now must not hide that this limit would need one.
    const blockedBy = preview.value.approvalRequired ? 'approval_required' : preview.value.blockedBy;
    // Replacing a rule cannot reset the reservations already made for this repository.
    const reserved = await store.reserved(owner, found.target.repositoryId, now());
    const reason = blockedBy ?? triggerLimit(input, reserved);
    const { perMonthMicros } = input;
    const quote: TriggerQuote = {
      trigger: null,
      estimate: {
        perRunMicros: input.perRunMicros,
        perDayMicros: input.perDayMicros,
        ...(perMonthMicros !== undefined && {
          perMonthMicros,
          reservedThisMonthMicros: reserved.reservedThisMonthMicros,
        }),
        runsPerDay: Math.floor(Math.min(input.perDayMicros, perMonthMicros ?? Infinity) / input.perRunMicros),
        model,
        simulated: true,
      },
      decision: {
        wouldStart: reason === null,
        blockedBy: reason,
        ...(preview.value.approvalReason ? { why: preview.value.approvalReason } : {}),
      },
      updatesDraft: preview.value.terms.capabilities.includes('repo.update_draft'),
      comments: await comments.ability(found.installationId, found.target.repositoryId),
    };
    if (!input.activate) return { ok: true, value: quote };
    // Another run working now passes; refusing it would keep a rule from being replaced while it works.
    if (blockedBy && blockedBy !== 'run_limit') {
      return blockedBy === 'approval_required'
        ? fail(
            'limit_reached',
            `Nothing was stored: a run with this limit would need your approval. ${preview.value.approvalReason}`,
          )
        : fail(blockedBy, `Nothing was stored: a run could not start now (${blockedBy})`);
    }
    const at = now();
    const rule: TriggerRule = {
      id,
      owner,
      repositoryId: found.target.repositoryId,
      repository: found.target.repository,
      installationId: found.installationId,
      githubUserId: account.userId,
      triggers: [...new Set(input.triggers)],
      actors: [...new Set(input.actors)],
      assignee: input.assignee ?? account.login.toLowerCase(),
      perRunMicros: input.perRunMicros,
      perDayMicros: input.perDayMicros,
      ...(perMonthMicros !== undefined && { perMonthMicros }),
      model,
      state: 'active',
      createdAt: at,
      expiresAt: at + input.expiresInDays * DAY_MS,
      ownerSeenAt: at,
      updatesDraft: input.updatesDraft && quote.updatesDraft,
    };
    const insert = () =>
      store.insertRule(rule, committed(who.value, 'create', id, rule), checkingAt, !input.updatesDraft);
    if (!(await insert()) && !((await releaseDeadRule(who.value, rule)) && (await insert()))) {
      const guard = accessUnchanged(rule.installationId, rule.repositoryId, checkingAt);
      if (
        await db
          .prepare(`SELECT 1 WHERE NOT ${guard.sql}`)
          .bind(...guard.params)
          .first()
      ) {
        return fail('repository_not_allowed', 'GitHub access changed while this rule was being checked');
      }
      return fail('state_conflict', 'This repository already has a trigger rule. Revoke it first');
    }
    const commentsBlocked = quote.comments === 'permission_missing';
    if (commentsBlocked) await store.blockComments(id);
    return { ok: true, value: { ...quote, trigger: viewOf({ ...rule, lastOutcomes: [], commentsBlocked }) } };
  }

  /**
   * Revoke the rule of another person who lost the account or the access it rests on, so that it does
   * not hold the repository. An answer GitHub did not give leaves it alone.
   */
  async function releaseDeadRule(principal: Principal, wanted: TriggerRule): Promise<boolean> {
    const holder = await store.ruleOf(wanted.repositoryId);
    if (!holder || holder.owner === wanted.owner) return false;
    let dead =
      (await connectedUser(holder.owner))?.userId !== holder.githubUserId ||
      holder.installationId !== wanted.installationId;
    if (!dead) {
      const answer = await connector.confirm({
        userId: holder.githubUserId,
        installationId: holder.installationId,
        repositoryId: holder.repositoryId,
      });
      dead = !answer.ok && answer.reason === 'repository_unavailable';
    }
    if (!dead) return false;
    await store.setState(holder, 'revoked', now(), committed(principal, 'revoke', holder.id));
    // The holder did not do this: their own log says what happened to their rule.
    await audit.record(runner(holder), {
      action: 'swarm.trigger.revoke',
      outcome: 'success',
      target: holder.id,
      detail: { reason: 'access_lost' },
    });
    await swarm.endStopped(holder.owner);
    return true;
  }

  /** Handle one delivery whose signature was checked. `digest` is of its exact bytes. */
  async function dispatch(
    delivery: GitHubDelivery,
    rule: TriggerRule,
    screened: Screened,
    digest: string,
  ): Promise<DeliveryOutcome> {
    if (screened.kind === 'ignore') return { outcome: 'ignored', reason: screened.reason };
    if (screened.kind === 'refuse') return { outcome: 'refused', reason: screened.reason, retryable: false };
    const latest = () => store.latestIntent(rule, delivery.issue);
    const seen = await store.rememberDelivery(digest, now());
    if (!seen.fresh) {
      // Without a stored outcome the earlier request may have died halfway: go on, under the same intent.
      const before = await latest();
      const ran = before?.runId != null && before.occurredAt === delivery.occurredAt;
      if (seen.outcome !== null || ran) return { outcome: 'duplicate', runId: before?.runId ?? null };
    }
    try {
      const limited = await deps.rateLimiter.checkAndConsume(`swarm-trigger:${rule.id}`, 'api_mutation');
      const outcome: DeliveryOutcome = limited.ok
        ? await start(delivery, rule, latest)
        : { outcome: 'refused', reason: 'rate_limited', retryable: true };
      if (outcome.outcome === 'refused' && outcome.retryable) await store.forgetDelivery(digest);
      else await store.settleDelivery(digest, outcome.outcome);
      return outcome;
    } catch (error) {
      await store.forgetDelivery(digest);
      throw error;
    }
  }

  async function start(
    delivery: GitHubDelivery,
    rule: TriggerRule,
    latest: () => ReturnType<typeof store.latestIntent>,
  ): Promise<DeliveryOutcome> {
    const answer = await connector.confirm({
      userId: delivery.sender.id,
      installationId: rule.installationId,
      repositoryId: rule.repositoryId,
    });
    const failed = !answer.ok && Object.hasOwn(CONFIRM_FAILURES, answer.reason) && CONFIRM_FAILURES[answer.reason];
    if (failed) return { outcome: 'refused', ...failed };
    const decision = decideTrigger({
      delivery,
      rule,
      now: now(),
      ownerSubject: deps.ownerSubject,
      actorMayPush: answer.ok,
      connectedUserId: (await connectedUser(rule.owner))?.userId ?? null,
      latest: await latest(),
      ...(await store.reserved(rule.owner, rule.repositoryId, now())),
    });
    const intentOf = (generation: number) => ({
      owner: rule.owner,
      repositoryId: rule.repositoryId,
      issue: delivery.issue,
      generation,
    });
    if (decision.kind === 'link') {
      // Also makes up for an earlier request that started the run and died before it noted the comment.
      const before = await latest();
      if (before?.runId === decision.runId) await comments.started(rule, intentOf(before.generation), decision.runId);
      return { outcome: 'linked', runId: decision.runId };
    }
    if (decision.kind === 'ignore') return { outcome: 'ignored', reason: decision.reason };
    // A pause, revoke or expiry can win at either the reservation or the run insert. Do not
    // announce a spending limit on the issue when the rule itself no longer allows the start.
    const changed = async (): Promise<DeliveryOutcome | null> => {
      const current = await store.ruleOf(rule.repositoryId);
      if (current?.id !== rule.id) return { outcome: 'refused', reason: 'rule_revoked', retryable: false };
      const checked = screenDelivery(delivery, current, now(), deps.ownerSubject);
      return checked.kind === 'refuse' ? { outcome: 'refused', reason: checked.reason, retryable: false } : null;
    };
    if (decision.kind === 'refuse' || !answer.ok) {
      const reason = decision.kind === 'refuse' ? decision.reason : 'actor_no_access';
      // Told on the issue only to a person who may ask: GitHub confirmed this sender above.
      if ((reason === 'day_limit' || reason === 'month_limit') && answer.ok) {
        const refused = await changed();
        if (refused) return refused;
        const before = await latest();
        await comments.refused(rule, intentOf((before?.generation ?? 0) + 1), reason);
      }
      return { outcome: 'refused', reason, retryable: false };
    }
    const { generation } = decision;
    const key: IntentKey = { owner: rule.owner, repositoryId: rule.repositoryId, issue: delivery.issue, generation };
    if (!(await store.claimIntent(rule, key, delivery.occurredAt, now()))) {
      const refused = await changed();
      if (refused) return refused;
      const reason = triggerLimit(rule, await store.reserved(rule.owner, rule.repositoryId, now())) ?? 'limit_reached';
      await comments.refused(rule, key, reason);
      return { outcome: 'refused', reason, retryable: false };
    }
    // Nothing of the payload but the issue number: the start path quotes the issue as text of others.
    const work = inputsFor(true).start.parse({
      idempotencyKey: intentRunKey(key),
      goal: `Resolve GitHub issue #${delivery.issue}`,
      profile: 'coding',
      repository: { repository: answer.repository, issue: delivery.issue },
      capMicros: rule.perRunMicros,
    });
    const started = await swarm.start(runner(rule), work, 'rest', {
      repositoryId: rule.repositoryId,
      installationId: rule.installationId,
      model: rule.model,
      updatesDraft: rule.updatesDraft === true,
    });
    if (!started.ok || started.value.status !== 'started') {
      await store.dropIntent(rule, key);
      const refused = await changed();
      if (refused) return refused;
      // A runtime that did not answer for a moment is no refusal to announce on the issue.
      if (started.ok || started.error.code !== 'runtime_unavailable') {
        await comments.refused(rule, key, started.ok ? 'approval_required' : started.error.code);
      }
      if (started.ok) return { outcome: 'refused', reason: 'approval_required', retryable: false };
      const { code, limit, retryable } = started.error;
      // The owner reads which of their limits it was.
      return { outcome: 'refused', reason: limit ? `your_${limit}_limit` : code, retryable };
    }
    const { runId } = started.value.run;
    await store.recordRun(rule, key, runId);
    await comments.started(rule, key, runId);
    return { outcome: started.value.replayed ? 'linked' : 'started', runId };
  }

  return {
    create,

    async list(
      principal: Principal | undefined,
      page: PageInput,
    ): Promise<SwarmResult<{ triggers: TriggerView[]; total: number; limit: number; offset: number }>> {
      const who = person(principal);
      if (!who.ok) return who;
      const { rules, total } = await store.rules(who.value.subject, page);
      return { ok: true, value: { triggers: rules.map(viewOf), total, limit: page.limit, offset: page.offset } };
    },

    /** A call of the person on the console keeps their rules going; an agent working for them does not. */
    async seen(principal: Principal | undefined): Promise<void> {
      if (principal && isPersonOnConsole(principal, deps.deciderClientId)) await store.seen(principal.subject, now());
    },

    /** Pause and resume decide about new starts. Revoke is final and also ends the rule's runs. */
    async change(
      principal: Principal | undefined,
      id: string,
      action: 'pause' | 'resume' | 'revoke',
    ): Promise<SwarmResult<TriggerView>> {
      const who = person(principal);
      if (!who.ok) return who;
      const owner = who.value.subject;
      const rule = await store.rule(owner, id);
      if (!rule) return notFound('trigger');
      if (rule.state === 'revoked' && action !== 'revoke') {
        return fail('state_conflict', 'This trigger was revoked. Make a new one');
      }
      if (action === 'resume' && now() >= rule.expiresAt) {
        return fail('state_conflict', 'This trigger expired. Make a new one');
      }
      const state = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'revoked';
      await store.setState(rule, state, now(), committed(who.value, action, id));
      if (state === 'revoked') await swarm.endStopped(owner);
      return { ok: true, value: viewOf({ ...rule, state }) };
    },

    async deliver(delivery: GitHubDelivery, body: Uint8Array): Promise<DeliveryOutcome> {
      const rule = await store.ruleOf(delivery.repositoryId);
      if (!rule) return { outcome: 'ignored', reason: 'no_rule' };
      const screened = screenDelivery(delivery, rule, now(), deps.ownerSubject);
      const outcome = await dispatch(delivery, rule, screened, await sha256Hex(body));
      if (outcome.outcome === 'ignored') return outcome;
      const reason = outcome.outcome === 'refused' ? outcome.reason : undefined;
      // Anybody may comment on an issue: what a stranger sends is not listed. Neither that nor what is
      // refused before the rate limiter may fill the audit log, so each rule leaves one such row an hour.
      const stranger = reason === 'actor_not_allowed';
      if (!stranger && outcome.outcome !== 'duplicate') {
        await store.addOutcome(rule.id, {
          at: now(),
          issue: delivery.issue,
          kind: delivery.kind,
          result: outcome.outcome,
          ...(reason ? { reason } : {}),
          ...('runId' in outcome && outcome.runId ? { runId: outcome.runId } : {}),
        });
      }
      const quiet = screened.kind === 'refuse' || reason === 'rate_limited';
      if (quiet && !(await store.claimQuietAudit(rule.id, now()))) return outcome;
      // Ids and typed words only: nothing a person on GitHub wrote.
      await audit.record(runner(rule), {
        action: 'swarm.trigger.delivery',
        outcome: outcome.outcome === 'refused' ? 'denied' : 'success',
        target: rule.id,
        detail: {
          issue: delivery.issue,
          senderId: delivery.sender.id,
          kind: delivery.kind,
          result: outcome.outcome,
          ...(reason ? { reason } : {}),
        },
      });
      return outcome;
    },
  };
}
export type TriggerService = ReturnType<typeof createTriggerService>;

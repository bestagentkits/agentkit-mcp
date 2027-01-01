import {
  CONTRACT_LIMITS,
  isTerminalRunState,
  type OutputCursor,
  type Result,
  type RunAccess,
  type RunCommand,
  type RunMessages,
  type RunOutput,
  type RunRequest,
  type RunSnapshot,
  type SwarmError,
  type SwarmEvent,
  type SwarmRuntime,
  swarmError,
  type TranscriptEntry,
  type TranscriptPage,
  WEB_PRICE_VERSION,
  type WebAccess,
  WORKSPACE_PRICE_VERSION,
  type WorkspaceSize,
  webSearchMicros,
  workspaceProfile,
  workspaceSliceMicros,
  workspaceVersion,
} from '@agentkit-mcp/swarm';
import type { ArtifactService } from '../artifacts/artifact-service.js';
import { type AuditEvent, type AuditSink, durableCommit, recordDurably } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES, type Scope } from '../auth/scopes.js';
import { jobPrincipal, MAX_ACTIVE_JOBS_PER_OWNER } from '../modules/gateway/catalog-refresh-jobs.js';
import { readDecisionConfig } from '../modules/gateway/decision-store.js';
import type { RunBudget } from '../modules/gateway/run-budget.js';
import { logFailure } from '../observability/log-line.js';
import type { SkillProvider } from '../skills/skill-provider.js';
import type { SqlDatabase } from '../store/sql.js';
import type { JobOrigin } from '../tasks/job-store.js';
import { type ChannelInput, channelOperation } from './channels.js';
import type { ConnectedTools } from './connected-tools.js';
import { fail, failWith, notFound, type SwarmFailure, type SwarmResult } from './failure.js';
import {
  createGitHubAccess,
  type GitHubAccessOptions,
  type GitHubView,
  type LimitRepository,
  purgeGitHubSignIns,
} from './github-access.js';
import type { GitHubRepositories } from './github-connection.js';
import { type AccessLoss, accessUnchanged, revokeInstallation } from './github-installation.js';
import { createHandover } from './handover.js';
import { type RunBilling, SimulatedLedger } from './ledger.js';
import {
  DEFAULT_RETENTION,
  type ModelPreset,
  type RetentionSettings,
  runningRunsPerOwner,
  SWARM_CONTENT_COST,
  SWARM_DUE_COST,
  SWARM_LIMITS,
  SWARM_MODEL_PRESET,
  SWARM_OPENCODE_PRESET,
  SWARM_PURGE_COST,
  SWARM_RUN_COST,
  SWARM_WRITES_COST,
} from './limits.js';
import { personalPreset } from './providers.js';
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
import { bundleSkill, pickSkills, type SkillBundle } from './run-skills.js';
import {
  type Allowance,
  approvedCap,
  dayOf,
  highestCap,
  leftThisMonth,
  leftToday,
  monthOf,
  NO_OPERATOR_LIMITS,
  NO_SPEND_LIMITS,
  type OperatorLimits,
  type OwnerLimits,
  planStart,
  raiseRefusal,
  type SpendLimits,
  smallest,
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
  asSingle,
  countLines,
  draftLines,
  draftsOf,
  laterLines,
  leastMicros,
  leftOutOf,
  type OutcomeView,
  outcomeOf,
  piecesOfRun,
  planLines,
  planOfRun,
} from './team.js';
import {
  codingGrantScope,
  digestOf,
  firstGrantExpiry,
  modelInWords,
  type Offered,
  presetTermsOf,
  repeats,
  runRequest,
  type SwarmTerms,
  skillLines,
  stillRunnable,
  type TeamTask,
  type TermsFile,
  termsOf,
  toolLines,
  type WorkInput,
  type WorkStart,
  workersOf,
} from './terms.js';
import type { PinnedTool } from './tool-inputs.js';
import { TRIGGER_CLIENT_PREFIX } from './triggers/policy.js';
import { purgeTriggerRecords } from './triggers/store.js';
import { actsAsAgent } from './viewer.js';

/** Swarm and gateway stops by the owner, and the separate operator stop. */
const EMERGENCY_STOP = 'An emergency stop is in effect for this account';

export type PreviewAction = 'open' | 'keep' | 'close';
/** Only `open` answers with an address: a secret that works once, for a minute. */
export interface PreviewAnswer {
  url?: string;
  expiresAt?: number;
}

export interface SwarmServiceDeps {
  /** Hosted production may be provisioned before the operator supplies a model key. */
  requireDirectModel?: boolean;
  db: SqlDatabase;
  audit: AuditSink;
  runtime: SwarmRuntime;
  cloudFor?: (owner: string) => Promise<{ id: string; runtime: SwarmRuntime } | undefined>;
  now(): number;
  /** The OAuth client of the console: the only one a person may decide from. */
  deciderClientId: string;
  /**
   * The OAuth client of the account page: the only one a person may raise or remove a limit from. The
   * authorization server gives no app a token for it. Without it nobody can.
   */
  limitsClientId?: string | undefined;
  /** Defaults to the simulated ledger, the only implementation. */
  billing?: RunBilling;
  /** Where files of runs go. Without it runs work on text alone. */
  artifacts?: ArtifactService | undefined;
  documentReader?: import('@agentkit-mcp/swarm').DocumentReader | undefined;
  retention?: RetentionSettings;
  /** Set with MCP_EVENTS_ENABLED: the owner's webhooks hear when a run ends or waits for them. */
  events?: boolean;
  /** Pages of a person, for answers that send them there. */
  pages?: SwarmPages | undefined;
  /** What the operator lets runs cost. Defaults to no limit. */
  operatorLimits?: OperatorLimits;
  /** How many issues or tasks one request may hold. The operator's setting. */
  issuesPerRun?: number;
  g2Limits?: boolean;
  /** Hosted channels allow a second run without raising the attempt or duration limits. */
  channelSlots?: boolean;
  /** The model of new requests. Defaults to the shipped preset. */
  preset?: ModelPreset;
  /** The one owner whose runs use their own OpenCode Go subscription. Personal data: never log or answer it. */
  openCodeOwner?: string | undefined;
  /** Only `openCodeOwner` can ask for new runs. Without that owner, nobody can. */
  ownerOnly?: boolean | undefined;
  /** Set with SWARM_PREVIEW_DOMAIN: coding runs may then show the person a preview at this domain. */
  previewDomain?: string | undefined;
  /** SWARM_CI_FIX_ENABLED: runs may push fixes for failing checks to their own draft. */
  ciFix?: boolean | undefined;
  /** Set with SWARM_SKILLS_ENABLED: the sources whose skills can go into a run. */
  skills?: SkillProvider | undefined;
  /** Set with SWARM_TOOLS_ENABLED, where the runtime can call back: the connected tools of the gateway. */
  tools?: ConnectedTools | undefined;
  /** Set with SWARM_GITHUB_ENABLED: repositories are then named, and checked against GitHub. */
  github?: GitHubAccessOptions | undefined;
}

export interface SwarmPages {
  /** The Swarm page of the console: runs, requests and the stop. */
  console: string;
  /** Where the person raises or removes a limit; null when this gateway has no such page. */
  limits: string | null;
}

/** The terms as answers show them. Only the person who decides gets the full text for every agent. */
export type TermsView = Omit<SwarmTerms, 'tasks' | 'drafts' | 'tools'> & {
  /** Without the server's text: the names, and the alias the agent uses. */
  tools?: Pick<PinnedTool, 'alias' | 'connection' | 'tool' | 'grantRef' | 'grantExpiresAt'>[];
  tasks?: (Omit<TeamTask, 'instructions'> & { instructions?: string })[];
};
export interface QuoteView {
  terms: TermsView;
  /**
   * With several issues or tasks: their order, and what the run may do and cost, in plain words. For one,
   * only which draft it repeats, and what searching the web costs or why it cannot.
   */
  plan?: string[];
  dataHandling: DataHandlingView;
  /** Prices are simulated: AgentKit charges nothing. */
  simulated: true;
  /** Whether a person has to agree before the run starts, because of their own limits. */
  approvalRequired: boolean;
  /** Which limit of theirs, when they are asked. */
  approvalReason?: string;
  /** Why a start would be refused right now, if it would. */
  blockedBy: 'emergency_stopped' | 'app_stopped' | 'run_limit' | 'runtime_unavailable' | null;
  limits: {
    runningRuns: number;
    concurrentWorkers: number;
    attempts: number;
    maxDurationMs: number;
    perRequest: number;
  };
}
export interface ApprovalView {
  approvalId: string;
  state: 'pending' | 'approved' | 'denied' | 'used' | 'expired';
  clientId: string;
  terms: TermsView;
  plan?: string[];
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
  /** A Console hint about isolation. The write still checks live access to every session. */
  channelEligible?: boolean;
  /** Only for the person, while the run works: its agent may show them a private preview. */
  mayPreview?: true;
  repository: string | null;
  clientId: string;
  reason: SwarmError | null;
  /** The runtime did not answer: this is the last known state. */
  stale: boolean;
  cancelRequested: boolean;
  pausedByOwner: boolean;
  /** Only for the person, while the run works under a limit: the highest one they can raise it to now. */
  raisableToMicros?: number;
  spend: RunSnapshot['spend'] & {
    chargedMicros: number;
    simulated: true;
    noticePercent: number;
    /** What of `actualMicros` the AI model cost. Only when the time of workspaces counts too. */
    modelMicros?: number;
    /** What of `actualMicros` the running time of workspaces cost. */
    workspaceMicros?: number;
  };
  assignments: (Pick<
    RunSnapshot['assignments'][number],
    | 'id'
    | 'title'
    | 'state'
    | 'attempts'
    | 'dependsOn'
    | 'reason'
    | 'effects'
    | 'actualMicros'
    | 'unknownMicros'
    | 'delivering'
    | 'checks'
    | 'retryAt'
    | 'preview'
  > & {
    /** Only in a run with several: what `stop_issue`, `move_issue` and `steer` name it by. The closing review has none. */
    number?: number;
  })[];
  /** Only for a run with a token or tool call limit: each limit and how much of it is used. */
  counts?: RunSnapshot['counts'];
  /** The rest only for a run with several issues or tasks. */
  plan?: string[];
  /** From then on only the closing review may work. */
  reviewStartsAt?: number;
  /** Money only the closing review may use. */
  reviewReserveMicros?: number;
  overlaps?: RunSnapshot['overlaps'];
  /** What a stop or a move of one issue did. */
  message?: string;
  lastSeq: number;
  jobId: string | null;
  createdAt: number;
  updatedAt: number;
  deadlineAt: number;
  expiresAt: number;
  content: ContentView;
}
export type StartView =
  /** `message` says in plain words what happened and what the person can do about it. */
  | { status: 'approval_required'; message: string; approval: ApprovalView }
  | { status: 'started'; message: string; replayed: boolean; run: RunView };
export interface ControlsView {
  stoppedAt: number | null;
  /** Apps that cannot start runs, latest first. */
  stoppedApps: { clientId: string; stoppedAt: number }[];
}
/** Format returned by the gateway, including for events stored by earlier runtimes. */
export const SWARM_EVENT_VERSION = 1;
export interface EventsView {
  runId: string;
  state: GatewayRunState;
  finished: boolean;
  events: (SwarmEvent & { version: typeof SWARM_EVENT_VERSION })[];
  /** Pass it as `after` to continue, also after a lost connection. */
  nextAfter: number;
  lastSeq: number;
}
export interface ResultView {
  runId: string;
  state: GatewayRunState;
  reason: SwarmError | null;
  /** Only for a run with several issues or tasks: what came of each, and what to do next. */
  outcome?: OutcomeView;
  assignments: Pick<
    RunSnapshot['assignments'][number],
    | 'id'
    | 'title'
    | 'state'
    | 'reason'
    | 'summary'
    | 'artifacts'
    | 'effects'
    | 'checkpoint'
    | 'actualMicros'
    | 'unknownMicros'
  >[];
  /** Attached and delivered files. `ready` ones can be fetched with the artifact tools or a link. */
  files: RunFileView[];
  /** Owner-only browser destination. The path itself grants no access. */
  filesUrl?: string;
  content: ContentView;
  spend: RunView['spend'];
  /** False while some usage is still unclear; the final charge may change until then. */
  spendSettled: boolean;
  expiresAt: number;
}
export type ControlInput =
  | { action: 'pause' | 'resume' | 'cancel' | 'purge'; requestId?: string | undefined }
  | { action: 'steer'; text: string; issue?: number | undefined; requestId?: string | undefined }
  | { action: 'stop_issue'; issue: number; requestId?: string | undefined }
  /** Without `before` it goes to the end. */
  | { action: 'move_issue'; issue: number; before?: number | undefined; requestId?: string | undefined };
export type OwnerInput =
  | { action: 'raise_cap'; capMicros: number }
  | { action: 'resolve_approval'; requestId: string; decision: 'approved' | 'denied' };
/** A limit to set, in micro-dollars. Left out it stays; null asks to remove it. */
export interface LimitsInput {
  perRunMicros?: number | null | undefined;
  perDayMicros?: number | null | undefined;
  perMonthMicros?: number | null | undefined;
  /** The limits for the runs of this app alone. */
  clientId?: string | undefined;
  /** The GitHub id, across apps. Only the owner may set this. */
  repositoryId?: number | undefined;
  projectRepositoryIds?: number[] | undefined;
}
export interface LimitsView {
  /** The owner's limits; null is no limit. They apply to runs that start from now on. */
  perRunMicros: number | null;
  perDayMicros: number | null;
  perMonthMicros: number | null;
  /** What the gateway allows each owner a day; null is no limit. */
  gatewayPerDayMicros: number | null;
  /** What is left of the day under both; null without a limit for the day. */
  leftTodayMicros: number | null;
  /**
   * Only for the person: what the runs of the day cost, with what is still set aside for working ones.
   * Null while a run without a limit works or when its cost is not known.
   */
  usedTodayMicros?: number | null;
  /** The same two for the month. */
  leftThisMonthMicros: number | null;
  usedThisMonthMicros?: number | null;
  /** When the UTC day and month end and their limits start again. */
  dayEndsAt: number;
  monthEndsAt: number;
  /** The app that asks, so that it can name itself; absent for the person. */
  clientId?: string;
  /** Limits for single apps: all of them for the person, only its own for an app. */
  apps: ({ clientId: string } & SpendLimits)[];
  repositories?: ({ repositoryId: number } & SpendLimits)[];
  projects?: ({ projectRepositoryIds: number[] } & SpendLimits)[];
  /** Present only on the trusted account page when the GitHub connector is configured. */
  repositoryLookup?: true;
  /** Changes with every change of a limit. */
  version: number;
  /** The page where the person raises or removes a limit; null when this gateway has none. */
  settingsUrl: string | null;
  simulated: true;
}
/** The limits as the person wants them, and the version they decided from. */
export interface LimitsChoice {
  perRunMicros: number | null;
  perDayMicros: number | null;
  /** Left out it stays as it is. */
  perMonthMicros?: number | null | undefined;
  /** The limits for the runs of this app alone. */
  clientId?: string | undefined;
  /** The GitHub id, across apps. Only the owner may set this. */
  repositoryId?: number | undefined;
  projectRepositoryIds?: number[] | undefined;
  version: number;
}
export interface LimitsLoweredView extends LimitsView {
  /** Runs that go on under the terms they started with, of those the caller may see. */
  workingRuns: Pick<RunView, 'runId' | 'goal' | 'state'>[];
  /** What the change means, in plain words. */
  message: string;
}
/** What a start without a person at it must still match. It never asks for an approval. */
export interface Unattended {
  repositoryId: number;
  installationId: number;
  model: string;
  /** The person agreed to runs of this rule pushing fixes to their draft. */
  updatesDraft: boolean;
}
const fitsRule = (rule: Unattended, ready: { terms: SwarmTerms; installationId: number | null }) =>
  ready.installationId === rule.installationId &&
  ready.terms.repository?.repositoryId === rule.repositoryId &&
  ready.terms.model.model === rule.model;
export interface PageInput {
  limit: number;
  offset: number;
}
export interface EventsPage {
  after: number;
  limit: number;
  assignmentId?: string | undefined;
  types?: readonly string[] | undefined;
}

/** What the runtime says it can reach on the web now; null for one that cannot say. */
type WebNow = (Result<WebAccess> & { personal?: ModelPreset; cloudId?: string }) | null;

interface Viewer {
  owner: string;
  filter: RunFilter;
  access: RunAccess;
  decides: boolean;
  repositoryLookup?: true;
}

/**
 * Every Swarm operation, for the MCP tools and the REST routes alike.
 *
 * - An agent (a person's client, or a delegated one) sees and controls only the runs its own client
 *   and session started, with `swarm:read` and `swarm:run`. Anything else is `not_found`.
 * - A run starts at once when it fits the limits of its owner and of the operator. The owner is asked
 *   first when it passes a limit of theirs, or when little of the day is left. Nobody can pass a limit
 *   of the operator. Tool approval modes play no part in this.
 * - The person decides with `swarm:manage`, from the console's client, on a token that can neither
 *   start runs nor invoke tools, and never from the client that asked. They see all of their runs,
 *   raise the limit of one, answer its requests and stop an app or everything.
 * - Everybody who can start runs can lower a limit. Raising or removing one takes the person, signed
 *   in directly, on the client of the account page.
 * - What a person approved starts with the terms they saw, never with presets that changed since.
 */
export function createSwarmService(deps: SwarmServiceDeps) {
  const { db, audit, runtime, now } = deps;
  const g2Limits = deps.g2Limits === true;
  const ownerSlots = runningRunsPerOwner(g2Limits || deps.channelSlots);
  const store = createSwarmStore(db, { events: deps.events === true, ownerSlots });
  const github = deps.github && createGitHubAccess(db, now, deps.github);
  const billing = deps.billing ?? new SimulatedLedger(db, now);
  const retention = deps.retention ?? DEFAULT_RETENTION;
  const preset = deps.preset ?? SWARM_MODEL_PRESET;
  /** What this owner's runs may use. New requests get the first; one that was shown another keeps that. */
  const presetsOf = (owner: string): [ModelPreset, ...ModelPreset[]] =>
    deps.openCodeOwner && owner === deps.openCodeOwner ? [SWARM_OPENCODE_PRESET, preset] : [preset];
  /** Asked once for each request, so that what a person reads and what their terms say agree. */
  const webNow = async (owner?: string): Promise<WebNow> => {
    const cloud = owner && (await deps.cloudFor?.(owner));
    if (cloud) {
      const web = await cloud.runtime.web?.();
      // Cloud credentials are not transferable. The dedicated runtime supplies its own model.
      if (!web?.ok || !web.directModelConfigured)
        return {
          ok: false,
          error: swarmError('runtime_unavailable', 'Check the model and signing key on your Cloudflare runtime.'),
          cloudId: cloud.id,
        };
      return { ...web, personal: SWARM_MODEL_PRESET, personalModels: false, cloudId: cloud.id };
    }
    const [web, personal] = await Promise.all([runtime.web?.() ?? null, owner ? personalPreset(db, owner) : undefined]);
    return personal ? { ...(web ?? { ok: true as const, search: null }), personal } : web;
  };
  // The runtime advertises review feedback only when GitHubDelivery is bound.
  function dedicatedRefusal(web: WebNow, input: WorkInput, owner: string) {
    if (
      input.fileReading &&
      (!input.files.length ||
        input.profile !== 'coding' ||
        input.privacy !== 'standard' ||
        !deps.documentReader ||
        !web?.ok ||
        web.documentReader !== input.fileReading ||
        web.cloudId)
    ) {
      return fail(
        'files_unavailable',
        'Document text extraction requires approved files on a supported standard coding run.',
      );
    }
    if ((input.tools?.length ?? 0) > CONTRACT_LIMITS.tools && (!web?.ok || !web.extendedReads))
      return fail('tools_unavailable', 'This runtime supports up to ten connected tools.');
    if (
      input.workspace &&
      (input.profile !== 'coding' ||
        input.tools ||
        !web?.ok ||
        !web.workspaceImage ||
        web.cloudId ||
        !presetsNow(owner, web, input.workspace).length)
    ) {
      return fail('coding_unavailable', 'That workspace requires an enabled hosted coding run without connected data.');
    }
    if (!web?.cloudId) return;
    if (!web.ok) return failWith(web.error);
    if (github && input.repository && !web.reviewFeedback)
      return fail(
        'coding_unavailable',
        'Connect GitHub delivery to your Cloudflare runtime before starting repository work.',
      );
    if (input.tools?.length || input.skills?.length)
      return fail('runtime_unavailable', 'Connected tools and gateway skills require the gateway runtime.');
  }
  /**
   * The presets as a new run would get them now. The price list that counts paid searches only where
   * search is configured: a runtime from before it refuses every run under a list it does not know.
   */
  const presetsNow = (owner: string, web: WebNow, size?: WorkspaceSize): ModelPreset[] => {
    const presets = web?.personal ? [web.personal] : presetsOf(owner);
    const current =
      web?.ok && web.search !== null ? presets.map((one) => ({ ...one, priceVersion: WEB_PRICE_VERSION })) : presets;
    const image = web?.ok && web.workspaceImage;
    if (!size) return current;
    if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) return [];
    return current.flatMap((p) =>
      p.priceVersion === WEB_PRICE_VERSION || p.priceVersion === WORKSPACE_PRICE_VERSION
        ? [{ ...p, priceVersion: workspaceVersion(p.priceVersion, size, image) }]
        : [],
    );
  };
  // A subscription is never a fallback for the public provider. Require a signed, positive
  // capability response before asking for consent, recording a run or reserving any budget.
  const needsModel = (web: WebNow, model: ModelPreset['model']) =>
    model.credentialId
      ? !(web?.ok && web.personalModels)
      : deps.requireDirectModel && model.provider !== 'opencode-go' && !(web?.ok && web.directModelConfigured);
  const noModel = 'The model provider is not available on this gateway. Nothing was started or reserved.';
  const connectModel = 'No model provider is connected. Nothing was started or reserved.';
  const connectRemedy = 'Connect a provider in the gateway console under Swarm, Model providers, then ask again.';
  // A runtime that takes personal models can run this once the person connects one, so a retry alone cannot help.
  const canConnect = (web: WebNow, model: ModelPreset['model']) =>
    !model.credentialId && Boolean(web?.ok && web.personalModels);
  const operator = deps.operatorLimits ?? NO_OPERATOR_LIMITS;
  const hasPreviews = deps.previewDomain !== undefined;
  const offered = {
    g2Limits,
    previews: hasPreviews,
    ciFix: deps.ciFix === true,
    skills: deps.skills !== undefined,
    tools: deps.tools !== undefined,
  };
  const issuesPerRun = deps.issuesPerRun ?? SWARM_LIMITS.issuesPerRun;
  const settingsUrl = deps.pages?.limits ?? null;
  const consolePage = deps.pages ? ` (${deps.pages.console})` : '';
  const content = createRunContent({
    db,
    audit,
    runtime,
    now,
    artifacts: deps.artifacts,
    documentReader: deps.documentReader,
    retention,
    ownerClientId: deps.deciderClientId,
  });
  const mayPreview = (run: StoredRun) => run.request.capabilities.includes('sandbox.preview');
  /** A run for a caller, without content it may not see any more. */
  const shown = (run: StoredRun, viewer: { decides: boolean }): RunView => ({
    ...viewOf(content.served(run, viewer.decides)),
    ...(viewer.decides
      ? {
          privacy: run.request.privacy,
          channelEligible:
            run.request.privacy === 'standard' &&
            !run.dedicatedCloud &&
            !run.connectedTools &&
            !run.request.tools?.length &&
            !run.withheld &&
            !isFinished(run) &&
            !run.ending &&
            !run.ownerPaused &&
            run.state !== 'paused' &&
            run.deadlineAt > now(),
        }
      : {}),
    ...(viewer.decides && hasPreviews && !isFinished(run) && mayPreview(run) ? { mayPreview: true as const } : {}),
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
  function privateGate(
    privacy: SwarmTerms['privacy'],
    owner: string,
    model = presetsOf(owner)[0].model,
  ): Denied | null {
    const approved = presetsOf(owner).some(
      (preset) =>
        preset.approvedForPrivate && model.provider === preset.model.provider && model.model === preset.model.model,
    );
    return privacy === 'standard' || approved
      ? null
      : fail(
          'private_unavailable',
          'Private runs are not available yet: no AI model here is approved for private work',
        );
  }

  /** New runs only: a run that exists stays its owner's to read and to stop. */
  const closedTo = (owner: string): Denied | null =>
    deps.ownerOnly && owner !== deps.openCodeOwner
      ? fail(
          'principal_not_allowed',
          'This account cannot start Swarm runs on this gateway yet. Nothing was started.',
          'Whoever runs the gateway decides who can. Do not retry.',
        )
      : null;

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
    if (actsAsAgent(principal) || principal.clientId !== deps.deciderClientId) {
      return fail('separation_of_duties', 'This client cannot decide for the owner');
    }
    const owner = principal.subject;
    return { owner, filter: { owner }, access: { as: 'owner', owner }, decides: true };
  }

  /**
   * The person on the account page. Its client is what tells: any app can hold a token with
   * `mcp:manage` alone, because the authorization server lets one ask for fewer scopes than it was
   * granted. So neither an agent nor a script in the console's page can raise a limit.
   */
  function accountGate(principal: Principal | undefined): Denied | Viewer {
    if (principal?.kind !== 'user')
      return fail('principal_not_allowed', 'Only a person signed in directly can do this');
    if (!hasScope(principal, SCOPES.mcpManage)) return missing(SCOPES.mcpManage);
    const others: readonly string[] = [SCOPES.mcpInvoke, SCOPES.swarmRun, SCOPES.swarmManage];
    if (
      !deps.limitsClientId ||
      principal.clientId !== deps.limitsClientId ||
      principal.scopes.some((scope) => others.includes(scope))
    ) {
      return fail(
        'separation_of_duties',
        'This client cannot raise or remove a limit',
        settingsUrl
          ? `The person raises or removes it here: ${settingsUrl}`
          : 'Only the client the operator of this gateway chose for it can (SWARM_LIMITS_CLIENT_ID).',
      );
    }
    const owner = principal.subject;
    return {
      owner,
      filter: { owner },
      access: { as: 'owner', owner },
      decides: true,
      ...(deps.github?.connector && { repositoryLookup: true as const }),
    };
  }

  /** The owner on the console, or else an agent holding `scope`. */
  function viewerOf(principal: Principal | undefined, scope: Scope): Denied | Viewer {
    const decider = deciderGate(principal);
    return 'owner' in decider ? decider : agentGate(principal, scope);
  }

  const committed = (principal: Principal, event: AuditEvent) => durableCommit(db, audit, principal, event);

  /**
   * The run as it is now: asks the runtime unless the stored state is final or a moment old. A finished
   * run whose money is still open is not final, so a read follows it too.
   */
  async function current(run: StoredRun): Promise<StoredRun> {
    // A cancel or revocation not yet through is sent at once; after the end it waits like any check.
    const mayWait = !run.ending || isFinished(run);
    const fresh = run.phase !== 'starting' && mayWait && now() - run.checkedAt < SWARM_LIMITS.freshMs;
    const known = run.phase === 'ended' || fresh ? run : await reconcile(run);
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

  const handover = createHandover({ store, content, github, current, issuesPerRun, priceVersion: preset.priceVersion });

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
    if (terms.reviewFeedback && !(await github.view(owner)).account?.reviewFeedback) {
      return fail('approval_expired', 'Reconnect GitHub and approve the new terms before using review feedback');
    }
    const confirmed = await github.confirm(owner, { repository: terms.repository, installationId });
    if (!confirmed.ok) return confirmed;
    const { repository, userId } = confirmed.value;
    return ok({ terms: { ...terms, repository }, github: { installationId, userId } });
  }

  const leastOf = ({ profile, workspace }: WorkInput) =>
    leastMicros({ profile, workspace, priceVersion: preset.priceVersion });
  const goalOf = (goal: string) => (goal.length > MESSAGE_GOAL_CHARS ? `${goal.slice(0, MESSAGE_GOAL_CHARS)}…` : goal);

  /** The answer for a run that exists: what started, what it may cost and how to end it. */
  function startedView(
    run: StoredRun,
    viewer: { decides: boolean },
    replayed: boolean,
    web: readonly string[] = [],
  ): StartView {
    const view = shown(run, viewer);
    const { capMicros } = view.spend;
    const cost =
      capMicros === null
        ? 'It has no spending limit'
        : `It can spend up to ${usd(capMicros)} on the AI model${countsWorkspace(run) ? ' and the time its workspace runs' : ''}, and stops for a decision there`;
    const model = `It uses ${modelInWords(run.request.model)}`;
    const read = (run.request.inputs ?? []).flatMap(({ kind, name }) => (kind === 'skill' ? [name] : []));
    const reads = read.length > 0 ? ` It can read the skills ${read.join(', ')}; their text goes to that model.` : '';
    const hours = (run.deadlineAt - run.createdAt) / 3_600_000;
    const counted = countLines(run.request.limits ?? {}).join(' ');
    const message = view.finished
      ? `This run already ended: "${goalOf(view.goal)}".${view.reason ? ` ${view.reason.message}.` : ''}`
      : `${replayed ? 'Already started' : 'Started'}: "${goalOf(view.goal)}". ${model}.${reads} ${cost}.${[counted, ...web].map((line) => (line ? ` ${line}` : '')).join('')} Prices are simulated. It works for at most ${hours} hours. To end it, ask here or open the Swarm page${consolePage}.`;
    return { status: 'started', message, replayed, run: view };
  }

  /** An approval as a person reads it, with what its run would do on the web. */
  function approvalShown(approval: SpendApproval, web: WebNow, forDecider = false): ApprovalView {
    const view = approvalView(approval, now(), forDecider);
    const searches = approval.terms.tools ? [] : webLines(approval.terms.profile, approval.terms.priceVersion, web);
    const plan = [...(view.plan ?? []), ...searches];
    return plan.length > 0 ? { ...view, plan } : view;
  }

  function askedView(approval: SpendApproval, why: string, access: WebNow): StartView {
    const view = approvalShown(approval, access);
    const web = approval.terms.tools ? [] : webLines(approval.terms.profile, approval.terms.priceVersion, access);
    const raise = settingsUrl ? `, or change the limit (${settingsUrl})` : '';
    const later = laterLines(approval.terms.later, approval.terms.repository !== null);
    const counted = [...later, ...countLines(approval.terms), ...web].join(' ');
    const message = `Nothing has started. ${why}. Approve ${usd(approval.terms.capMicros ?? 0)} for this run on the Swarm page${consolePage}${raise}.${counted ? ` ${counted}` : ''} It uses ${modelInWords(approval.terms.model)}. Then repeat this request.`;
    return { status: 'approval_required', message, approval: view };
  }

  /** What a run starts with: the terms, who GitHub says works on it, and the approval it rests on. */
  interface Ready {
    terms: SwarmTerms;
    github?: RunRequest['github'];
    installationId: number | null;
    approval: SpendApproval | null;
  }

  /** The terms of the presets, files and repository of this moment. */
  /**
   * The terms with the skills of the run added to the files. Those the caller names are all taken or
   * the request is refused; left out, only what the request clearly names is taken, and only as far
   * as there is room. Nothing is stored here: a snapshot has no artifact id until it is kept.
   */
  async function withSkills(
    principal: Principal,
    input: WorkInput,
    terms: SwarmTerms,
    auto: boolean,
    web: WebNow,
  ): Promise<SwarmResult<{ terms: SwarmTerms; bundles: SkillBundle[] }>> {
    const asked = input.skills;
    const without = ok({ terms, bundles: [] });
    if (asked && asked.length === 0) return without;
    const { skills } = deps;
    if (!skills || !content.canMove) {
      return asked ? fail('files_unavailable', 'Skills cannot go into a run here') : without;
    }
    let found: SkillBundle[] = [];
    if (asked) {
      if (!hasScope(principal, SCOPES.skillsRead)) return missing(SCOPES.skillsRead);
      for (const uri of asked) {
        const bundle = await bundleSkill(skills, principal, uri);
        if (!bundle.ok) return bundle;
        found.push(bundle.value);
      }
    } else if (auto) {
      // A trigger, a delegated grant or explicit snapshot selection cannot opt an owner into live reads.
      if (
        web?.ok &&
        web.agentkitMcp &&
        !terms.tools &&
        principal.kind === 'user' &&
        hasScope(principal, SCOPES.skillsRead) &&
        principal.expiresAt * 1000 > now()
      )
        terms = { ...terms, agentkitMcp: true };
      const { config } = await readDecisionConfig(db, principal.subject);
      found = await pickSkills(skills, principal, `${input.goal}\n\n${input.instructions ?? ''}`, config);
    }
    const files = [...terms.files];
    const bundles: SkillBundle[] = [];
    let bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    for (const bundle of found) {
      const { name, description, sha256, uri } = bundle;
      const size = bundle.bytes.byteLength;
      const why =
        files.length >= CONTRACT_LIMITS.inputs
          ? `a run takes ${CONTRACT_LIMITS.inputs} files and skills together`
          : bytes + size > CONTRACT_LIMITS.inputTotalBytes
            ? `files and skills of a run are limited to ${CONTRACT_LIMITS.inputTotalBytes} bytes together`
            : files.some((file) => file.name === name)
              ? 'another file or skill of this run has the same name'
              : null;
      if (why) {
        if (asked) return fail('file_not_usable', `The skill ${name} does not fit: ${why}`);
        continue;
      }
      bytes += size;
      files.push({
        id: uri,
        name,
        mediaType: 'application/json',
        bytes: size,
        sha256,
        kind: 'skill',
        description,
        uri,
      });
      bundles.push(bundle);
    }
    return ok({ terms: { ...terms, files }, bundles });
  }

  /** The runtime knows connected tools by alias alone, so their servers are named here. */
  async function withServerNames(run: StoredRun, entries: TranscriptEntry[]): Promise<TranscriptEntry[]> {
    const { connectedTools: kept, owner, id } = run;
    if (!kept || !deps.tools || !entries.some(({ kind }) => kind === 'status')) return entries;
    // The names are only for show, so the transcript is read without them.
    const servers = await deps.tools.servers(owner, id, kept).catch(() => null);
    if (!servers) return entries;
    return entries.map((entry) =>
      entry.kind === 'status'
        ? {
            ...entry,
            connectors: [...servers, ...entry.connectors.filter(({ name }) => name !== 'Connected tools')],
          }
        : entry,
    );
  }

  /** The connected tools a request names, resolved for this caller; undefined when it names none. */
  async function pinsOf(
    principal: Principal,
    input: WorkInput,
    repository: SwarmTerms['repository'],
    installationId: number | null,
    preview = false,
  ): Promise<SwarmResult<PinnedTool[] | undefined>> {
    if (!input.tools) return ok(undefined);
    if (!deps.tools)
      return fail('tools_unavailable', 'This gateway cannot give a run connected tools. Nothing was started');
    const scope = input.profile === 'coding' ? await codingGrantScope(input, repository, installationId) : undefined;
    return deps.tools.resolve(principal, input.tools, preview, scope);
  }
  /**
   * Store the snapshots a run or a request is about to name, and add each to `copies`. They outlast the
   * wait for an approval. One that cannot be stored fails a request that named it; one the gateway
   * chose is left out, and the run works without.
   */
  async function keepSkills(
    principal: Principal,
    terms: SwarmTerms,
    bundles: readonly SkillBundle[],
    required: boolean,
    copies: Set<string>,
  ): Promise<SwarmResult<SwarmTerms>> {
    const until = now() + SWARM_LIMITS.approvalTtlMs + terms.retention.contentMs + terms.maxDurationMs;
    const ids = new Map<string, string>();
    for (const bundle of bundles) {
      const kept = await content.keepSkill(jobPrincipal(principal), bundle, until);
      if (kept.ok) {
        ids.set(bundle.uri, kept.value);
        copies.add(kept.value);
      } else if (required) return kept;
    }
    const files = terms.files.flatMap((file) => {
      if (!file.uri) return [file];
      const id = ids.get(file.uri);
      return id ? [{ ...file, id }] : [];
    });
    return ok({ ...terms, files });
  }

  /** An old connection, approval or trigger rule cannot silently acquire review access. */
  async function forConnection(owner: string, web: WebNow, asks: boolean): Promise<Offered> {
    if (!offered.ciFix || !github) return offered;
    const { account } = await github.view(owner);
    return {
      ...offered,
      ciFix: asks || account?.updatesDraft === true,
      reviewFeedback: !!web?.ok && web.reviewFeedback === true && account?.reviewFeedback === true,
    };
  }

  const repositoryRefusal = (amount: number) =>
    fail(
      'limit_reached',
      `This run exceeds a repository or project limit. At most ${usd(amount)} is available`,
      'Ask for a smaller amount or have the owner change the limits on the account page. A run approval cannot lift them.',
    );

  /** The repository ceiling also applies to approvals and triggers. Only unnamed caps shrink to fit. */
  const capFor =
    (owner: string, input: WorkInput, cap: number | null) =>
    async (repository: SwarmTerms['repository']): Promise<SwarmResult<number | null>> => {
      if (!repository) return ok(cap);
      const room = await store.repositoryBudget(owner, github ? repository.repositoryId : null, now());
      if (room !== null && room < (input.capMicros ?? leastOf(input))) return repositoryRefusal(room);
      return ok(smallest(room, cap));
    };

  /** Raising a cap spends the room left in the day and month the run started in. */
  const repositoryRoom = async (run: StoredRun) => {
    const id = run.request.assignments[0]?.target?.repositoryId;
    return id === undefined
      ? null
      : store.repositoryBudget(run.owner, run.installationId === null ? null : id, run.createdAt, run.id);
  };

  async function freshTerms(
    principal: Principal,
    viewer: Viewer,
    input: WorkStart,
    capMicros: number | null,
    web: WebNow,
    allowed: Offered,
  ): Promise<SwarmResult<Ready>> {
    const found = await handover.gather(
      viewer.filter,
      jobPrincipal(principal),
      input,
      capFor(viewer.owner, input, capMicros),
    );
    if (!found.ok) return found;
    const pins = await pinsOf(principal, input, found.value.work.repository, found.value.work.installationId);
    if (!pins.ok) return pins;
    const { work, files } = found.value;
    const { installationId, userId } = work;
    return ok({
      terms: termsOf(
        input,
        work,
        files,
        retention,
        presetsNow(viewer.owner, web, input.workspace)[0] ?? preset,
        found.value.capMicros,
        allowed,
        pins.value,
      ),
      ...(installationId !== null && userId !== null ? { github: { installationId, userId } } : {}),
      installationId,
      approval: null,
    });
  }

  /** Store the run with everything that depends on its cap. False when something changed meanwhile. */
  async function create(
    principal: Principal,
    input: { work: WorkStart; origin: JobOrigin; ready: Ready; asked: SpendApproval | null; allowance: Allowance },
    checkingAt: number,
    cloudId?: string,
  ): Promise<boolean> {
    const { work, ready, asked, allowance } = input;
    const { terms, approval } = ready;
    const runId = `swr_${bareUuid()}`;
    const digest = await digestOf(work, terms);
    const connectedTools = terms.tools && deps.tools ? await deps.tools.seal(principal, terms.tools, runId) : undefined;
    // A grant can expire during hashing or sealing. Re-resolve on the next attempt without taking a hold.
    const at = now();
    if (at >= firstGrantExpiry(terms)) return false;
    const request = runRequest(
      terms,
      { runId, principal: jobPrincipal(principal), approvalId: approval?.id ?? null, github: ready.github },
      at,
    );
    if (terms.agentkitMcp)
      request.agentkitMcp = { expiresAt: Math.min(principal.expiresAt * 1000, request.deadlineAt) };
    return store.insertRun(
      {
        request,
        digest,
        cloudId,
        key: work.idempotencyKey,
        origin: input.origin,
        leaseId: crypto.randomUUID(),
        approval,
        askedId: asked?.id ?? null,
        ...(connectedTools ? { connectedTools } : {}),
        retention: terms.retention,
        files: terms.files,
        installationId: ready.installationId,
        checkingAt,
        allowance,
      },
      at,
      committed(principal, {
        action: 'swarm.run.start',
        outcome: 'success',
        target: runId,
        detail: { approvalId: approval?.id ?? null, capMicros: terms.capMicros },
      }),
    );
  }

  /**
   * What a person reads about the web before a run starts. A run without a provider says so here, and
   * again in its result. A coding run hears of it only where its searches cost money.
   */
  function webLines(profile: WorkInput['profile'], priceVersion: string, access: WebNow): string[] {
    if (!access) return [];
    const research = profile === 'research';
    if (!access.ok) return research ? ['Whether web search is available could not be checked.'] : [];
    if (access.search === null) {
      return research
        ? ['Web search and reading web pages are not available here. The result will say so and name no sources.']
        : [];
    }
    const price = webSearchMicros(priceVersion);
    if (price === null) return [];
    return [
      `Web searches are done by ${access.search}, which receives the search terms and may keep them under its own terms. Each search is paid, and its ${price / 1_000_000} USD count toward the spending limit.`,
    ];
  }

  /**
   * One page of events. With a filter, `nextAfter` is the last event looked at, so that going on from
   * it skips nothing, also when a page holds fewer matches than asked for, or none.
   */
  async function readEvents(
    access: RunAccess,
    runId: string,
    { after, limit, assignmentId, types }: EventsPage,
  ): Promise<SwarmResult<Pick<EventsView, 'events' | 'nextAfter' | 'lastSeq'>>> {
    const filtered = assignmentId !== undefined || types !== undefined;
    const events: EventsView['events'] = [];
    let nextAfter = after;
    let lastSeq = 0;
    for (let page = 0; page < (filtered ? SWARM_LIMITS.eventsFilterPages : 1); page += 1) {
      const size = filtered ? SWARM_LIMITS.eventsPageMax : limit;
      const answer = await runtime.events(access, runId, { after: nextAfter, limit: size });
      if (!answer.ok) return failWith(answer.error);
      lastSeq = answer.lastSeq;
      for (const event of answer.events) {
        nextAfter = event.seq;
        if (assignmentId !== undefined && event.assignmentId !== assignmentId) continue;
        if (types !== undefined && !types.includes(event.type)) continue;
        events.push({ ...event, version: SWARM_EVENT_VERSION });
        if (events.length === limit) break;
      }
      if (events.length === limit || nextAfter >= lastSeq || answer.events.length === 0) break;
    }
    return ok({ events, nextAfter, lastSeq });
  }

  /** Why nothing starts for this caller at all, whatever it asks for. */
  async function stoppedFor(owner: string, clientId: string): Promise<Denied | null> {
    if (await store.mayNotStart(owner)) return fail('emergency_stopped', EMERGENCY_STOP);
    return (await store.isClientStopped(owner, clientId))
      ? fail('app_stopped', 'The person stopped this app from starting work')
      : null;
  }

  async function limitsOf({ owner, decides, filter, repositoryLookup }: Viewer): Promise<LimitsView> {
    const at = now();
    const clientId = filter.client?.clientId;
    const allowance = await store.allowance(owner, at, operator, '', clientId);
    return {
      perRunMicros: allowance.owner.perRunMicros,
      perDayMicros: allowance.owner.perDayMicros,
      perMonthMicros: allowance.owner.perMonthMicros,
      gatewayPerDayMicros: operator.perOwnerDayMicros,
      leftTodayMicros: leftToday(allowance),
      leftThisMonthMicros: leftThisMonth(allowance),
      ...(decides
        ? { usedTodayMicros: allowance.ownerUsedMicros, usedThisMonthMicros: allowance.monthUsedMicros }
        : {}),
      dayEndsAt: dayOf(at).to,
      monthEndsAt: monthOf(at).to,
      ...(clientId ? { clientId } : {}),
      apps: await store.clientLimits(owner, clientId),
      ...(repositoryLookup && { repositoryLookup }),
      ...(decides
        ? { repositories: await store.repositoryLimits(owner), projects: await store.projectLimits(owner) }
        : {}),
      version: allowance.owner.version,
      settingsUrl,
      simulated: true,
    };
  }

  // Use the same stable key for reads, writes and audit. Do not mutate the caller's array.
  function byScope<T extends LimitsInput>(input: T): T {
    return input.projectRepositoryIds
      ? { ...input, projectRepositoryIds: [...input.projectRepositoryIds].sort((a, b) => a - b) }
      : input;
  }

  /** The version is always the owner's, even for a narrower scope. */
  async function limitsFrom(
    owner: string,
    { clientId, repositoryId, projectRepositoryIds }: LimitsInput,
  ): Promise<OwnerLimits> {
    const { owner: own } = await store.allowance(owner, now(), operator);
    if (!clientId && repositoryId === undefined && !projectRepositoryIds) return own;
    const [app] = projectRepositoryIds
      ? await store.projectLimits(owner, projectRepositoryIds)
      : repositoryId === undefined
        ? await store.clientLimits(owner, clientId)
        : await store.repositoryLimits(owner, repositoryId);
    const { perRunMicros, perDayMicros, perMonthMicros } = app ?? NO_SPEND_LIMITS;
    return { perRunMicros, perDayMicros, perMonthMicros, version: own.version };
  }

  async function projectListFull(owner: string, members: number[] | undefined, from: SpendLimits) {
    return (
      members &&
      !changesAny(from, NO_SPEND_LIMITS, differs) &&
      (await store.projectLimits(owner)).length >= SWARM_LIMITS.limitedProjectsMax
    );
  }

  /** What the audit keeps of a change. The month and the app are named where they play a part. */
  const limitsDetail = (
    from: SpendLimits,
    to: SpendLimits,
    { clientId, repositoryId, projectRepositoryIds }: LimitsInput,
  ) => ({
    fromPerRunMicros: from.perRunMicros,
    fromPerDayMicros: from.perDayMicros,
    perRunMicros: to.perRunMicros,
    perDayMicros: to.perDayMicros,
    ...(from.perMonthMicros === null && to.perMonthMicros === null
      ? {}
      : { fromPerMonthMicros: from.perMonthMicros, perMonthMicros: to.perMonthMicros }),
    ...(clientId ? { clientId } : {}),
    ...(repositoryId !== undefined ? { repositoryId } : {}),
    ...(projectRepositoryIds ? { projectRepositoryIds: projectRepositoryIds.join(',') } : {}),
  });

  const controlsOf = async (owner: string): Promise<ControlsView> => ({
    stoppedAt: await store.stoppedAt(owner),
    stoppedApps: await store.stoppedClients(owner),
  });

  /** End the runs that lost their GitHub account, right away where the runtime answers. */
  const endCoding = async (owner: string) =>
    endNow((await store.working(owner)).filter((run) => run.installationId !== null && run.ending === 'revoke'));

  /** Why nobody can use an open request any more: too old, or no longer what the person was shown. */
  function uselessReason(approval: SpendApproval, limitsVersion: number, web: WebNow): Denied | null {
    if (approval.state === 'used' || now() >= approval.expiresAt) {
      return fail('approval_expired', 'The approval can no longer be used');
    }
    // The runtime would refuse the run, and the approval would be used up for nothing.
    if (
      (approval.terms.reviewFeedback && (!web?.ok || !web.reviewFeedback)) ||
      !presetsNow(approval.owner, web, workspaceProfile(approval.terms.priceVersion)?.instance).some((preset) =>
        stillRunnable(approval.terms, preset, issuesPerRun, offered),
      )
    ) {
      return fail(
        'approval_expired',
        'The AI model, its prices or its limits changed since this was asked for. Nothing was started or spent',
      );
    }
    return approval.limitsVersion === limitsVersion ? null : limitsChanged();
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
    async channel(principal: Principal | undefined, input: ChannelInput) {
      const read = input.action === 'read' || input.action === 'wait';
      const viewer = viewerOf(principal, read ? SCOPES.swarmRead : SCOPES.swarmRun);
      if ('ok' in viewer) return refused(principal, 'channel', viewer);
      const result = await channelOperation(db, viewer.filter, input, now);
      await audit.record(principal, {
        action: `swarm.channel.${input.action}`,
        outcome: result.ok ? 'success' : 'denied',
        detail: { reason: result.ok ? null : result.error.code },
      });
      return result;
    },

    /** What a run would do, and its cap. Stores nothing and spends nothing. */
    async preview(
      principal: Principal | undefined,
      asked: WorkInput,
      /** A trigger rule records its own consent, so its estimate shows all that such a rule may allow. */
      forRule = false,
    ): Promise<SwarmResult<QuoteView>> {
      const input = asSingle(asked);
      // With GitHub connected the answer quotes the repository, so it takes the right to work on it.
      const reads = github && input.repository ? SCOPES.swarmRun : SCOPES.swarmRead;
      const viewer = viewerOf(principal, reads);
      if ('ok' in viewer || !principal) return refused(principal, 'preview', 'ok' in viewer ? viewer : notFound());
      const closed = closedTo(viewer.owner);
      if (closed) return refused(principal, 'preview', closed);
      const unavailable = privateGate(input.privacy, viewer.owner);
      if (unavailable) return unavailable;
      const stopped = await stoppedFor(viewer.owner, principal?.clientId ?? '');
      // Nothing can start, so GitHub is not asked about work that has to wait anyway.
      if (stopped && reads === SCOPES.swarmRun) return stopped;
      const allowance = await store.allowance(viewer.owner, now(), operator, '', principal?.clientId);
      const plan = planStart(allowance, input.capMicros, leastOf(input));
      if (!plan.ok) return stopped ?? plan;
      const web = await webNow(viewer.owner);
      const blocked = dedicatedRefusal(web, input, viewer.owner);
      if (blocked) return blocked;
      const found = await handover.gather(
        viewer.filter,
        jobPrincipal(principal),
        input,
        capFor(viewer.owner, input, plan.value.capMicros),
      );
      if (!found.ok) return stopped ?? found;
      const pins = await pinsOf(principal, input, found.value.work.repository, found.value.work.installationId, true);
      if (!pins.ok) return stopped ?? pins;
      const { work, files } = found.value;
      const today = presetsNow(viewer.owner, web, input.workspace)[0] ?? preset;
      const allowed =
        forRule || !input.repository ? offered : await forConnection(viewer.owner, web, !!plan.value.asks);
      const chosen = await withSkills(
        principal,
        input,
        termsOf(input, work, files, retention, today, found.value.capMicros, allowed, pins.value),
        // A rule runs on text of other people, which must not choose what an agent reads.
        !forRule && !web?.cloudId,
        web,
      );
      if (!chosen.ok) return stopped ?? chosen;
      const { terms } = chosen.value;
      const full = (await store.working(viewer.owner)).length >= ownerSlots;
      const shownTerms = termsView(terms, false);
      // A run with tools reaches no web, so nothing is said about searching it.
      const lines = [
        ...(web?.cloudId ? ['This session uses your Cloudflare deployment and its own model credentials.'] : []),
        ...(needsModel(web, today.model)
          ? canConnect(web, today.model)
            ? [connectModel, connectRemedy]
            : [noModel]
          : []),
        ...(shownTerms.plan ?? []),
        ...(terms.tools ? [] : webLines(input.profile, terms.priceVersion, web)),
      ];
      return ok({
        ...shownTerms,
        ...(lines.length > 0 ? { plan: lines } : {}),
        dataHandling: dataHandling(terms),
        simulated: true,
        approvalRequired: plan.value.asks,
        ...(plan.value.asks ? { approvalReason: plan.value.why } : {}),
        blockedBy: stopped
          ? stopped.error.code === 'app_stopped'
            ? 'app_stopped'
            : 'emergency_stopped'
          : needsModel(web, today.model)
            ? 'runtime_unavailable'
            : full
              ? 'run_limit'
              : null,
        limits: {
          runningRuns: ownerSlots,
          concurrentWorkers: workersOf(terms),
          attempts: terms.maxAttempts ?? SWARM_LIMITS.maxAttempts,
          maxDurationMs: terms.maxDurationMs,
          perRequest: issuesPerRun,
        },
      });
    },

    /**
     * One call to start, ask, continue and recover. It starts the run when the limits let it, and asks
     * the person when they do not; the same call after they approved or made room starts the run, and
     * every later one returns that run. An approval starts exactly what was shown, or nothing. What
     * can change between reading and storing is checked again as the run is stored: then nothing is
     * written, and everything is worked out anew.
     */
    async start(
      principal: Principal | undefined,
      sent: WorkStart,
      origin: JobOrigin,
      unattended?: Unattended,
    ): Promise<SwarmResult<StartView>> {
      const input = asSingle(sent);
      const viewer = agentGate(principal, SCOPES.swarmRun);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'run.start', 'ok' in viewer ? viewer : notFound());
      }
      const self = jobPrincipal(principal);
      const key = input.idempotencyKey;
      const { owner } = viewer;
      /** The run this call started before, if it did. */
      const before = async (): Promise<SwarmResult<StartView> | null> => {
        const existing = await store.runByKey(self, key);
        if (!existing) return null;
        return (await repeats(input, existing.requestDigest, presetTermsOf(existing.request)))
          ? ok(
              startedView(
                await current(existing),
                viewer,
                true,
                laterLines(leftOutOf(input, existing.request), existing.request.profile === 'coding'),
              ),
            )
          : fail('idempotency_conflict', 'This idempotencyKey already started other work');
      };
      const repeated = await before();
      if (repeated) return repeated;
      const closed = closedTo(owner);
      if (closed) return refused(principal, 'run.start', closed);
      const checkingAt = now();
      const accessChanged = async ({ installationId, terms }: Ready) => {
        if (installationId === null) return false;
        const guard = accessUnchanged(installationId, terms.repository?.repositoryId ?? null, checkingAt);
        return !!(await db
          .prepare(`SELECT 1 WHERE NOT ${guard.sql}`)
          .bind(...guard.params)
          .first());
      };
      const lost = () => fail('repository_not_allowed', 'GitHub access changed while this request was being checked');
      // Skill copies that no run and no request names yet. They are removed again, so that a start that
      // ends otherwise, or begins anew, leaves none behind.
      const copies = new Set<string>();
      const drop = async () => {
        await content.dropSkills(owner, [...copies]);
        copies.clear();
      };
      const named = (files: readonly TermsFile[]) => {
        for (const file of files) copies.delete(file.id);
      };
      const attempts = async (): Promise<SwarmResult<StartView>> => {
        for (let attempt = 0; attempt < SWARM_LIMITS.startTries; attempt += 1) {
          await drop();
          const stopped = await stoppedFor(owner, self.clientId);
          if (stopped) return refused(principal, 'run.start', stopped);
          let asked = await store.approvalByKey(self, key);
          const unavailable = privateGate(input.privacy, owner, asked?.terms.model);
          if (unavailable) return unavailable;
          if (asked && !(await repeats(input, asked.termsDigest, asked.terms))) {
            return fail('approval_mismatch', 'This differs from what the approval was asked for');
          }
          if (asked?.state === 'denied') return fail('approval_denied', 'This request was refused or withdrawn');
          const allowance = await store.allowance(owner, now(), operator, '', self.clientId);
          // A limit of another app may have changed between the two reads, which moves this approval along.
          if (asked && asked.limitsVersion !== allowance.owner.version) {
            asked = (await store.approvalByKey(self, key)) ?? asked;
          }
          const web = await webNow(owner);
          if (
            asked?.terms.agentkitMcp &&
            (!deps.skills ||
              !web?.ok ||
              !web.agentkitMcp ||
              principal.kind !== 'user' ||
              !hasScope(principal, SCOPES.skillsRead) ||
              principal.expiresAt * 1000 <= now())
          )
            return fail('approval_mismatch', 'AgentKit MCP access changed. Request a new run.');
          if (asked && asked.terms.cloudId !== web?.cloudId)
            return fail('approval_mismatch', 'The runtime changed. Request a new run.');
          const blocked = dedicatedRefusal(web, input, owner);
          if (blocked) return blocked;
          if (web?.cloudId && (asked?.terms.tools?.length || asked?.terms.files.some((file) => file.kind === 'skill')))
            return fail('runtime_unavailable', 'Connected tools and gateway skills require the gateway runtime.');
          const selected = web?.personal?.model ?? presetsOf(owner)[0].model;
          if (asked && asked.terms.model.credentialId !== selected.credentialId) {
            return fail('approval_mismatch', 'Your model key selection has changed. Request a new run.');
          }
          if (needsModel(web, asked?.terms.model ?? selected)) {
            if (!canConnect(web, asked?.terms.model ?? selected)) return fail('runtime_unavailable', noModel);
            const error = { code: 'runtime_unavailable' as const, message: connectModel, retryable: false };
            return { ok: false, error: { ...error, remediation: connectRemedy } };
          }
          // Without the answer nobody can tell whether the approved prices are still those of today.
          if (asked && web && !web.ok && now() < asked.expiresAt) return failWith(web.error);
          const useless = asked && uselessReason(asked, allowance.owner.version, web);
          let ready: SwarmResult<Ready>;
          if (asked?.state === 'approved' && !useless) {
            const cap = approvedCap(allowance, input.capMicros, asked.terms.capMicros ?? 0, leastMicros(asked.terms));
            if (!cap.ok) return cap;
            const confirmed = await confirmedTerms(owner, asked);
            if (!confirmed.ok)
              return confirmed.error.retryable ? confirmed : refused(principal, 'run.start', confirmed);
            const { github: person } = confirmed.value;
            const terms = { ...confirmed.value.terms, capMicros: cap.value };
            if (terms.repository) {
              const room = await store.repositoryBudget(owner, github ? terms.repository.repositoryId : null, now());
              if (room !== null && cap.value > room) return repositoryRefusal(room);
            }
            const changed = await handover.recheck(owner, input, terms);
            if (changed) return changed;
            if (terms.tools) {
              // What the person approved is exactly what the agent gets, or nothing starts.
              const current = await pinsOf(principal, input, terms.repository, person?.installationId ?? null);
              if (!current.ok) return current;
              if (
                current.value?.length !== terms.tools.length ||
                current.value.some((pin, i) => {
                  const shown = terms.tools?.[i];
                  return (
                    pin.connectionId !== shown?.connectionId ||
                    pin.tool !== shown.tool ||
                    pin.fingerprint !== shown.fingerprint ||
                    pin.grantExpiresAt !== shown.grantExpiresAt
                  );
                })
              ) {
                return fail(
                  'approval_expired',
                  'A connected tool changed since this was asked for. Nothing was started',
                );
              }
            }
            ready = ok({
              terms,
              ...(person ? { github: person } : {}),
              installationId: asked.installationId,
              approval: asked,
            });
          } else {
            if (unattended && input.tools) {
              return fail('tools_unavailable', 'A trigger rule cannot name connected tools. Nothing was started');
            }
            const plan = planStart(allowance, input.capMicros, leastOf(input));
            if (!plan.ok) return plan;
            if (unattended && plan.value.asks) {
              const { error } = fail('limit_reached', `Nothing was started: ${plan.value.why}. A trigger never asks`);
              return { ok: false, error: { ...error, limit: plan.value.limit } };
            }
            if (plan.value.asks && asked) {
              if (useless) return useless;
              return ok(askedView(asked, plan.value.why, web));
            }
            // New terms would name the price list without search, and the run would pay a model that cannot search.
            if (web && !web.ok) return failWith(web.error);
            // A person who is asked reads the terms. Without that, only what the rule or the connection recorded.
            const allowed = unattended
              ? { ...offered, ciFix: offered.ciFix && unattended.updatesDraft }
              : input.repository
                ? await forConnection(owner, web, !!plan.value.asks)
                : offered;
            ready = await freshTerms(principal, viewer, input, plan.value.capMicros, web, allowed);
            if (!ready.ok) return ready;
            const chosen = await withSkills(principal, input, ready.value.terms, !unattended && !web?.cloudId, web);
            if (!chosen.ok) return chosen;
            if (unattended && !fitsRule(unattended, ready.value)) {
              return fail(
                'repository_not_allowed',
                'The repository, installation or model differs from the trigger rule',
              );
            }
            const { terms: withCopies, bundles } = chosen.value;
            const stored = await keepSkills(principal, withCopies, bundles, input.skills !== undefined, copies);
            if (!stored.ok) return stored;
            ready = ok({ ...ready.value, terms: stored.value });
            if (plan.value.asks) {
              const { terms, installationId } = ready.value;
              const digest = await digestOf(input, terms);
              const at = now();
              if (at >= firstGrantExpiry(terms))
                return fail('tool_not_usable', 'An API Vault grant expired. Nothing was started');
              const id = `swa_${bareUuid()}`;
              await store.insertApproval(
                {
                  principal: self,
                  id,
                  key,
                  digest,
                  terms: web?.cloudId ? { ...terms, cloudId: web.cloudId } : terms,
                  installationId,
                  checkingAt,
                  limitsVersion: allowance.owner.version,
                },
                at,
                committed(principal, {
                  action: 'swarm.approval.request',
                  outcome: 'approval_required',
                  target: id,
                  detail: { capMicros: terms.capMicros, profile: terms.profile },
                }),
              );
              const waiting = await store.approvalByKey(self, key);
              if (waiting?.id === id) {
                named(terms.files);
                return ok(askedView(waiting, plan.value.why, web));
              }
              const refusal = !waiting && (await stoppedFor(owner, self.clientId));
              if (refusal) return refused(principal, 'run.start', refusal);
              if (!waiting && (await accessChanged(ready.value))) return lost();
              if (!waiting) return fail('too_many_approvals', 'Too many requests wait for a decision');
              continue;
            }
          }
          const created = await create(
            principal,
            { work: input, origin, ready: ready.value, asked, allowance },
            checkingAt,
            web?.cloudId,
          );
          if (created) named(ready.value.terms.files);
          const run = await store.runByKey(self, key);
          if (run && !created && !(await repeats(input, run.requestDigest, presetTermsOf(run.request)))) {
            return fail('idempotency_conflict', 'This idempotencyKey already started other work');
          }
          if (run) {
            const lines = created && !run.request.tools ? webLines(run.request.profile, run.priceVersion, web) : [];
            const left = laterLines(leftOutOf(input, run.request), run.request.profile === 'coding');
            return ok(startedView(await current(run), viewer, !created, [...left, ...lines]));
          }
          if (await accessChanged(ready.value)) return lost();
          if ((await store.working(owner)).length >= ownerSlots) {
            return (await stoppedFor(owner, self.clientId)) ?? fail('run_limit', 'Another run is still running');
          }
        }
        return fail('limit_reached', 'Many runs are starting at this moment. Nothing was started or spent');
      };
      const outcome = await attempts();
      await drop();
      if (outcome.ok && outcome.value.status === 'started') return outcome;
      // The same call may have started the run between two reads of this one, and used up the limit that
      // refused it or asked for an approval.
      return (await before()) ?? outcome;
    },

    async status(principal: Principal | undefined, runId: string): Promise<SwarmResult<RunView>> {
      const found = await visible(principal, SCOPES.swarmRead, 'run.read', runId, { stateOnly: true });
      if ('ok' in found) return found;
      const { viewer } = found;
      const run = await current(found.run);
      const view = shown(run, viewer);
      if (!viewer.decides || run.phase !== 'running' || run.ending || run.capMicros === null) return ok(view);
      if (run.clientId.startsWith(TRIGGER_CLIENT_PREFIX)) return ok({ ...view, raisableToMicros: run.capMicros });
      const allowance = await store.allowance(viewer.owner, run.createdAt, operator, runId);
      const room = await repositoryRoom(run);
      return ok({
        ...view,
        raisableToMicros: Math.max(run.capMicros, Math.min(highestCap(allowance), room ?? Infinity)),
      });
    },

    /** The caller's runs, newest first, as last known. */
    async list(principal: Principal | undefined, page: PageInput): Promise<SwarmResult<{ runs: RunView[] }>> {
      const viewer = viewerOf(principal, SCOPES.swarmRead);
      if ('ok' in viewer) return refused(principal, 'run.list', viewer);
      const runs = (await store.runs(viewer.filter, page)).map((run) => shown(run, viewer));
      // The plan of a run comes with that run alone, which keeps the list short.
      return ok({ runs: runs.map(({ plan: _, ...run }) => run) });
    },

    /**
     * Events after a cursor, or only those of one assignment or of some types. Reading them again, or
     * from any earlier cursor, is always possible.
     */
    async events(principal: Principal | undefined, runId: string, page: EventsPage): Promise<SwarmResult<EventsView>> {
      const found = await visible(principal, SCOPES.swarmRead, 'run.events', runId);
      if ('ok' in found) return found;
      const run = content.served(await current(found.run), found.viewer.decides);
      const deleted = run.contentState === 'purging' || run.contentState === 'purged' || run.runtimePurge;
      if (deleted) return fail('content_deleted', 'The events of this run were deleted');
      const view = { runId, state: run.state, finished: isFinished(run) };
      if (!run.snapshot) return ok({ ...view, events: [], nextAfter: page.after, lastSeq: 0 });
      const read = await readEvents(found.viewer.access, runId, page);
      return read.ok ? ok({ ...view, ...read.value }) : read;
    },

    /**
     * What the commands of one assignment printed since `cursor`, for the person on the console only.
     * The text is untrusted and may hold an unusual secret: it is passed on and kept nowhere.
     */
    async output(
      principal: Principal | undefined,
      runId: string,
      assignmentId: string,
      cursor: OutputCursor | null,
    ): Promise<SwarmResult<RunOutput>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'run.output', viewer);
      const stored = await store.run(viewer.filter, runId);
      if (!stored) return notFound();
      const run = content.served(stored, viewer.decides);
      if (run.contentState === 'purging' || run.contentState === 'purged' || run.runtimePurge) {
        return fail('content_deleted', 'The output of this run was deleted');
      }
      if (!run.snapshot) return ok({ state: 'none', output: null });
      const answer = await runtime.live?.output(viewer.access, runId, assignmentId, cursor);
      // A runtime, or a run object, of an earlier release shows none.
      if (!answer || (!answer.ok && answer.error.code === 'capability_denied')) {
        return fail('capability_denied', 'Live output is not available for this run');
      }
      if (!answer.ok) return failWith(answer.error);
      // Once for each time somebody starts to watch: the reads that follow carry the epoch of the output,
      // also when they fell behind. No cursor, a made-up one and one from before the sandbox restarted do not.
      if (answer.output && cursor?.epoch !== answer.output.epoch) {
        await audit.record(principal, { action: 'swarm.run.output', outcome: 'success', target: runId });
      }
      return ok({ state: answer.state, output: answer.output });
    },

    /**
     * The person's side of a preview: one entry to it, more time for its open pages, or its end. The
     * address holds a one-time entry, so it is answered to the console and recorded nowhere.
     */
    async runPreview(
      principal: Principal | undefined,
      runId: string,
      assignmentId: string,
      action: PreviewAction,
    ): Promise<SwarmResult<PreviewAnswer>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'run.preview', viewer);
      const stored = await store.run(viewer.filter, runId);
      if (!stored) return notFound();
      const run = content.served(stored, viewer.decides);
      if (run.contentState === 'purging' || run.contentState === 'purged' || run.runtimePurge) {
        return fail('content_deleted', 'This run was deleted');
      }
      const domain = deps.previewDomain;
      if (!domain && action !== 'close') return fail('capability_denied', 'Previews are not available');
      if (action !== 'close' && (run.ending || run.ownerPaused))
        return fail('state_conflict', 'This preview is closed');
      const command = action === 'open' ? { action, domain: domain as string } : { action };
      const answer = await runtime.previews?.act(viewer.access, runId, assignmentId, command);
      if (!answer || (!answer.ok && answer.error.code === 'capability_denied')) {
        return fail('capability_denied', 'Previews are not available for this run');
      }
      if (!answer.ok) return failWith(answer.error);
      if (action !== 'keep') {
        await audit.record(principal, { action: `swarm.run.preview_${action}`, outcome: 'success', target: runId });
      }
      // So that the next read of the run already says what changed.
      if (action === 'close') await reconcile(stored);
      const { entry } = answer;
      if (action !== 'open' || !entry || !domain) return ok({});
      const fragment = new URLSearchParams({ app: entry.label, grant: entry.grant });
      return ok({ url: `https://open.${domain}/#${fragment}`, expiresAt: entry.expiresAt });
    },

    /**
     * What one assignment sent and was sent, after `after`, for the person on the console only. Agents
     * wrote the text: it is passed on and kept nowhere.
     */
    async messages(
      principal: Principal | undefined,
      runId: string,
      assignmentId: string,
      after: number,
    ): Promise<SwarmResult<RunMessages>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'run.messages', viewer);
      const stored = await store.run(viewer.filter, runId);
      if (!stored) return notFound();
      const run = content.served(stored, viewer.decides);
      if (run.contentState === 'purging' || run.contentState === 'purged' || run.runtimePurge) {
        return fail('content_deleted', 'The messages of this run were deleted');
      }
      if (!run.snapshot) return ok({ messages: [], more: false });
      const answer = await runtime.mail?.messages(viewer.access, runId, assignmentId, after);
      // A runtime, or a run object, of an earlier release shows none.
      if (!answer || (!answer.ok && answer.error.code === 'capability_denied')) {
        return fail('capability_denied', 'Messages are not available for this run');
      }
      if (!answer.ok) return failWith(answer.error);
      // Every read that hands out text: places count over the whole run, so a later one can reach nearly all.
      if (answer.messages.length > 0) {
        await audit.record(principal, { action: 'swarm.run.messages', outcome: 'success', target: runId });
      }
      return ok({ messages: answer.messages, more: answer.more });
    },

    /**
     * What the agents of a run said and did, after `after`, for the person on the console only. Agents
     * wrote the text: it is passed on and kept nowhere.
     */
    async transcript(
      principal: Principal | undefined,
      runId: string,
      after: number,
    ): Promise<SwarmResult<TranscriptPage>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'run.transcript', viewer);
      const stored = await store.run(viewer.filter, runId);
      if (!stored) return notFound();
      const run = content.served(stored, viewer.decides);
      if (run.contentState === 'purging' || run.contentState === 'purged' || run.runtimePurge) {
        return fail('content_deleted', 'The transcript of this run was deleted');
      }
      if (!run.snapshot) return ok({ entries: [], next: after, more: false, trimmed: false });
      const answer = await runtime.transcripts?.read(viewer.access, runId, after);
      // A runtime, or a run object, of an earlier release keeps none.
      if (!answer || (!answer.ok && answer.error.code === 'capability_denied')) {
        return fail('capability_denied', 'The transcript is not available for this run');
      }
      if (!answer.ok) return failWith(answer.error);
      const { next, more, trimmed, began } = answer;
      // Once for each time somebody watches. The run says when entries first leave it, so no cursor hides a read.
      if (began) {
        await audit.record(principal, { action: 'swarm.run.transcript', outcome: 'success', target: runId });
      }
      return ok({ entries: await withServerNames(run, answer.entries), next, more, trimmed });
    },

    async result(principal: Principal | undefined, runId: string): Promise<SwarmResult<ResultView>> {
      const found = await visible(principal, SCOPES.swarmRead, 'run.result', runId);
      if ('ok' in found) return found;
      const run = content.served(await current(found.run), found.viewer.decides);
      if (!isFinished(run)) return fail('not_finished', `The run is ${run.state}`);
      const spend = spendOf(run);
      const files = await content.view(run);
      const titles = new Map(isTeam(run) ? piecesOfRun(run.request).map((piece) => [piece.id, piece.title]) : []);
      return ok({
        runId,
        state: run.state,
        reason: run.reason,
        ...(isTeam(run)
          ? { outcome: outcomeOf(run, files, (await stoppedFor(run.owner, run.clientId))?.error.code) }
          : {}),
        assignments: (run.snapshot?.assignments ?? []).map(
          ({ id, title, state, reason, summary, artifacts, effects, checkpoint, actualMicros, unknownMicros }) => ({
            id,
            title: titles.get(id) ?? title,
            state,
            reason,
            summary,
            artifacts,
            effects,
            checkpoint,
            actualMicros,
            ...(unknownMicros === undefined ? {} : { unknownMicros }),
          }),
        ),
        files,
        ...(deps.pages && files.some((file) => file.state === 'ready')
          ? { filesUrl: `${deps.pages.console}/${encodeURIComponent(runId)}/files` }
          : {}),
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
      if (run.ending) return fail('state_conflict', 'The run is ending');
      if (input.action === 'resume' && run.ownerPaused && !viewer.decides) {
        return fail('owner_paused', 'The owner paused this run');
      }
      // Prefixed, so an agent can never use up the id of a cancel, a revocation or an owner's request.
      const commandId = `${viewer.decides ? 'owner' : 'client'}:${input.requestId ?? crypto.randomUUID()}`;
      let command: RunCommand;
      if (input.action === 'steer' || input.action === 'stop_issue') {
        const named = pieceOf(run, input.issue);
        if (!named.ok) return named;
        const assignmentId = named.value.id;
        command =
          input.action === 'steer'
            ? { kind: 'steer', commandId, assignmentId, text: input.text }
            : { kind: 'stop_assignment', commandId, assignmentId };
      } else if (input.action === 'move_issue') {
        const named = pieceOf(run, input.issue);
        if (!named.ok) return named;
        const next = input.before === undefined ? null : pieceOf(run, input.before);
        if (next && !next.ok) return next;
        command = {
          kind: 'move_assignment',
          commandId,
          assignmentId: named.value.id,
          before: next?.value.id ?? null,
        };
      } else {
        command = { kind: input.action, commandId };
      }
      if (input.action === 'pause' && viewer.decides) await store.setOwnerPaused(run, true);
      if (!(await store.mayCommand(run))) return fail('state_conflict', 'The run is not running');
      const pausing = input.action === 'pause' && !viewer.decides;
      const refusedPause = (error: SwarmError) =>
        ['invalid_request', 'idempotency_conflict', 'state_conflict', 'capability_denied'].includes(error.code);
      if (run.clientPauseId && (input.action === 'resume' || (pausing && commandId !== run.clientPauseId))) {
        // A pending pause might not have reached the coordinator yet. Replay its exact command first.
        // A later delivery of the original RPC can then only read the latest snapshot.
        const pending = await runtime.command(viewer.access, runId, { kind: 'pause', commandId: run.clientPauseId });
        if (pending.ok) await observe(run, pending.run);
        else if (!refusedPause(pending.error)) return failWith(pending.error);
        await store.clientPause(run, run.clientPauseId, undefined);
      }
      if (pausing && commandId !== run.clientPauseId && !(await store.clientPause(run, undefined, commandId)))
        return fail('state_conflict', 'The run changed during the pause. Check its status and retry.');
      const answer = await runtime.command(viewer.access, runId, command);
      if (!answer.ok) {
        // A missing reply may hide a committed pause. Keep the fence until a successful retry or resume.
        if (pausing && refusedPause(answer.error)) await store.clientPause(run, commandId, undefined);
        return input.action === 'move_issue' ? moveRefused(answer.error) : failWith(answer.error);
      }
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
      const changedPause = input.action === 'pause' || input.action === 'resume';
      if (!changedPause) await recorded();
      const view = shown(await observe(run, answer.run), viewer);
      if (changedPause) {
        if (pausing) await store.clientPause(run, commandId, undefined);
        await recorded();
      }
      if (input.action === 'stop_issue') return ok({ ...view, message: stoppedMessage(run, view, input.issue) });
      return ok(input.action === 'move_issue' ? { ...view, message: orderMessage(view) } : view);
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
        if (capMicros < run.capMicros || capMicros > SWARM_LIMITS.largestLimitMicros) {
          return fail(
            'invalid_request',
            `The new limit must be from ${usd(run.capMicros)} to ${usd(SWARM_LIMITS.largestLimitMicros)}`,
          );
        }
        if (capMicros === run.capMicros) return ok(shown(run, viewer));
        if (run.clientId.startsWith(TRIGGER_CLIENT_PREFIX))
          return fail('limit_reached', 'A GitHub trigger already reserved the full limit of this run');
        const spend = spendOf(run);
        const used = spend.actualMicros + spend.heldMicros + spend.unknownMicros;
        if (capMicros > (spend.capMicros ?? run.capMicros) && capMicros <= used) {
          return fail(
            'invalid_request',
            `The run already used ${usd(used)}. A new limit must be above that to continue it`,
          );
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
        if (capMicros > held) {
          const room = await repositoryRoom(run);
          if (room !== null && capMicros > room) return repositoryRefusal(room);
        }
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
      if (!(await store.mayCommand(run))) return fail('state_conflict', 'The run is not running');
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
      const web = waiting.length > 0 ? await webNow(viewer.owner) : null;
      return ok({ approvals: waiting.map((approval) => approvalShown(approval, web, true)) });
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
          return fail('emergency_stopped', EMERGENCY_STOP);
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
        ? ok(approvalShown(decided, await webNow(viewer.owner)))
        : fail('already_decided', `This request was already ${effective}`);
    },

    async controls(principal: Principal | undefined): Promise<SwarmResult<ControlsView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'controls.read', viewer);
      return ok(await controlsOf(viewer.owner));
    },

    /** Authorize before metering a lookup, so a different app cannot exhaust the account page's quota. */
    async limitsRepositoryReader(
      principal: Principal | undefined,
    ): Promise<SwarmResult<(repository: string) => Promise<SwarmResult<LimitRepository>>>> {
      const viewer = accountGate(principal);
      const action = 'limits.resolve';
      if ('ok' in viewer || !principal) return refused(principal, action, 'ok' in viewer ? viewer : notFound());
      if (!github || !viewer.repositoryLookup)
        return refused(
          principal,
          action,
          fail('coding_unavailable', 'This gateway is not set up to work on repositories'),
        );
      return ok(async (repository: string) => {
        const resolved = await github.limitRepository(viewer.owner, repository);
        if (!resolved.ok) return refused(principal, action, resolved);
        await audit.record(principal, {
          action: 'swarm.limits.resolve',
          outcome: 'success',
          detail: { repositoryId: resolved.value.repositoryId },
        });
        return resolved;
      });
    },

    /** The limits that apply to the owner's next run. */
    async limits(principal: Principal | undefined): Promise<SwarmResult<LimitsView>> {
      const account = accountGate(principal);
      const viewer = 'owner' in account ? account : viewerOf(principal, SCOPES.swarmRead);
      if ('ok' in viewer) return refused(principal, 'limits.read', viewer);
      return ok(await limitsOf(viewer));
    },

    /**
     * Set a limit that is new or smaller, at once: for the person, and for an agent they told to. It
     * never makes one larger, also not when two callers change limits together. Runs that already work
     * keep their terms. Approvals that were not used yet no longer count: all of them for a limit of the
     * person, only those of the app for a limit of one app.
     */
    async lowerLimits(principal: Principal | undefined, input: LimitsInput): Promise<SwarmResult<LimitsLoweredView>> {
      const viewer = viewerOf(principal, SCOPES.swarmRun);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'limits.lower', 'ok' in viewer ? viewer : notFound());
      }
      const { owner } = viewer;
      const scoped = byScope(input);
      const { clientId, repositoryId, projectRepositoryIds } = scoped;
      if (
        (repositoryId !== undefined || projectRepositoryIds) &&
        (!viewer.decides || clientId !== undefined || (repositoryId !== undefined && projectRepositoryIds))
      ) {
        return refused(
          principal,
          'limits.lower',
          fail('principal_not_allowed', 'Only the owner can set a repository or project limit separately'),
        );
      }
      if (clientId && !viewer.decides && clientId !== viewer.filter.client?.clientId) {
        return refused(
          principal,
          'limits.lower',
          fail('principal_not_allowed', 'An app can set a limit for itself only. Nothing changed'),
        );
      }
      for (let attempt = 0; attempt < SWARM_LIMITS.startTries; attempt += 1) {
        const from = await limitsFrom(owner, scoped);
        const {
          perRunMicros = from.perRunMicros,
          perDayMicros = from.perDayMicros,
          perMonthMicros = from.perMonthMicros,
        } = input;
        const to = { perRunMicros, perDayMicros, perMonthMicros };
        if (changesAny(from, to, loosens)) {
          return refused(
            principal,
            'limits.lower',
            fail(
              'limit_not_lowered',
              'This would raise or remove a limit. Nothing changed',
              settingsUrl ? `Only the person can do that, signed in here: ${settingsUrl}` : undefined,
            ),
          );
        }
        if (changesAny(from, to, differs) && (await projectListFull(owner, projectRepositoryIds, from)))
          return fail('limit_reached', 'Remove an existing project limit before adding another');
        const done =
          !changesAny(from, to, differs) ||
          (await store.setLimits(
            owner,
            { ...to, clientId, repositoryId, projectRepositoryIds, version: from.version, keepsApprovals: false },
            now(),
            committed(principal, {
              action: 'swarm.limits.lower',
              outcome: 'success',
              detail: limitsDetail(from, to, scoped),
            }),
          ));
        if (done) return ok({ ...(await limitsOf(viewer)), ...workingUnder(await store.working(owner), viewer) });
      }
      return fail('limit_reached', 'The limits are being changed at this moment. Nothing changed');
    },

    /**
     * Set the limits as the person wants them, also higher or to none. The one way to allow more, for
     * {@link accountGate} alone. Based on the limits the person saw: if they changed since, nothing
     * happens. Requests that wait for a decision stay open unless a limit became smaller.
     */
    async setLimits(principal: Principal | undefined, input: LimitsChoice): Promise<SwarmResult<LimitsLoweredView>> {
      const viewer = accountGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'limits.set', 'ok' in viewer ? viewer : notFound());
      }
      const { owner } = viewer;
      const scoped = byScope(input);
      const { perRunMicros, perDayMicros, version, clientId, repositoryId, projectRepositoryIds } = scoped;
      if ([clientId, repositoryId, projectRepositoryIds].filter((v) => v !== undefined).length > 1)
        return fail('invalid_request', 'Choose one app, repository or project');
      const from = await limitsFrom(owner, scoped);
      const { perMonthMicros = from.perMonthMicros } = input;
      const to = { perRunMicros, perDayMicros, perMonthMicros };
      if (changesAny(from, to, differs)) {
        if (await projectListFull(owner, projectRepositoryIds, from))
          return fail('limit_reached', 'Remove an existing project limit before adding another');
        // Something got smaller when going back would allow more.
        const lowers = changesAny(to, from, loosens);
        const done = await store.setLimits(
          owner,
          { ...to, clientId, repositoryId, projectRepositoryIds, version, keepsApprovals: !lowers },
          now(),
          committed(principal, {
            action: 'swarm.limits.set',
            outcome: 'success',
            detail: limitsDetail(from, to, scoped),
          }),
        );
        if (!done) return fail('limits_changed', 'The limits were changed since they were read. Nothing changed');
      }
      return ok({ ...(await limitsOf(viewer)), ...workingUnder(await store.working(owner), viewer) });
    },

    /** The GitHub account of the owner. Only the person sees or changes it, from the console. */
    async github(principal: Principal | undefined): Promise<SwarmResult<GitHubView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'github.read', viewer);
      if (!github) return notFound('connection');
      const installUrl = await github.installUrl();
      // So that the page says what a connection allows on this gateway.
      const web = offered.ciFix ? await webNow() : null;
      return ok({
        ...(installUrl && { installUrl }),
        ...(await github.view(viewer.owner)),
        ...(offered.ciFix && { fixesChecks: true as const }),
        ...(web?.ok && web.reviewFeedback && { reviewFeedback: true as const }),
      });
    },

    /** Authorize before metering, as for the lookup on the account page. */
    async githubRepositoriesReader(
      principal: Principal | undefined,
    ): Promise<SwarmResult<(cursor: string | null) => Promise<SwarmResult<GitHubRepositories>>>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'github.read', viewer);
      if (!github) return notFound('connection');
      return ok((cursor: string | null) => github.repositories(viewer.owner, cursor));
    },

    async connectGitHub(
      principal: Principal | undefined,
      /** False connects without letting unasked runs push further commits to their drafts. */
      input: { updatesDraft?: boolean | undefined; reviewFeedback?: boolean | undefined } = {},
    ): Promise<SwarmResult<{ url: string }>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer) return refused(principal, 'github.connect', viewer);
      if (!github) return notFound('connection');
      if (input.reviewFeedback) {
        const web = offered.ciFix && input.updatesDraft !== false ? await webNow() : null;
        if (!web?.ok || !web.reviewFeedback) return fail('coding_unavailable', 'Review updates are not available');
      }
      return github.begin(viewer.owner, input.updatesDraft !== false, input.reviewFeedback === true);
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
      if (!done.ok) return refused(principal, 'github.connect', done);
      await endCoding(viewer.owner);
      return done;
    },

    /** Only the GitHub webhook, after checking its signature. Never disconnect the person's other repositories. */
    async loseGitHubAccess(loss: AccessLoss, body: Uint8Array): Promise<void> {
      const owners = await revokeInstallation(db, audit, deps.github?.connector, loss, body, now);
      for (const owner of new Set(owners)) await endCoding(owner);
    },

    /** Withdraws the consent for draft pull requests: runs on a repository end, and no new one can name one. */
    async disconnectGitHub(principal: Principal | undefined): Promise<SwarmResult<GitHubView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'github.disconnect', 'ok' in viewer ? viewer : notFound());
      }
      if (!github) return notFound('connection');
      const commit = committed(principal, { action: 'swarm.github.disconnect', outcome: 'success' });
      const view = await github.disconnect(viewer.owner, commit);
      await endCoding(viewer.owner);
      return ok(view);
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

    async liftStop(principal: Principal | undefined): Promise<SwarmResult<ControlsView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'emergency_stop.lift', 'ok' in viewer ? viewer : notFound());
      }
      const lifted = await store.liftStop(
        viewer.owner,
        now(),
        committed(principal, { action: 'swarm.emergency_stop.lift', outcome: 'success' }),
      );
      if (!lifted)
        return refused(
          principal,
          'emergency_stop.lift',
          fail('emergency_stopped', 'An operator stop is still in effect'),
        );
      return ok(await controlsOf(viewer.owner));
    },

    /**
     * Stop one app: end its runs, void its approvals and refuse its starts until {@link allowClient},
     * also while a token of it is still valid. An app that registers anew has another client id.
     */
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

    /** Let a stopped app start runs again. */
    async allowClient(principal: Principal | undefined, clientId: string): Promise<SwarmResult<ControlsView>> {
      const viewer = deciderGate(principal);
      if ('ok' in viewer || !principal) {
        return refused(principal, 'client.allow', 'ok' in viewer ? viewer : notFound());
      }
      await store.allowClient(
        viewer.owner,
        clientId,
        committed(principal, { action: 'swarm.client.allow', outcome: 'success', target: clientId }),
      );
      return ok(await controlsOf(viewer.owner));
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
      // Three statements in one batch, one for each table.
      const triggerPurge = { ...SWARM_DUE_COST, queries: 3 };
      if (budget.canAfford(triggerPurge)) {
        budget.charge(triggerPurge);
        done.purged += await purgeTriggerRecords(db, now(), SWARM_LIMITS.purgeBatch);
      }
      return done;
    },
  };
}
export type SwarmService = ReturnType<typeof createSwarmService>;

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
const missing = (scope: Scope): { ok: false; error: SwarmFailure } => {
  const denied = fail('insufficient_scope', `This needs ${scope}`, `Sign in again and approve the ${scope} scope.`);
  return { ok: false, error: { ...denied.error, scope } };
};
/** Whether `to` allows more than `from`; null is no limit. */
const loosens = (from: number | null, to: number | null) => from !== null && (to === null || to > from);
const differs = (from: number | null, to: number | null) => from !== to;
/** Whether `test` holds for any of the limits. */
const changesAny = (from: SpendLimits, to: SpendLimits, test: typeof loosens) =>
  test(from.perRunMicros, to.perRunMicros) ||
  test(from.perDayMicros, to.perDayMicros) ||
  test(from.perMonthMicros, to.perMonthMicros);
const limitsChanged = () =>
  fail('approval_expired', 'The spending limits were changed since this was asked for. Nothing was started or spent');
/** Longest part of a goal a message repeats. */
const MESSAGE_GOAL_CHARS = 120;
const isOwn = (run: StoredRun, { filter: { client } }: Viewer) =>
  run.clientId === client?.clientId && run.grantId === client.grantId;
const bareUuid = () => crypto.randomUUID().replaceAll('-', '');

const isFinished = (run: StoredRun) => run.phase === 'reconciling' || run.phase === 'ended';
/** Whether a run holds several pieces of work whose content its viewer may still see. */
const isTeam = (run: StoredRun) =>
  run.request.closing !== undefined && run.contentState !== 'purging' && run.contentState !== 'purged';

/** The piece of work a caller named by its issue, or by its position in a list of tasks. */
function pieceOf(run: StoredRun, number: number | undefined): SwarmResult<ReturnType<typeof piecesOfRun>[number]> {
  const pieces = piecesOfRun(run.request);
  const [only, ...more] = pieces;
  const numbers = pieces.map((piece) => piece.number).join(', ');
  if (number === undefined) {
    return only && more.length === 0
      ? ok(only)
      : fail('invalid_request', `Say which one with \`issue\`: ${numbers}`, 'Repeat the call with one of them.');
  }
  const found = pieces.find((piece) => piece.number === number);
  return found
    ? ok(found)
    : fail('not_found', `This run has no ${number}. It works on: ${numbers}`, 'Repeat the call with one of them.');
}

function stoppedMessage(run: StoredRun, view: RunView, number: number): string {
  const stopped = pieceOf(run, number);
  if (!stopped.ok) return stopped.error.message;
  const { id, issue } = stopped.value;
  const [draft] = draftsOf(view.assignments.find((assignment) => assignment.id === id)?.effects ?? []);
  const left = draft
    ? ` ${draft.certain ? 'Its draft pull request stays open' : 'Its draft pull request may exist'}: ${draft.url}`
    : '';
  const waits = piecesOfRun(run.request).filter(({ after }) => after.includes(id));
  const blocked =
    waits.length > 0
      ? ` What was to start after it does not start: ${waits.map((piece) => piece.number).join(', ')}.`
      : '';
  return `${issue === null ? `Task ${number}` : `Issue #${number}`} is stopped for good, and what it saved is kept.${blocked}${left}`;
}

/** The order as it is now, which also holds for a repeated call and next to another move. */
function orderMessage({ assignments, repository }: RunView): string {
  const waiting = assignments.flatMap(({ state, attempts, number }) =>
    state === 'pending' && attempts === 0 && number !== undefined ? [`${repository ? '#' : 'task '}${number}`] : [],
  );
  return waiting.length > 0
    ? `What has not started is now in this order: ${waiting.join(', ')}. Moving started nothing and changed no limit.`
    : 'Nothing is left that has not started.';
}

function moveRefused(error: SwarmError): SwarmResult<never> {
  // The gateway sent a valid command, so a runtime that calls it invalid is from before there were moves.
  if (error.code === 'invalid_request') {
    return fail(
      'state_conflict',
      'The service that runs the agents cannot change the order yet. Nothing changed',
      'Do not repeat it: the work goes on in its order. The operator of this gateway has to update that service first.',
    );
  }
  if (error.code !== 'state_conflict') return failWith(error);
  return fail(
    error.code,
    error.message,
    'Nothing moved. Read the status: only `pending` work with 0 `attempts` can move, and it stays after what it needs.',
  );
}

/** Terms and plan of a request. Titles and quoted issues are text of other people. */
function termsView(terms: SwarmTerms, forDecider: boolean): Pick<QuoteView, 'terms' | 'plan'> {
  const { tasks, drafts, tools, model, cloudId, agentkitMcp, ...plain } = terms;
  const runtime = cloudId
    ? ['This session uses your Cloudflare deployment and its own model credentials.']
    : agentkitMcp
      ? [
          'Pi can use AgentKit MCP to read built-in, installed and verified public Store skills. Search keywords go to SkillX. Guidance goes to the model.',
        ]
      : [];
  const allocation = workspaceProfile(terms.priceVersion);
  if (allocation)
    runtime.push(
      `${allocation.instance} for ${allocation.purpose} with ${allocation.cpu} vCPU, ${allocation.memoryGiB} GiB RAM and ${allocation.diskGB} GB disk per agent. Maximum ${allocation.sliceMicros / 1e6} USD per 5 minutes. Verification up to 15 minutes per phase, 5 per install and 10 per check, within time and budget. Package downloads are limited to approved npm verification installs when enabled. Image ${allocation.image}.`,
    );
  const rest = {
    ...plain,
    model: { provider: model.provider, model: model.model },
    ...(tools
      ? {
          tools: tools.map(({ alias, connection, tool, grantRef, grantExpiresAt }) => ({
            alias,
            connection,
            tool,
            ...(grantRef && { grantRef }),
            ...(grantExpiresAt && { grantExpiresAt }),
          })),
        }
      : {}),
  };
  if (!tasks) {
    const lines = [
      ...runtime,
      ...laterLines(terms.later, terms.repository !== null),
      ...draftLines(drafts ?? []),
      ...skillLines(terms),
      ...toolLines(terms),
    ];
    return { terms: rest, ...(lines.length > 0 ? { plan: lines } : {}) };
  }
  return {
    terms: { ...rest, tasks: forDecider ? tasks : tasks.map(({ instructions: _, ...task }) => task) },
    plan: [
      ...runtime,
      ...planLines({ ...plain, tasks, ...(drafts ? { drafts } : {}) }),
      ...skillLines(terms),
      ...toolLines(terms),
    ],
  };
}

const countsWorkspace = (run: StoredRun) =>
  run.request.profile === 'coding' && workspaceSliceMicros(run.priceVersion) !== null;

/** Whether the runtime reported how the run ended. What it says about money then is all there is to know. */
const isReported = ({ snapshot }: StoredRun) => snapshot !== null && isTerminalRunState(snapshot.state);

/** The runtime refused the run and never had it, so it cost nothing. The sums of a day in spend-limits.ts agree. */
const wasRefused = ({ snapshot, reason }: StoredRun) =>
  snapshot === null && reason !== null && !reason.retryable && reason.code !== 'expired';

function spendOf(run: StoredRun): RunView['spend'] {
  const cap = capOf(run);
  let spend = run.snapshot?.spend ?? {
    capMicros: cap,
    actualMicros: 0,
    heldMicros: 0,
    unknownMicros: 0,
    remainingMicros: cap,
  };
  if (isFinished(run) && run.submittedAt !== null && !isReported(run) && !wasRefused(run)) {
    // Lost: it may have spent everything it was allowed to since its last report.
    const { actualMicros, heldMicros, unknownMicros } = spend;
    spend = {
      ...spend,
      heldMicros: 0,
      unknownMicros: cap === null ? heldMicros + unknownMicros : Math.max(0, cap - actualMicros),
      remainingMicros: cap === null ? null : 0,
    };
  }
  const usage = run.snapshot?.usage;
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
    ...(usage && {
      modelMicros: usage.reduce((sum, { model }) => sum + model.actualMicros, 0),
      workspaceMicros: usage.reduce((sum, { workspace }) => sum + workspace.actualMicros, 0),
    }),
  };
}

/** As the runtime last reported them; before its first report nothing is used. */
function countsOf({ snapshot, request }: StoredRun): Pick<RunView, 'counts'> {
  const { maxTokens, maxToolCalls } = request.limits ?? {};
  const counts = snapshot?.counts ?? {
    ...(maxTokens !== undefined && { tokens: { max: maxTokens, used: 0 } }),
    ...(maxToolCalls !== undefined && { toolCalls: { max: maxToolCalls, used: 0 } }),
  };
  return counts.tokens || counts.toolCalls ? { counts } : {};
}

/** Whether the charge is final. */
function isSpendSettled(run: StoredRun): boolean {
  if (run.phase !== 'ended') return false;
  const { capMicros, heldMicros, unknownMicros } = spendOf(run);
  // Without a cap nothing bounds what a run spent after its last report, so only a final report or a refusal settles it.
  if (capMicros === null && run.submittedAt !== null && !isReported(run) && !wasRefused(run)) return false;
  return heldMicros === 0 && unknownMicros === 0;
}

function viewOf(run: StoredRun): RunView {
  const { request, snapshot } = run;
  const team = isTeam(run);
  const pieces = new Map(team ? piecesOfRun(request).map((piece) => [piece.id, piece]) : []);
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
    ...countsOf(run),
    assignments: (snapshot?.assignments ?? []).map(
      ({
        id,
        title,
        state,
        attempts,
        dependsOn,
        reason,
        effects,
        actualMicros,
        unknownMicros,
        delivering,
        checks,
        retryAt,
        preview,
      }) => ({
        id,
        title: pieces.get(id)?.title ?? title,
        state,
        attempts,
        dependsOn,
        reason,
        effects,
        actualMicros,
        ...(unknownMicros === undefined ? {} : { unknownMicros }),
        ...(delivering ? { delivering } : {}),
        ...(checks ? { checks } : {}),
        ...(retryAt === undefined ? {} : { retryAt }),
        ...(preview ? { preview } : {}),
        ...(pieces.has(id) ? { number: pieces.get(id)?.number } : {}),
      }),
    ),
    ...(team ? { plan: planOfRun(request, snapshot?.assignments) } : {}),
    ...(snapshot?.reviewStartsAt === undefined ? {} : { reviewStartsAt: snapshot.reviewStartsAt }),
    ...(snapshot?.reviewReserveMicros === undefined ? {} : { reviewReserveMicros: snapshot.reviewReserveMicros }),
    ...(team && snapshot?.overlaps?.length ? { overlaps: snapshot.overlaps } : {}),
    lastSeq: run.lastSeq,
    jobId: run.jobId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    deadlineAt: run.deadlineAt,
    expiresAt: run.expiresAt,
    content: contentView(run),
  };
}

function approvalView(approval: SpendApproval, now: number, forDecider = false): ApprovalView {
  const open = approval.state === 'pending' || approval.state === 'approved';
  return {
    approvalId: approval.id,
    state: open && now >= approval.expiresAt ? 'expired' : approval.state,
    clientId: approval.clientId,
    ...termsView(approval.terms, forDecider),
    dataHandling: dataHandling(approval.terms),
    simulated: true,
    runId: approval.runId,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
  };
}

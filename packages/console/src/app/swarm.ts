import type {
  SwarmApprovalView,
  SwarmEventsView,
  SwarmLimitsView,
  SwarmResultView,
  SwarmRunView,
} from '@agentkit-mcp/core/console-api';
import { formatDuration, formatTime, type Tone } from './format.js';
import { safeExternalUrl } from './links.js';

/** How the console words a Swarm run: pure display logic, no DOM access. */

export type SwarmEvent = SwarmEventsView['events'][number];
export type RunState = SwarmRunView['state'];
export type AgentState = SwarmRunView['assignments'][number]['state'];
export type SwarmOutput = SwarmResultView['assignments'][number]['artifacts'][number];

/** `$1.25`; an amount below a cent is never shown as zero. */
export function formatMoney(micros: number): string {
  if (micros > 0 && micros < 10_000) return 'less than $0.01';
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

/** A limit in whole cents, rounded up: a limit is never shown smaller than what it allows. */
export const formatCap = (micros: number): string => formatMoney(Math.ceil(micros / 10_000) * 10_000);

type Spend = SwarmRunView['spend'];

/** The budget compares amounts down to a micro-dollar, including limits smaller than a cent. */
export function budgetMoney(micros: number): string {
  const fraction = String(micros % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '')
    .padEnd(2, '0');
  return `$${Math.floor(micros / 1_000_000)}.${fraction}`;
}

/** Only older responses lack a simulated charge. Holds and uncertain usage never enter the estimate. */
export function simulatedCharge({ actualMicros, chargedMicros, capMicros }: Spend): number {
  const amount = chargedMicros ?? actualMicros;
  return capMicros === null ? amount : Math.min(amount, capMicros);
}

/** The inbox adds the simulation notice, remaining amount and any uncertainty. */
export function spendLabel(spend: Spend): string {
  const { actualMicros, chargedMicros, heldMicros, capMicros } = spend;
  const charge = chargedMicros == null ? 'estimated charge' : 'charge';
  const limit = capMicros === null ? ', no limit' : ` of ${budgetMoney(capMicros)}`;
  return `${budgetMoney(actualMicros)} metered · ${budgetMoney(simulatedCharge(spend))} ${charge}${limit} · ${budgetMoney(heldMicros)} reserved`;
}

/** Keep the measured cost separate from the amount counted against the person's limit. */
export function spendAmounts(spend: Spend): [string, string][] {
  const { capMicros, actualMicros, chargedMicros, heldMicros, unknownMicros, remainingMicros } = spend;
  const rows: [string, string][] = [
    ['Metered', budgetMoney(actualMicros)],
    [chargedMicros == null ? 'Estimated charge' : 'Simulated charge', budgetMoney(simulatedCharge(spend))],
    ['Reserved', budgetMoney(heldMicros)],
  ];
  if (unknownMicros > 0) rows.push(['Unconfirmed', budgetMoney(unknownMicros)]);
  if (remainingMicros !== null) rows.push(['Left', budgetMoney(remainingMicros)]);
  rows.push(['Limit', capMicros === null ? 'No limit' : budgetMoney(capMicros)]);
  return rows;
}

/** The token and tool call limits a person approves, by name. Only those that were set. */
export const countLimits = ({ maxTokens, maxToolCalls }: { maxTokens?: number; maxToolCalls?: number }) => [
  ...(maxTokens === undefined
    ? []
    : [['Token limit', `${maxTokens.toLocaleString('en-US')} tokens`] as [string, string]]),
  ...(maxToolCalls === undefined
    ? []
    : [['Tool call limit', `${maxToolCalls.toLocaleString('en-US')} tool calls`] as [string, string]]),
];

/** How much of each of those limits a run has used. Calls in flight count what they may use. */
export const countAmounts = ({ tokens, toolCalls }: NonNullable<SwarmRunView['counts']>): [string, string][] => {
  const used = (name: string, count: { max: number; used: number } | undefined): [string, string][] =>
    count ? [[name, `${count.used.toLocaleString('en-US')} of ${count.max.toLocaleString('en-US')}`]] : [];
  return [...used('Tokens', tokens), ...used('Tool calls', toolCalls)];
};

/** Why the cost of a finished run is not final. Without a limit nothing bounds what was never reported. */
export function unsettledNote(spend: Spend): string {
  const { capMicros, heldMicros, unknownMicros } = spend;
  if (capMicros === null) return 'The final cost is not known.';
  const open = Math.min(heldMicros + unknownMicros, capMicros - simulatedCharge(spend));
  return open > 0
    ? `Up to ${budgetMoney(open)} more may be counted when pending costs settle.`
    : 'The final cost is still being settled.';
}

/** What a limit pays for. Only an agent that runs commands has a workspace whose time counts. */
export const limitCovers = (hasWorkspace: boolean): string =>
  hasWorkspace
    ? 'The limit covers the AI model and the time its workspace runs. We pay for workspace time lost through a failure on our side, but it still counts toward the limit.'
    : 'The limit covers what the AI model costs.';

/** What was spent on what, or null while no workspace time was counted. */
export const spendSplit = ({ modelMicros, workspaceMicros }: Spend): string | null =>
  modelMicros === undefined || !workspaceMicros
    ? null
    : `AI model ${budgetMoney(modelMicros)}, workspace ${budgetMoney(workspaceMicros)}.`;

/** `1 hour 30 minutes`, the way a limit is said. */
export function limitLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return formatDuration(ms);
  const part = (count: number, unit: string) => (count > 0 ? [`${count} ${unit}${count === 1 ? '' : 's'}`] : []);
  return [...part(Math.floor(minutes / 60), 'hour'), ...part(minutes % 60, 'minute')].join(' ');
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1_048_576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

const RUN_STATES: Record<RunState, { label: string; tone: Tone }> = {
  starting: { label: 'Starting', tone: 'unknown' },
  planning: { label: 'Planning', tone: 'ok' },
  active: { label: 'Working', tone: 'ok' },
  paused: { label: 'Paused', tone: 'warn' },
  waiting_approval: { label: 'Needs your answer', tone: 'warn' },
  waiting_budget: { label: 'Needs more budget', tone: 'warn' },
  sleeping: { label: 'Waiting', tone: 'unknown' },
  recovering: { label: 'Recovering', tone: 'warn' },
  completed: { label: 'Finished', tone: 'ok' },
  partial: { label: 'Partly finished', tone: 'warn' },
  failed: { label: 'Failed', tone: 'error' },
  cancelled: { label: 'Stopped', tone: 'unknown' },
  expired: { label: 'Out of time', tone: 'warn' },
};

type RunFacts = Pick<SwarmRunView, 'state' | 'finished' | 'cancelRequested'> & {
  assignments?: readonly { state: AgentState }[];
};

export function runStatus(run: RunFacts): { label: string; tone: Tone } {
  if (run.cancelRequested && !run.finished) return { label: 'Stopping', tone: 'warn' };
  const need = neededFrom(run);
  if (need) return RUN_STATES[need === 'answer' ? 'waiting_approval' : 'waiting_budget'];
  // The run is named after its work without enough money, also while other work only sleeps.
  if (run.state === 'waiting_budget' && !isHeld(run)) return RUN_STATES.sleeping;
  return RUN_STATES[run.state] ?? { label: 'Unknown', tone: 'unknown' };
}

const AGENT_STATES: Record<AgentState, { label: string; tone: Tone }> = {
  pending: { label: 'Not started', tone: 'unknown' },
  running: { label: 'Working', tone: 'ok' },
  waiting_approval: { label: 'Needs your answer', tone: 'warn' },
  waiting_budget: { label: 'Needs more budget', tone: 'warn' },
  paused: { label: 'Paused', tone: 'warn' },
  sleeping: { label: 'Waiting', tone: 'unknown' },
  recovering: { label: 'Recovering', tone: 'warn' },
  succeeded: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'error' },
  blocked: { label: 'Blocked', tone: 'error' },
  cancelled: { label: 'Stopped', tone: 'unknown' },
};

const ENDED: readonly AgentState[] = ['succeeded', 'failed', 'blocked', 'cancelled'];
export const hasEnded = (state: AgentState): boolean => ENDED.includes(state);

/**
 * The state of an agent in words. While its run is being stopped, and after it ended with work left
 * open, the last state known of that work says nothing about what it does or needs any more.
 */
export function agentStatus(
  state: AgentState,
  run?: Pick<RunFacts, 'finished' | 'cancelRequested'>,
): { label: string; tone: Tone } {
  const status = AGENT_STATES[state];
  if (!status) return { label: 'Unknown', tone: 'unknown' };
  if (run?.finished && !hasEnded(state)) return { label: 'Not finished', tone: 'unknown' };
  if (run?.cancelRequested && !hasEnded(state)) return { label: 'Stopping', tone: 'warn' };
  return status;
}

const isHeld = (run: RunFacts): boolean => run.finished || run.cancelRequested || run.state === 'paused';

/** Work that goes on without the person, also when it only sleeps for a while, may still leave enough money. */
const GOES_ON: readonly AgentState[] = ['running', 'recovering', 'paused', 'sleeping'];

/** Whether only a higher limit lets some work go on, by the same rule as the gateway's notices. */
export function needsBudget(run: RunFacts): boolean {
  if (isHeld(run)) return false;
  if (run.assignments?.some(({ state }) => GOES_ON.includes(state))) return false;
  return run.state === 'waiting_budget' || run.assignments?.some(({ state }) => state === 'waiting_budget') === true;
}

/**
 * What only the person can unblock, or null while the run can go on by itself. The run counts as
 * working while any of its tasks works, so a question of another one is looked for in the tasks.
 */
export function neededFrom(run: RunFacts): 'answer' | 'budget' | null {
  if (isHeld(run)) return null;
  if (run.state === 'waiting_approval' || run.assignments?.some(({ state }) => state === 'waiting_approval')) {
    return 'answer';
  }
  return needsBudget(run) ? 'budget' : null;
}

/** Whether the person can let the run go on: a pause is theirs to lift, whoever made it. */
export const canResume = (run: Pick<SwarmRunView, 'state' | 'pausedByOwner'>): boolean =>
  run.pausedByOwner || run.state === 'paused';

/** Costs settle after a run ended and its own page stopped changing; the result is read until then. */
export const spendNow = (
  run: Pick<SwarmRunView, 'runId' | 'spend'>,
  result: Pick<SwarmResultView, 'runId' | 'spend'> | undefined,
): SwarmRunView['spend'] => (result?.runId === run.runId ? result.spend : run.spend);

/** Requests to start: the ones to decide, and the ones already allowed that no agent started yet. */
export const splitRequests = (requests: readonly SwarmApprovalView[]) => ({
  waiting: requests.filter(({ state }) => state === 'pending'),
  approved: requests.filter(({ state }) => state === 'approved'),
});

/** Stopping is on offer unless the gateway said that Swarm is stopped; not knowing never hides it. */
export const canStopAll = (controls: { stoppedAt: number | null } | undefined): boolean =>
  (controls?.stoppedAt ?? null) === null;

export const stoppingLabel = (runs: number): string =>
  runs === 0 ? 'Swarm is stopped. No run was going.' : `Stopping ${runs} ${runs === 1 ? 'run' : 'runs'}.`;

/** Where a finished action can be seen. Only a pull request of the run's own repository is called one. */
export function effectLink(
  effect: SwarmResultView['assignments'][number]['effects'][number],
  repository: string | null,
): { href: string; label: string } | null {
  const href = safeExternalUrl(effect.receipt) ?? safeExternalUrl(effect.target);
  if (!href) return null;
  const { origin, pathname, host } = new URL(href);
  const [, name, rest] = /^\/([^/]+\/[^/]+)\/(.*)$/.exec(pathname) ?? [];
  const own = origin === 'https://github.com' && name?.toLowerCase() === repository?.toLowerCase();
  if (own && /^pull\/\d+$/.test(rest ?? '')) return { href, label: 'Open the draft pull request' };
  // The page an effect points to while nobody knows whether it happened.
  if (own && rest === 'pulls') return { href, label: 'Look for the pull request on GitHub' };
  return { href, label: `Open what it made on ${host}` };
}

/** Runs in the order a person cares about, each group keeping the newest-first order it came in. */
export function groupRuns<R extends RunFacts>(runs: readonly R[]): { needsYou: R[]; active: R[]; finished: R[] } {
  return {
    needsYou: runs.filter((run) => neededFrom(run) !== null),
    active: runs.filter((run) => !run.finished && neededFrom(run) === null),
    finished: runs.filter((run) => run.finished),
  };
}

export function progressLabel(agents: readonly { state: AgentState }[]): string {
  if (agents.length === 0) return 'No agent has started yet';
  const done = agents.filter(({ state }) => state === 'succeeded').length;
  return agents.length === 1 ? `${done} of 1 agent done` : `${done} of ${agents.length} tasks finished`;
}

const REASONS: Record<string, string> = {
  access_revoked: 'You stopped it, disconnected GitHub, or stopped the app that asked for it.',
  authority_lapsed: 'The permission it ran with lapsed before it was renewed.',
  budget_exhausted: 'It reached its spending limit.',
  limit_reached: 'It reached one of its limits.',
  token_limit_reached:
    'It used up its token limit. What was saved is kept. To go on, ask for a new run with a higher limit.',
  tool_call_limit_reached:
    'It used up its tool call limit. What was saved is kept. To go on, ask for a new run with a higher limit.',
  deadline_exceeded: 'It ran out of time.',
  dependency_failed: 'Work it depended on did not finish.',
  approval_denied: 'You declined something it asked for.',
  capability_denied: 'It tried something this run is not allowed to do.',
  cancelled: 'It was stopped.',
  provider_unavailable: 'The model service did not answer.',
  provider_timeout: 'The model service took too long to answer.',
  provider_rate_limited: 'The model service was busy.',
  provider_quota: 'The model service has no quota left.',
  sandbox_unavailable: 'No workspace was available to run the work in.',
  attempt_lost: 'The agent was lost and could not be replaced.',
  no_progress: 'The agent stopped making progress.',
  outcome_unknown: 'Restarts cut off its requests to the model too often. What was saved is kept.',
  runtime_unavailable: 'The service that runs your agents did not answer.',
};

/** Why something ended or waits, in plain words; the service's own message where it has no wording. */
export const reasonLabel = (reason: { code: string; message: string } | null): string | null =>
  reason ? (REASONS[reason.code] ?? reason.message) : null;

const PRIVACY = {
  standard: 'Standard: the goal and the files it reads are sent to the model provider.',
  private: 'Private: its content is deleted soon after the run, and only a model approved for private work may run it.',
} as const;
export const privacyLabel = (privacy: SwarmApprovalView['terms']['privacy']): string => PRIVACY[privacy];

const PROVIDER_NAMES: Record<string, string> = {
  'openai-codex': 'Your ChatGPT account',
  'opencode-go': 'Your OpenCode Go subscription',
  deepseek: 'DeepSeek',
};
export const providerName = (provider: string): string => PROVIDER_NAMES[provider] ?? provider;

/** Which model does the work and who runs it, in the words the gateway uses in chat. */
export const modelLabel = ({ provider, model }: SwarmApprovalView['terms']['model']): string =>
  provider === 'openai-codex'
    ? `${model === 'gpt-6-luna' ? 'GPT-6 Luna' : model} through your ChatGPT account`
    : provider === 'opencode-go'
      ? `${model === 'deepseek-v4.1-flash' ? 'DeepSeek V4.1 Flash' : model} through your own OpenCode Go subscription`
      : `${model === 'deepseek-flash' ? 'DeepSeek Flash' : model} from DeepSeek`;

const CAPABILITIES: Record<SwarmApprovalView['terms']['capabilities'][number], string> = {
  'web.search': 'search the web',
  'web.fetch': 'read web pages',
  'repo.read': 'read the repository',
  'sandbox.exec': 'run commands in its own workspace',
  'sandbox.packages': 'install packages in its own workspace',
  'repo.publish_draft': 'open a draft pull request',
  'repo.update_draft': 'push fixes for failing checks to that draft',
  'sandbox.preview': 'open a private preview for you',
  'tools.read': 'read from your connected tools',
};
export const abilitiesLabel = (capabilities: SwarmApprovalView['terms']['capabilities']): string =>
  capabilities.map((capability) => CAPABILITIES[capability] ?? capability).join(', ');

const OUTPUT_KINDS: Record<SwarmOutput['kind'], string> = {
  patch: 'Code changes',
  test_report: 'Test report',
  log: 'Log',
  report: 'Report',
  summary: 'Summary',
  file: 'File',
};
export const outputLabel = (kind: string): string =>
  (OUTPUT_KINDS as Record<string, string | undefined>)[kind] ?? 'File';

export type SwarmFile = SwarmResultView['files'][number];

const FILE_STATES: Record<SwarmFile['state'], { label: string; tone: Tone; why: string | null }> = {
  pending: { label: 'Being saved', tone: 'unknown', why: null },
  ready: { label: 'Ready', tone: 'ok', why: null },
  quarantined: { label: 'Held back', tone: 'warn', why: 'It did not pass the safety check.' },
  refused: { label: 'Not saved', tone: 'warn', why: 'It could not be accepted.' },
  lost: { label: 'Not saved', tone: 'error', why: 'It could no longer be fetched from the run.' },
  deleted: { label: 'Deleted', tone: 'unknown', why: null },
};
const FILE_REASONS: Record<string, string> = {
  files_unavailable: 'This gateway has no file storage set up.',
  too_large: 'It is too large, alone or together with the other files of the run.',
  too_many: 'The run handed over more files than can be saved.',
  over_quota: 'Your storage for run files is full.',
  holds_secret: 'It seems to contain a password or key.',
  scan_failed: 'It could not be checked for passwords and keys.',
  executable: 'It is a program, and programs are not saved.',
  archive: 'It is an archive, such as a ZIP file, whose contents cannot be checked.',
  active_content: 'It is a web page or another file that can run code.',
  mime_mismatch: 'Its content does not match its file type.',
  expired: 'The run’s own copy expired before it could be saved.',
};

/** What became of a file of a run, and why it cannot be opened where it cannot. */
export function fileStatus({ state, reason }: Pick<SwarmFile, 'state' | 'reason'>): {
  label: string;
  tone: Tone;
  why: string | null;
} {
  const known = FILE_STATES[state] ?? { label: 'Unknown', tone: 'unknown', why: null };
  return { ...known, why: (reason && FILE_REASONS[reason]) || known.why };
}

/** A name without hidden characters that reorder it, or ones a file system could read as more than a name. */
const plainName = (name: string): string => name.replace(/[\p{Cc}\p{Cf}/\\:*?"<>|]/gu, '_').replace(/^\.+/, '_');

export const fileName = ({ name, kind }: Pick<SwarmFile, 'name' | 'kind'>): string =>
  plainName(name) || outputLabel(kind);

/**
 * The time to show at a file, or null when the time given for the whole run holds for it. Files attached
 * to a standard run always show theirs, because it comes from the upload and not from the run.
 */
export function fileUntil(
  { state, direction, expiresAt }: Pick<SwarmFile, 'state' | 'direction' | 'expiresAt'>,
  { privacy, availableUntil }: { privacy: SwarmRunView['privacy']; availableUntil: number | null },
): number | null {
  if (state !== 'ready' || expiresAt === null) return null;
  const until = Math.min(expiresAt, availableUntil ?? expiresAt);
  const ownTime = direction === 'input' && privacy !== 'private';
  return ownTime || until !== availableUntil ? until : null;
}

/** Larger files are only downloaded, so opening one never freezes a phone. */
export const OPEN_LIMIT_BYTES = 1_048_576;
const TEXT_TYPE = /^(?:text\/|application\/(?:.+\+)?(?:json|xml|yaml|x-yaml|javascript|toml|sql)\b)/i;

/** Why the page offers only the download of a file, or null when it can be opened here. */
export function whyNotOpen({ kind, mediaType, bytes }: Pick<SwarmFile, 'kind' | 'mediaType' | 'bytes'>): string | null {
  if (kind === 'file' && !TEXT_TYPE.test(mediaType)) return CANNOT_SHOW;
  return bytes > OPEN_LIMIT_BYTES ? 'It is too large to show here. Download it to open it.' : null;
}
export const CANNOT_SHOW = 'It is not text, so it cannot be shown here. Download it to open it.';

/** The text in the bytes of a file, or null when they are not text. */
export function textOf(bytes: ArrayBuffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

export const isPatch = ({ kind, name }: Pick<SwarmFile, 'kind' | 'name'>): boolean =>
  kind === 'patch' || /\.(?:patch|diff)$/i.test(name);

/** Where the content of a run is. Once its time is over none of it is served, cleaned up yet or not. */
export function contentStateOf({ content }: Pick<SwarmRunView, 'content'>, now: number): ContentState {
  const { state, availableUntil } = content;
  const over = (state === 'available' || state === 'collecting') && availableUntil !== null && availableUntil <= now;
  return over ? 'deleting' : state;
}
type ContentState = SwarmRunView['content']['state'];

export const isContentGone = (run: Pick<SwarmRunView, 'content'>, now: number): boolean =>
  ['deleting', 'deleted'].includes(contentStateOf(run, now));

/** Why the content of a run goes away, true whether its time was over or somebody asked for it earlier. */
export function whyDeleted({ privacy, state }: Pick<SwarmRunView, 'privacy' | 'state'>): string {
  if (privacy !== 'private')
    return 'Content is deleted when its time is over, or earlier when you or your agent ask for it.';
  return state === 'cancelled'
    ? 'This run was private and was stopped, so its content is deleted at once.'
    : 'This run was private: its content is deleted soon after it ends, or earlier when you or your agent ask for it.';
}

/**
 * What the page says about attached files once the content of a run is gone, or null when there is
 * nothing to say. `attached` is null when the list of files was not seen before it was deleted.
 */
export function attachedFilesLeft(
  { privacy }: Pick<SwarmRunView, 'privacy'>,
  attached: boolean | null,
): [label: string, value: string] | null {
  if (privacy === 'private' || attached === false) return null;
  return [attached ? 'Files you attached' : 'Files you attached, if any', 'Kept until their own time is over'];
}

export const runTitle = (run: Pick<SwarmRunView, 'goal' | 'content'>, now: number): string =>
  isContentGone(run, now) ? 'Run with deleted content' : titleOf(run.goal);

const AREAS: Record<string, string> = {
  workspace: 'the workspace',
  snapshots: 'saved copies of the workspace',
  files: 'the files',
  history: 'the activity log',
};

/** What the service that ran the agents reports about its own copies. The gateway cannot look for itself. */
export function runtimeCopies(
  { content, expiresAt }: Pick<SwarmRunView, 'content' | 'expiresAt'>,
  now: number,
): { label: string; tone: Tone; detail: string } {
  const evidence = content.runtimeDeletion;
  if (evidence?.confirmed)
    return { label: 'Deleted', tone: 'ok', detail: 'That service reports that nothing is left.' };
  const left = Object.entries(evidence?.areas ?? {}).flatMap(([area, { state, until }]) => {
    if (state !== 'failed' && state !== 'retained') return [];
    return [`${AREAS[area] ?? 'other content'}${until === null ? '' : ` (until ${formatTime(until)})`}`];
  });
  const expiry =
    now < expiresAt
      ? `Whatever is left there expires by itself on ${formatTime(expiresAt)}.`
      : `Whatever was left there expired by itself on ${formatTime(expiresAt)}.`;
  return left.length > 0
    ? { label: 'Not all deleted yet', tone: 'warn', detail: `Still there: ${left.join(', ')}. ${expiry}` }
    : { label: 'Not confirmed yet', tone: 'warn', detail: `That service has not confirmed it. ${expiry}` };
}

export interface TimelineRow {
  title: string;
  detail: string | null;
  tone: Tone;
}

/** One step of the run in words. An event this console does not know still shows its text. */
export function describeEvent(event: SwarmEvent): TimelineRow {
  const { data, text } = event;
  const row = (title: string, detail: string | null = null, tone: Tone = 'unknown'): TimelineRow => ({
    title,
    detail,
    tone,
  });
  const reason = typeof data.reason === 'string' ? (REASONS[data.reason] ?? null) : null;
  const target = typeof data.target === 'string' ? data.target : null;
  switch (event.type) {
    case 'run.state': {
      const { label, tone } = RUN_STATES[data.state as RunState] ?? { label: 'Updated', tone: 'unknown' };
      return row(`Run: ${label.toLowerCase()}`, reason, tone);
    }
    case 'assignment.state': {
      const { label, tone } = agentStatus(data.state as AgentState);
      return row(`Agent: ${label.toLowerCase()}`, reason, tone);
    }
    case 'attempt.started':
      return row('The agent started');
    case 'attempt.lost':
      return row('The agent was lost; another one takes over', null, 'warn');
    case 'activity':
      return row(proseOf(text ?? 'The agent is working'));
    case 'checkpoint.saved':
      return row('Progress saved', 'If an agent is lost, the next one continues from here.', 'ok');
    case 'artifact.saved':
      return row(
        `Saved: ${outputLabel(String(data.kind)).toLowerCase()}`,
        typeof data.bytes === 'number' ? sizeLabel(data.bytes) : null,
        'ok',
      );
    case 'effect.applied':
      return row('Done outside the run', target, 'ok');
    case 'effect.unknown':
      return row('An action outside the run may not have gone through', target, 'warn');
    case 'approval.requested':
      return row('Asked for your answer', text, 'warn');
    case 'approval.resolved':
      return data.decision === 'approved'
        ? row('You approved the request', null, 'ok')
        : row('You declined the request');
    case 'budget.threshold':
      return row(`Spent ${Number(data.percent)}% of the limit`, null, 'warn');
    case 'budget.cap_raised':
      return row(`You raised the limit to ${formatCap(Number(data.capMicros))}`);
    case 'steer.accepted':
      return row('The agent received new directions');
    case 'steer.undelivered':
      return row('New directions did not reach the agent', text, 'warn');
    default:
      return row(text ?? 'Update');
  }
}

export interface OpenRequest {
  requestId: string;
  /** The task that asks. */
  assignmentId: string | null;
  action: string;
  at: number;
}

/** What agents of the run asked and nobody answered, oldest first. */
export function openRequests(events: readonly SwarmEvent[]): OpenRequest[] {
  const open = new Map<string, OpenRequest>();
  for (const event of events) {
    const { requestId } = event.data;
    if (typeof requestId !== 'string') continue;
    if (event.type === 'approval.requested') {
      const { assignmentId, at, text } = event;
      open.set(requestId, { requestId, assignmentId, action: text ?? 'Continue with the next step', at });
    } else if (event.type === 'approval.resolved') open.delete(requestId);
  }
  return [...open.values()];
}

/** The last thing an agent reported by itself, or null before it said anything. */
export const lastActivity = (events: readonly SwarmEvent[], assignmentId: string): SwarmEvent | null =>
  events.findLast((event) => event.type === 'activity' && event.assignmentId === assignmentId) ?? null;

/** What the agents on an assignment wrote. A move is told without an attempt: no agent wrote it. */
export const outputOf = (events: readonly SwarmEvent[], id: string): string =>
  events
    .flatMap(({ assignmentId, attemptId, text }) =>
      assignmentId === id && attemptId !== null && text !== null ? [text] : [],
    )
    .join('\n');

export const lastCheckpointAt = (events: readonly SwarmEvent[]): number | null =>
  events.findLast((event) => event.type === 'checkpoint.saved')?.at ?? null;

/** The most this run can be raised to, in whole cents. The gateway decides; this only guides the form. */
export const raiseBound = ({ raisableToMicros }: Pick<SwarmRunView, 'raisableToMicros'>): number =>
  Math.floor((raisableToMicros ?? LIMIT_RANGE.largest) / 10_000) * 10_000;

/** A limit worth offering: twice the current one, up to the most the gateway takes for this run. */
export const suggestedCap = (capMicros: number, maxMicros: number): number => Math.min(capMicros * 2, maxMicros);

/** Micro-dollars from what a person typed, or null when it is no amount above the current limit. */
export function parseCap(text: string, currentMicros: number, maxMicros: number): number | null {
  if (!/^\s*\$?\d{1,7}(?:\.\d{1,2})?\s*$/.test(text)) return null;
  const micros = Math.round(Number(text.replace('$', '')) * 1_000_000);
  return micros > currentMicros && micros <= maxMicros ? micros : null;
}

type LimitKind = 'perRun' | 'perDay' | 'perMonth';
/** What the form offers first where there is no limit yet. */
const PRESET_LIMITS: Record<LimitKind, number> = {
  perRun: 5_000_000,
  perDay: 20_000_000,
  perMonth: 100_000_000,
};
/** The smallest and largest limit the gateway takes; it refuses others, so this only guides the form. */
export const LIMIT_RANGE = { smallest: 100_000, largest: 1_000_000_000_000 } as const;

export const limitAmount = (micros: number | null): string => (micros === null ? 'No limit' : formatCap(micros));

/** A lower limit worth offering: the preset where it is one, else half of what applies now. */
export function suggestedLimit(kind: LimitKind, currentMicros: number | null): number {
  const preset = PRESET_LIMITS[kind];
  if (currentMicros === null || preset < currentMicros) return preset;
  return Math.max(LIMIT_RANGE.smallest, Math.floor(currentMicros / 20_000) * 10_000);
}

/** Micro-dollars from what a person typed, or null when it is no limit below the current one. */
export function parseLimit(text: string, currentMicros: number | null): number | null {
  if (!/^\s*\$?\d{1,7}(?:\.\d{1,2})?\s*$/.test(text)) return null;
  const micros = Math.round(Number(text.replace('$', '')) * 1_000_000);
  if (micros < LIMIT_RANGE.smallest || micros > LIMIT_RANGE.largest) return null;
  return currentMicros === null || micros < currentMicros ? micros : null;
}

/** What the runs of the day used, or why nobody can say yet. */
export const usedTodayLabel = ({ usedTodayMicros }: Pick<SwarmLimitsView, 'usedTodayMicros'>): string =>
  usedTodayMicros === null || usedTodayMicros === undefined
    ? 'Not known yet: a run without a limit is still working, or its cost was never reported'
    : formatMoney(usedTodayMicros);

/** When the day of the limits ends, on the clock of the person who reads it. */
export const dayEndLabel = (at: number, locale?: string, timeZone?: string): string =>
  new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  }).format(at);

/** When the month of the limits ends, on the clock of the person who reads it. */
export const monthEndLabel = (at: number, locale?: string, timeZone?: string): string =>
  new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  }).format(at);

/** Most text the console shows at once; a longer one is cut and says so. */
export const TEXT_LIMITS = { lines: 1_000, chars: 100_000 } as const;

export function boundText(text: string): { lines: string[]; cut: boolean } {
  const lines = text.slice(0, TEXT_LIMITS.chars).split('\n');
  return {
    lines: lines.slice(0, TEXT_LIMITS.lines),
    cut: text.length > TEXT_LIMITS.chars || lines.length > TEXT_LIMITS.lines,
  };
}

/** The unified diffs inside a report: fenced `diff` blocks, or a text that is one from its first line. */
export function diffsIn(text: string): string[] {
  const fenced = [...text.matchAll(/^```(?:diff|patch)[^\n]*\n([\s\S]*?)^```/gm)].map((match) => match[1] ?? '');
  if (fenced.length > 0) return fenced.map((diff) => diff.trimEnd());
  return /^(?:diff --git |--- [^\n]+\n\+\+\+ )/.test(text) ? [text.trimEnd()] : [];
}

/** What a report says besides its diffs, which have a view of their own. */
export function proseOf(text: string): string {
  if (diffsIn(text).length === 0) return text;
  return (
    text
      .replace(/^```(?:diff|patch)[^\n]*\n[\s\S]*?^```/gm, '')
      .replace(/^(?:diff --git |--- )[\s\S]*/, '')
      .trim() || 'Shared code changes'
  );
}

/**
 * The steps worth a row. A run that only takes over the state its agent reached in the step before
 * would say the same thing twice.
 */
export const timelineRows = (events: readonly SwarmEvent[]): SwarmEvent[] =>
  events.filter((event, index) => {
    const before = events[index - 1];
    return !(
      event.type === 'run.state' &&
      before?.type === 'assignment.state' &&
      describeEvent(event).title.replace('Run', 'Agent') === describeEvent(before).title
    );
  });

export type DiffLineKind = 'add' | 'remove' | 'hunk' | 'file' | 'same';

/** What a line of a unified diff is. The `+` or `-` stays in the text, so color is never the only sign. */
export function diffLineKind(line: string): DiffLineKind {
  if (/^(?:diff --git |index |--- |\+\+\+ |new file|deleted file|rename |similarity )/.test(line)) return 'file';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  return line.startsWith('-') ? 'remove' : 'same';
}

/** How many messages the run says were sent; when it grows there is something new to read. */
export function messagesSent(events: readonly SwarmEvent[]): number {
  return events.filter((event) => event.type === 'activity' && event.data.phase === 'message').length;
}

/** The first line of a goal, short enough for a heading. */
export function titleOf(goal: string): string {
  const [line = ''] = goal.trim().split('\n');
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
}

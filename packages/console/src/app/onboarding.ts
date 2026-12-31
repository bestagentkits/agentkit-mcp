import type { Capabilities, ConnectionList, RunSummaryView, ToolList } from '@agentkit-mcp/core/console-api';
import type { ApiResult } from './api.js';
import { plainSentence } from './format.js';

/**
 * First-run setup in three steps: connect an AI app, add a source, try it. Each step is derived only
 * from what the gateway answered, so a read that failed never reads as done. Pure, so the rules are
 * tested without a browser.
 */

export type StepState = 'done' | 'todo' | 'waiting' | 'unknown' | 'locked' | 'unavailable';

export interface OnboardingStep {
  id: 'connect' | 'source' | 'try';
  title: string;
  state: StepState;
  /** What the answer shows, and what to do next. */
  detail: string;
  /** A console page that does the next step, when one exists. */
  action?: { label: string; path: string };
}

/**
 * What the gateway shows of the owner's first agent call: it got an answer, it arrived but has not
 * succeeded, none arrived in the window read, or this session cannot see calls.
 */
export type FirstCall = 'succeeded' | 'arrived' | 'none' | 'unknown';

/** How far back the run summary is read: just inside the longest window it serves. */
export const FIRST_CALL_WINDOW_MS = 7 * 24 * 3_600_000 - 60_000;

export function firstCall(runs: ApiResult<RunSummaryView> | undefined, waitingCalls: number): FirstCall {
  if (!runs?.ok) return waitingCalls > 0 ? 'arrived' : 'unknown';
  const succeeded = runs.data.runs.some((run) => run.kind === 'swarm' || run.calls.succeeded > 0);
  if (succeeded) return 'succeeded';
  const arrived = waitingCalls > 0 || runs.data.runs.some((run) => run.kind === 'agent' && run.calls.total > 0);
  return arrived ? 'arrived' : 'none';
}

export interface OnboardingInput {
  scopes: readonly string[];
  capabilities: Capabilities | undefined;
  connections: ApiResult<ConnectionList> | undefined;
  /** The first page of tools of the first connected connection, when there is one. */
  tools: ApiResult<ToolList> | undefined;
  call: FirstCall;
}

const MANAGE = 'mcp:manage';

/** The connection whose catalog the setup probes: the first enabled, connected one. */
export function probeConnection(connections: ConnectionList | undefined) {
  return connections?.items.find((item) => item.enabled && item.status === 'connected');
}

/** What the person can paste into their AI app to see a first result. */
export function tryPrompt(source: string | undefined): string {
  return source
    ? `Use AgentKit to look at "${source}", run one read-only tool there and tell me what you got back.`
    : 'Use AgentKit to tell me what you can do with it, then try one read-only action.';
}

const unknownFrom = (result: ApiResult<unknown> | undefined): string =>
  result === undefined ? 'Still checking.' : result.ok ? '' : `Could not be checked: ${result.message}`;

const serverPath = (id: string) => `/connections/${encodeURIComponent(id)}`;

function sourceStep(input: OnboardingInput): OnboardingStep {
  const head = { id: 'source' as const, title: 'Add a source' };
  if (input.capabilities?.modules.some((module) => module.id === 'gateway' && !module.enabled)) {
    return { ...head, state: 'unavailable', detail: 'Connecting servers is not turned on for this gateway.' };
  }
  if (!input.scopes.includes(MANAGE)) {
    return { ...head, state: 'locked', detail: 'This sign-in cannot add servers.' };
  }
  if (!input.connections?.ok) return { ...head, state: 'unknown', detail: unknownFrom(input.connections) };
  const list = input.connections.data;
  const connected = probeConnection(list);
  if (connected) {
    if (input.tools?.ok && input.tools.data.items.length === 0) {
      return {
        ...head,
        state: 'todo',
        detail: `${connected.name} is connected but shows no tools yet.`,
        action: { label: `Open ${connected.name}`, path: serverPath(connected.id) },
      };
    }
    return { ...head, state: 'done', detail: `${connected.name} is connected.` };
  }
  const needsAuth = list.items.find((item) => item.enabled && item.status === 'auth_required');
  if (needsAuth) {
    return {
      ...head,
      state: 'todo',
      detail: `${needsAuth.name} needs you to sign in to it.`,
      action: { label: `Sign in to ${needsAuth.name}`, path: serverPath(needsAuth.id) },
    };
  }
  const first = list.items[0];
  if (first) {
    return {
      ...head,
      state: 'todo',
      detail: first.lastError
        ? `${first.name} is not connected yet: ${plainSentence(first.lastError)}`
        : `${first.name} is not connected yet.`,
      action: { label: `Open ${first.name}`, path: serverPath(first.id) },
    };
  }
  return {
    ...head,
    state: 'todo',
    detail: 'Paste the address of a service you use. Its tools appear in your AI app.',
    action: { label: 'Add a server', path: '/connections/new' },
  };
}

export function onboardingSteps(input: OnboardingInput): { steps: OnboardingStep[]; complete: boolean } {
  const { call } = input;
  const reached = call === 'succeeded' || call === 'arrived';
  const connect: OnboardingStep = {
    id: 'connect',
    title: 'Connect your AI app',
    state: reached ? 'done' : 'todo',
    detail: reached
      ? 'Your AI app has reached AgentKit.'
      : call === 'unknown'
        ? 'Add AgentKit to Claude, ChatGPT or another AI app, then sign in there with the same account.'
        : 'Add AgentKit to Claude, ChatGPT or another AI app. This step is checked off when the app makes its first call.',
  };
  const source = sourceStep(input);
  const head = { id: 'try' as const, title: 'Try it' };
  const attempt: OnboardingStep =
    call === 'succeeded'
      ? { ...head, state: 'done', detail: 'The first result came back.' }
      : call === 'arrived'
        ? {
            ...head,
            state: 'waiting',
            detail: 'A call arrived but has no result yet: it may be waiting for your approval, or it failed.',
            action: { label: 'See what needs you', path: '/approvals' },
          }
        : source.state !== 'done'
          ? { ...head, state: 'waiting', detail: 'Add a source first.' }
          : {
              ...head,
              state: call === 'unknown' ? 'unknown' : 'todo',
              detail:
                call === 'unknown'
                  ? 'Paste this into your AI app. This page cannot see calls here, so check the answer in the app.'
                  : 'Paste this into your AI app. The result shows up here.',
            };
  return { steps: [connect, source, attempt], complete: call === 'succeeded' };
}

/** Which first-run card Home shows: the steps, the news that the first result arrived, or nothing. */
export type FirstRunCard = 'setup' | 'received' | null;

/** How long after the first source was added Home still announces the first result. */
const FRESH_MS = 14 * 24 * 3_600_000;

export function firstRunCard(input: {
  manage: boolean;
  /** What this browser remembers: a first result was seen, or the card was hidden. */
  remembered: 'seen' | 'hidden' | null;
  call: FirstCall;
  /** Whether the reads the card states are answered. */
  settled: boolean;
  connections: ConnectionList | undefined;
  now: number;
}): FirstRunCard {
  if (!input.manage || input.remembered === 'hidden') return null;
  if (input.call === 'succeeded' || input.remembered === 'seen') {
    if (!input.connections) return null;
    const oldest = Math.min(...input.connections.items.map((item) => item.createdAt));
    return input.connections.items.length === 0 || input.now - oldest < FRESH_MS ? 'received' : null;
  }
  return input.settled && input.connections ? 'setup' : null;
}

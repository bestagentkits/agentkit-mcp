import type { Capabilities, ConnectionList, ProfileList, ToolList } from '@agentkit-mcp/core/console-api';
import type { ApiResult } from './api.js';
import { plainSentence } from './format.js';

/**
 * First-run setup as a checklist derived only from what the gateway answered. A step is `done` only
 * when an answer proves it; a read that failed makes the step `unknown`, never `done`. Pure, so the
 * rules are tested without a browser.
 */

export type StepState = 'done' | 'todo' | 'blocked' | 'optional' | 'skipped' | 'unknown' | 'locked' | 'unavailable';

export interface OnboardingStep {
  id: 'sign_in' | 'add' | 'test' | 'authenticate' | 'discover' | 'pin' | 'exposure';
  title: string;
  state: StepState;
  /** What the answer shows, and what to do next. */
  detail: string;
  /** A console page that does the next step, when one exists. */
  action?: { label: string; path: string };
}

export interface OnboardingInput {
  scopes: readonly string[];
  capabilities: Capabilities | undefined;
  connections: ApiResult<ConnectionList> | undefined;
  /** The first page of tools of the first connected connection, when there is one. */
  tools: ApiResult<ToolList> | undefined;
  profiles: ApiResult<ProfileList> | undefined;
}

const MANAGE = 'mcp:manage';

/** The connection whose catalog the checklist probes: the first enabled, connected one. */
export function probeConnection(connections: ConnectionList | undefined) {
  return connections?.items.find((item) => item.enabled && item.status === 'connected');
}

const unknownFrom = (result: ApiResult<unknown> | undefined): string =>
  result === undefined ? 'Not read yet.' : result.ok ? '' : `Could not be read: ${result.message}`;

export function onboardingSteps(input: OnboardingInput): { steps: OnboardingStep[]; complete: boolean } {
  const steps: OnboardingStep[] = [];
  const manage = input.scopes.includes(MANAGE);
  steps.push({
    id: 'sign_in',
    title: 'Sign in',
    state: manage ? 'done' : 'todo',
    detail: manage
      ? 'You are signed in and can set up servers.'
      : 'This sign-in cannot set up servers: sign out and sign in with a token that may manage them (mcp:manage, without mcp:invoke).',
  });
  type Head = Pick<OnboardingStep, 'id' | 'title'>;
  const ADD: Head = { id: 'add', title: 'Add a server' };
  const TEST: Head = { id: 'test', title: 'Test it' };
  const AUTH: Head = { id: 'authenticate', title: 'Sign in to it' };
  const DISCOVER: Head = { id: 'discover', title: 'Load its tools' };
  const PIN: Head = { id: 'pin', title: 'Pin tools' };
  const EXPOSURE: Head = { id: 'exposure', title: 'Pick an exposure profile' };
  const rest = [ADD, TEST, AUTH, DISCOVER, PIN, EXPOSURE];
  const gatewayOff = input.capabilities?.modules.some((module) => module.id === 'gateway' && !module.enabled);
  if (!manage || gatewayOff) {
    for (const step of rest) {
      steps.push({
        ...step,
        state: gatewayOff ? 'unavailable' : 'locked',
        detail: gatewayOff
          ? 'Servers are off on this gateway; an operator turns them on by adding gateway to MODULES.'
          : 'Needs a sign-in that may manage servers (mcp:manage).',
      });
    }
    return { steps, complete: false };
  }

  const list = input.connections?.ok ? input.connections.data : undefined;
  const listUnknown = unknownFrom(input.connections);
  const connected = probeConnection(list);
  const needsAuth = list?.items.find((item) => item.enabled && item.status === 'auth_required');
  const first = list?.items[0];

  steps.push(
    !list
      ? { ...ADD, state: 'unknown', detail: listUnknown }
      : list.total > 0
        ? { ...ADD, state: 'done', detail: `${list.total} server${list.total === 1 ? '' : 's'}.` }
        : {
            ...ADD,
            state: 'todo',
            detail: 'Add a remote MCP server by its URL, or import your MCP client configuration.',
            action: { label: 'Add a server', path: '/connections/new' },
          },
  );

  if (!list) {
    steps.push({ ...TEST, state: 'unknown', detail: listUnknown });
  } else if (connected) {
    steps.push({ ...TEST, state: 'done', detail: `${connected.name} answered its last test or refresh.` });
  } else if (first) {
    steps.push({
      ...TEST,
      state: 'todo',
      detail: first.lastError
        ? `No server is connected yet. ${first.name}: ${plainSentence(first.lastError)}`
        : `No server is connected yet; test ${first.name}.`,
      action: { label: `Open ${first.name}`, path: `/connections/${encodeURIComponent(first.id)}` },
    });
  } else {
    steps.push({ ...TEST, state: 'blocked', detail: 'Add a server first.' });
  }

  if (!list) {
    steps.push({ ...AUTH, state: 'unknown', detail: listUnknown });
  } else if (needsAuth) {
    steps.push({
      ...AUTH,
      state: 'todo',
      detail: `${needsAuth.name} needs you to sign in: start it and approve access; the gateway finishes in the browser.`,
      action: { label: `Sign in to ${needsAuth.name}`, path: `/connections/${encodeURIComponent(needsAuth.id)}` },
    });
  } else if (connected) {
    steps.push({
      ...AUTH,
      state: 'done',
      detail: 'No server that is on is waiting for a sign-in.',
    });
  } else {
    steps.push({ ...AUTH, state: 'blocked', detail: 'Test a server first; it says whether it needs a sign-in.' });
  }

  const tools = input.tools?.ok ? input.tools.data : undefined;
  if (!list) {
    steps.push({ ...DISCOVER, state: 'unknown', detail: listUnknown });
  } else if (!connected) {
    steps.push({ ...DISCOVER, state: 'blocked', detail: 'Needs a connected server.' });
  } else if (!tools) {
    steps.push({ ...DISCOVER, state: 'unknown', detail: unknownFrom(input.tools) });
  } else if (tools.items.length > 0) {
    steps.push({ ...DISCOVER, state: 'done', detail: `${connected.name} has tools.` });
  } else {
    steps.push({
      ...DISCOVER,
      state: 'todo',
      detail: `${connected.name} has no tool yet; refresh it.`,
      action: { label: `Open ${connected.name}`, path: `/connections/${encodeURIComponent(connected.id)}` },
    });
  }

  const profiles = input.profiles?.ok ? input.profiles.data : undefined;
  const effective = profiles?.effective;
  if (!effective) {
    const detail = unknownFrom(input.profiles);
    steps.push({ ...PIN, state: 'unknown', detail }, { ...EXPOSURE, state: 'unknown', detail });
  } else {
    const exposureAction = { label: 'Exposure settings', path: '/connections' };
    if (effective.mode !== 'hybrid') {
      steps.push({
        ...PIN,
        state: 'skipped',
        detail: `Pinning applies to hybrid mode only; the profile in use is ${effective.mode}.`,
      });
    } else if (effective.pinned.length > 0) {
      steps.push({ ...PIN, state: 'done', detail: `${effective.pinned.length} pinned.` });
    } else {
      steps.push({
        ...PIN,
        state: 'optional',
        detail: 'Pin the tools agents should always see as direct tools; open a server and pin them in its tool list.',
        ...(connected
          ? { action: { label: `Open ${connected.name}`, path: `/connections/${encodeURIComponent(connected.id)}` } }
          : {}),
      });
    }
    steps.push(
      effective.builtIn
        ? {
            ...EXPOSURE,
            state: 'optional',
            detail: `MCP requests use the built-in profile (${effective.mode}); choose a mode to store your own default.`,
            action: exposureAction,
          }
        : {
            ...EXPOSURE,
            state: 'done',
            detail: `Your default profile "${effective.name}" (${effective.mode}) is in use.`,
          },
    );
  }

  const required = new Set<OnboardingStep['id']>(['sign_in', 'add', 'test', 'authenticate', 'discover']);
  const complete = steps.every((step) => !required.has(step.id) || step.state === 'done');
  return { steps, complete };
}

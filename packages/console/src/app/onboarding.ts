import type { Capabilities, ConnectionList, ProfileList, ToolList } from '@agentkit-mcp/core/console-api';
import type { ApiResult } from './api.js';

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
      ? 'Signed in with mcp:manage, so this session can set up connections.'
      : 'This session cannot set up connections: sign out and sign in with a token that holds mcp:manage (and not mcp:invoke).',
  });
  type Head = Pick<OnboardingStep, 'id' | 'title'>;
  const ADD: Head = { id: 'add', title: 'Add a connection' };
  const TEST: Head = { id: 'test', title: 'Test it' };
  const AUTH: Head = { id: 'authenticate', title: 'Authenticate it' };
  const DISCOVER: Head = { id: 'discover', title: 'Discover tools' };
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
          ? 'The gateway module is off on this instance; the operator adds gateway to MODULES to serve connections.'
          : 'Needs a session with mcp:manage.',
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
        ? { ...ADD, state: 'done', detail: `${list.total} connection${list.total === 1 ? '' : 's'}.` }
        : {
            ...ADD,
            state: 'todo',
            detail: 'Add a remote MCP server by its URL, or import your MCP client configuration.',
            action: { label: 'Add a connection', path: '/connections/new' },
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
        ? `No connection is connected yet. ${first.name}: ${first.lastError}`
        : `No connection is connected yet; test ${first.name}.`,
      action: { label: `Open ${first.name}`, path: `/connections/${encodeURIComponent(first.id)}` },
    });
  } else {
    steps.push({ ...TEST, state: 'blocked', detail: 'Add a connection first.' });
  }

  if (!list) {
    steps.push({ ...AUTH, state: 'unknown', detail: listUnknown });
  } else if (needsAuth) {
    steps.push({
      ...AUTH,
      state: 'todo',
      detail: `${needsAuth.name} needs authorization: start the OAuth flow and approve access; the gateway finishes it in the browser.`,
      action: { label: `Authorize ${needsAuth.name}`, path: `/connections/${encodeURIComponent(needsAuth.id)}` },
    });
  } else if (connected) {
    steps.push({
      ...AUTH,
      state: 'done',
      detail: 'No enabled connection is waiting for authorization.',
    });
  } else {
    steps.push({ ...AUTH, state: 'blocked', detail: 'Test a connection first; it says whether it needs OAuth.' });
  }

  const tools = input.tools?.ok ? input.tools.data : undefined;
  if (!list) {
    steps.push({ ...DISCOVER, state: 'unknown', detail: listUnknown });
  } else if (!connected) {
    steps.push({ ...DISCOVER, state: 'blocked', detail: 'Needs a connected connection.' });
  } else if (!tools) {
    steps.push({ ...DISCOVER, state: 'unknown', detail: unknownFrom(input.tools) });
  } else if (tools.items.length > 0) {
    steps.push({ ...DISCOVER, state: 'done', detail: `${connected.name} has catalogued tools.` });
  } else {
    steps.push({
      ...DISCOVER,
      state: 'todo',
      detail: `${connected.name} has no catalogued tool; refresh its catalog.`,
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
        detail:
          'Pin the tools agents should always see as direct tools; open a connection and pin them in its tool list.',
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

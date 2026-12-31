import type {
  AttentionRuleView,
  ConnectionList,
  PolicyView,
  ProfileView,
  RunSummaryView,
  ToolList,
} from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import type { ApiResult, ConsoleClient, Failure } from '../src/app/api.js';
import { ruleChange, ruleForm } from '../src/app/attention-rules.js';
import {
  connectionInScope,
  policiesFor,
  profileChange,
  ruleOutcome,
  toolInScope,
  withPin,
} from '../src/app/exposure.js';
import { approvalLink, safeExternalUrl } from '../src/app/links.js';
import { firstCall, firstRunCard, onboardingSteps, tryPrompt } from '../src/app/onboarding.js';
import { riskImpact } from '../src/app/pages/approvals.js';
import { incidentActions } from '../src/app/pages/attention.js';
import { needsReview } from '../src/app/pages/catalog-items.js';
import {
  changeSummary,
  holdReason,
  pinState,
  toolNeedsReview,
  viewLinkHolds,
  viewSummary,
} from '../src/app/pages/connection-detail.js';
import { addFormProblem, credentialOf, importOnly } from '../src/app/pages/connection-new.js';
import { changeProfile } from '../src/app/pages/exposure.js';
import { CONFIRMATION_CODE } from '../src/app/pages/oauth.js';

it('registers a runner grant only on a fixed HTTPS endpoint', () => {
  const grant = crypto.randomUUID();
  const form = {
    name: 'sales',
    auth: 'database' as const,
    url: 'https://upstream.test/mcp',
    headerName: 'ignored',
    headerValue: grant,
  };
  expect(addFormProblem(form)).toBeNull();
  expect(credentialOf(form)).toEqual({ type: 'api_key', headers: { Authorization: `Bearer ${grant}` } });
  expect(addFormProblem({ ...form, url: 'https://upstream.test/mcp?q=x' })).toMatch(/HTTPS/);
  expect(addFormProblem({ ...form, headerValue: '' })).toMatch(/runner grant/);
});

const ok = <T>(data: T): ApiResult<T> => ({ ok: true, data, status: 200, receivedAt: 1 });
const failed: Failure = { ok: false, kind: 'offline', status: null, code: 'no_answer', message: 'down', receivedAt: 1 };

const profile = (patch: Partial<ProfileView> = {}): ProfileView => ({
  id: null,
  name: 'built-in',
  builtIn: true,
  isDefault: true,
  mode: 'hybrid',
  hybridLimit: 3,
  connections: null,
  tools: null,
  pinned: [],
  revision: 0,
  createdAt: null,
  updatedAt: null,
  ...patch,
});

const policy = (patch: Partial<PolicyView>): PolicyView => ({
  id: 'p',
  level: 'user',
  target: '*',
  action: 'invoke',
  effect: 'allow',
  origin: null,
  createdAt: 1,
  ...patch,
});

describe('exposure', () => {
  it('stores a default profile from the built-in values on the first change', () => {
    expect(profileChange(profile(), { pinned: ['c1/a'] })).toEqual({
      kind: 'create',
      body: { name: 'default', mode: 'hybrid', hybridLimit: 3, pinned: ['c1/a'], isDefault: true },
    });
  });

  it('patches only what changed on a stored profile, never its scope or allow list', () => {
    const stored = profile({ id: 'p1', builtIn: false, name: 'mine', tools: ['c1/a'] });
    expect(profileChange(stored, { mode: 'direct' })).toEqual({
      kind: 'patch',
      id: 'p1',
      body: { mode: 'direct', revision: 0 },
    });
  });

  it('sends a form edit with the revision it read, and refuses it locally when the profile moved on', async () => {
    const sent: unknown[] = [];
    const fakeClient = (stored: ProfileView) =>
      // Only the two calls changeProfile makes are needed; the rest of the client is never reached.
      ({
        get: async () => ok({ items: [], nextOffset: null, effective: stored }),
        patch: async (_route: string, _params: unknown, body: unknown) => {
          sent.push(body);
          return ok({ profile: stored });
        },
      }) as unknown as ConsoleClient;
    const stored = profile({ id: 'p1', builtIn: false, name: 'mine', revision: 7 });
    expect((await changeProfile(fakeClient(stored), () => ({ mode: 'direct' }), { id: 'p1', revision: 7 })).ok).toBe(
      true,
    );
    expect(sent).toEqual([{ mode: 'direct', revision: 7 }]);
    const stale = await changeProfile(fakeClient(stored), () => ({ mode: 'direct' }), { id: 'p1', revision: 6 });
    expect(stale).toMatchObject({ ok: false, status: 409, code: 'conflict' });
    expect(sent).toHaveLength(1);
  });

  it('refuses more pins than the hybrid limit before sending anything', () => {
    const full = profile({ pinned: ['c1/a', 'c1/b', 'c1/c'] });
    expect(profileChange(full, { pinned: withPin(full.pinned, 'c1/d', true) }).kind).toBe('refused');
    expect(profileChange(full, { hybridLimit: 2 }).kind).toBe('refused');
    expect(withPin(full.pinned, 'c1/b', false)).toEqual(['c1/a', 'c1/c']);
    expect(withPin(['c1/a'], 'c1/a', true)).toEqual(['c1/a']);
  });

  it('reads scope from the connection list and the tool allow list', () => {
    const scoped = profile({ connections: ['c1'], tools: ['c1/a'] });
    expect(connectionInScope(scoped, 'c2')).toBe(false);
    expect(toolInScope(scoped, 'c1', 'a')).toBe(true);
    expect(toolInScope(scoped, 'c1', 'b')).toBe(false);
    expect(toolInScope(profile(), 'c9', 'z')).toBe(true);
  });

  it('lists the policies of a connection or tool, most specific first', () => {
    const rules = [
      policy({ id: 'u' }),
      policy({ id: 'c', level: 'connection', target: 'c1' }),
      policy({ id: 'other', level: 'connection', target: 'c2' }),
      policy({ id: 't', level: 'tool', target: 'c1/a' }),
      policy({ id: 'tb', level: 'tool', target: 'c1/b' }),
    ];
    expect(policiesFor(rules, 'c1', 'a').map((rule) => rule.id)).toEqual(['t', 'c', 'u']);
    expect(policiesFor(rules, 'c1').map((rule) => rule.id)).toEqual(['t', 'tb', 'c', 'u']);
  });

  it('previews the documented order: deny, then approve, then allow, then the risk default', () => {
    const deny = policy({ id: 'd', effect: 'deny' });
    const approve = policy({ id: 'a', effect: 'approve' });
    const allow = policy({ id: 'l', effect: 'allow' });
    expect(ruleOutcome([allow, approve, deny], 'invoke', 'read', false)).toMatchObject({
      effect: 'deny',
      matched: ['d'],
    });
    expect(ruleOutcome([allow, approve], 'invoke', 'read', false)).toMatchObject({ effect: 'approval_required' });
    expect(ruleOutcome([allow], 'invoke', 'write', false)).toMatchObject({ effect: 'allow', matched: ['l'] });
    expect(ruleOutcome([], 'invoke', 'read', false).effect).toBe('allow');
    expect(ruleOutcome([], 'invoke', 'destructive', false).effect).toBe('approval_required');
    // Automatic mode replaces only the risk default.
    expect(ruleOutcome([], 'invoke', 'destructive', true)).toMatchObject({ effect: 'allow', matched: [] });
    expect(ruleOutcome([approve], 'invoke', 'write', true).effect).toBe('approval_required');
    expect(ruleOutcome([allow, deny], 'invoke', 'write', true).effect).toBe('deny');
    expect(ruleOutcome([approve], 'discover', 'write', false).effect).toBe('allow');
    expect(ruleOutcome([policy({ action: 'discover', effect: 'deny' })], 'discover', 'read', false).effect).toBe(
      'deny',
    );
  });

  it('offers a pin only while the hybrid limit has room', () => {
    expect(pinState(undefined, 'c1/a').blocked).toMatch(/could not be read/);
    expect(pinState(profile({ pinned: ['c1/a'] }), 'c1/a')).toEqual({ pinned: true, blocked: null });
    expect(pinState(profile({ hybridLimit: 1, pinned: ['c1/b'] }), 'c1/a').blocked).toMatch(/limit/);
  });
});

describe('catalog review', () => {
  it('asks for review of a new or changed definition, not of a stale one', () => {
    expect(toolNeedsReview({ fingerprint: 'f2', approvedFingerprint: 'f1', state: 'quarantined' })).toBe(true);
    expect(toolNeedsReview({ fingerprint: 'f1', approvedFingerprint: null, state: 'active' })).toBe(true);
    expect(toolNeedsReview({ fingerprint: 'f1', approvedFingerprint: 'f1', state: 'active' })).toBe(false);
    expect(toolNeedsReview({ fingerprint: 'f2', approvedFingerprint: 'f1', state: 'stale' })).toBe(false);
    expect(needsReview({ approved: false, state: 'quarantined' })).toBe(true);
    expect(needsReview({ approved: false, state: 'stale' })).toBe(false);
  });

  it('says why a tool is held: a quarantine of the tool or its connection, or a definition change', () => {
    expect(holdReason({ hold: 'tool', approvedFingerprint: null })).toMatch(/by a manager/);
    expect(holdReason({ hold: 'connection', approvedFingerprint: null })).toMatch(/with its connection/);
    expect(holdReason({ hold: null, approvedFingerprint: 'f1' })).toMatch(/changed/);
    expect(holdReason({ hold: null, approvedFingerprint: null })).toMatch(/not approved/);
    // Why a changed one stopped, in words, and nothing when the gateway does not know.
    expect(changeSummary({ changeReasons: ['input_changed', 'hints_riskier'] })).toBe(
      'What changed: calls that worked before may be refused; the server now declares it riskier. ',
    );
    expect(changeSummary({ changeReasons: [] })).toMatch(/compatible/);
    expect(changeSummary({ changeReasons: null })).toBe('');
  });

  it('announces a hold that comes only from an MCP Apps view link', () => {
    expect(
      holdReason({
        hold: null,
        approvedFingerprint: 'f1',
        viewLinkChanged: true,
        view: { resourceUri: 'ui://app/main' },
      }),
    ).toMatch(/MCP Apps view link/);
    // A model-only tool links no view: its hold comes from its visibility alone.
    const modelOnly = holdReason({
      hold: null,
      approvedFingerprint: 'f1',
      viewLinkChanged: true,
      view: { visibility: ['model'] },
    });
    expect(modelOnly).toMatch(/model-only visibility/);
    expect(modelOnly).not.toMatch(/view link/);
    // A manager's quarantine still names itself first.
    expect(holdReason({ hold: 'tool', approvedFingerprint: null, viewLinkChanged: true })).toMatch(/by a manager/);
    expect(
      viewLinkHolds([
        { name: 'chart', state: 'quarantined', viewLinkChanged: true },
        { name: 'drifted', state: 'quarantined', viewLinkChanged: false },
        { name: 'approved', state: 'active', viewLinkChanged: false },
      ]),
    ).toEqual(['chart']);
    expect(viewSummary(null)).toBeNull();
    expect(viewSummary({ resourceUri: 'ui://app/main' })).toBe('ui://app/main');
    expect(viewSummary({ resourceUri: 'ui://app/main', visibility: ['app', 'model'] })).toBe(
      'ui://app/main (visibility app, model)',
    );
    expect(viewSummary({ visibility: ['model'] })).toBe('no view, visibility model');
  });
});

describe('links', () => {
  const session = { approvalPageUrl: 'https://auth.test/account/mcp/approvals/', resourceUrl: 'https://gw.test/mcp' };

  it('links an approval to the trusted page with the resource, like an approval_required answer', () => {
    expect(approvalLink(session, 'a/1')).toBe(
      'https://auth.test/account/mcp/approvals/a%2F1?resource=https%3A%2F%2Fgw.test%2Fmcp',
    );
  });

  it('never builds a script or data link', () => {
    expect(approvalLink({ ...session, approvalPageUrl: 'javascript:alert(1)' }, 'a1')).toBeNull();
    expect(safeExternalUrl('data:text/html,x')).toBeNull();
    expect(safeExternalUrl('/relative')).toBeNull();
    expect(safeExternalUrl('https://as.test/authorize?x=1')).toBe('https://as.test/authorize?x=1');
  });
});

describe('add and import forms', () => {
  const form = {
    name: 'docs',
    url: 'https://mcp.test/mcp',
    auth: 'none' as const,
    headerName: 'Authorization',
    headerValue: '',
  };

  it('checks shapes before adding and leaves the rest to the gateway', () => {
    expect(addFormProblem(form)).toBeNull();
    expect(addFormProblem({ ...form, name: 'Docs' })).toMatch(/lowercase/);
    expect(addFormProblem({ ...form, url: 'mcp.test' })).toMatch(/server’s address/);
    expect(addFormProblem({ ...form, url: 'ftp://mcp.test' })).toMatch(/https:/);
    expect(addFormProblem({ ...form, auth: 'api_key' })).toMatch(/key or token/);
    expect(addFormProblem({ ...form, auth: 'api_key', headerName: 'bad header', headerValue: 'x' })).toMatch(/header/);
  });

  it('builds the credential only from the chosen type', () => {
    expect(credentialOf(form)).toEqual({ type: 'none' });
    expect(credentialOf({ ...form, auth: 'api_key', headerValue: 'k' })).toEqual({
      type: 'api_key',
      headers: { Authorization: 'k' },
    });
  });

  it('applies every creatable entry unless some were deselected', () => {
    const items = [
      { source: 'a', name: 'a', action: 'create' as const, warnings: [] },
      { source: 'b', name: 'b', action: 'create' as const, warnings: [] },
      { source: 'c', name: null, action: 'refuse' as const, warnings: [] },
    ];
    expect(importOnly(items, new Set(['a', 'b']))).toBeUndefined();
    expect(importOnly(items, new Set(['b']))).toEqual(['b']);
  });

  it('accepts a confirmation code of visible ASCII only', () => {
    expect(CONFIRMATION_CODE.test('ABCD-1234')).toBe(true);
    expect(CONFIRMATION_CODE.test('has space')).toBe(false);
    expect(CONFIRMATION_CODE.test('')).toBe(false);
  });
});

describe('approvals and incidents', () => {
  it('names the impact of each risk', () => {
    expect(riskImpact('read')).toMatch(/Reads/);
    expect(riskImpact('destructive')).toMatch(/delete/);
    expect(riskImpact('novel')).toBe('Risk novel');
  });

  it('offers acknowledge on open incidents and resolve until resolved', () => {
    expect(incidentActions('open')).toEqual(['acknowledge', 'resolve']);
    expect(incidentActions('acknowledged')).toEqual(['resolve']);
    expect(incidentActions('resolved')).toEqual([]);
  });
});

describe('attention rule form', () => {
  const rule: AttentionRuleView = {
    rule: 'approval_waiting',
    threshold: 5,
    thresholdDefault: 5,
    thresholdUnit: 'minutes',
    sustainMinutes: 0,
    minSamples: 1,
    severity: null,
    cooldownMinutes: 0,
    snoozedUntil: null,
    notify: true,
    updatedAt: null,
  };

  it('sends only the fields that changed, and an emptied field restores the default', () => {
    const before = ruleForm(rule);
    expect(ruleChange(rule, before, { ...before, threshold: '15', severity: 'error' })).toEqual({
      ok: true,
      change: { threshold: 15, severity: 'error' },
    });
    const tuned = ruleForm({ ...rule, threshold: 15, cooldownMinutes: 30 });
    expect(ruleChange(rule, tuned, { ...tuned, threshold: '', cooldownMinutes: '' })).toEqual({
      ok: true,
      change: { threshold: null, cooldownMinutes: null },
    });
    expect(ruleChange(rule, before, { ...before, notify: false, snoozeMinutes: '60' })).toEqual({
      ok: true,
      change: { snoozeMinutes: 60, notify: false },
    });
  });

  it('refuses a value that is not a number instead of guessing', () => {
    const before = ruleForm(rule);
    expect(ruleChange(rule, before, { ...before, sustainMinutes: '1.5' })).toMatchObject({
      ok: false,
      field: 'sustainMinutes',
    });
    expect(ruleChange(rule, before, { ...before, threshold: '-3' })).toMatchObject({ ok: false, field: 'threshold' });
    expect(ruleChange(rule, before, { ...before, severity: 'loud' })).toMatchObject({ ok: false, field: 'severity' });
  });

  it('ignores settings a rule does not have', () => {
    const plain = { ...rule, thresholdUnit: null, threshold: null, thresholdDefault: null, minSamples: null };
    const before = ruleForm(plain);
    expect(ruleChange(plain, before, { ...before, threshold: '9', minSamples: '4' })).toEqual({ ok: true, change: {} });
  });
});

describe('onboarding', () => {
  const scopes = ['mcp:manage'];
  const connection = (patch: Partial<ConnectionList['items'][number]> = {}): ConnectionList['items'][number] => ({
    id: 'c1',
    name: 'docs',
    url: 'https://mcp.test/mcp',
    authType: 'none',
    status: 'connected',
    enabled: true,
    trustAnnotations: false,
    autoApproveContent: false,
    appsFederation: false,
    negotiatedVersion: '2025-11-25',
    serverInfo: null,
    lastError: null,
    lastRefreshedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  });
  const list = (items: ConnectionList['items']): ConnectionList => ({ items, total: items.length, nextOffset: null });
  const tools = (count: number): ToolList => ({
    items: Array.from({ length: count }, () => ({}) as ToolList['items'][number]),
    nextOffset: null,
  });
  const stateOf = (result: ReturnType<typeof onboardingSteps>, id: string) =>
    result.steps.find((s) => s.id === id)?.state;

  const runs = (calls?: { total: number; succeeded: number }) =>
    ok({
      runs: calls ? [{ kind: 'agent', calls: { ...calls, failed: 0, refused: 0, unclear: 0, waited: 0 } }] : [],
    } as unknown as RunSummaryView);
  const steps = (patch: Partial<Parameters<typeof onboardingSteps>[0]> = {}) =>
    onboardingSteps({
      scopes,
      capabilities: undefined,
      connections: ok(list([])),
      tools: undefined,
      call: 'none',
      ...patch,
    });

  it('is three steps, and starts at adding a source with a link to the page that does it', () => {
    const result = steps();
    expect(result.steps.map((step) => step.id)).toEqual(['connect', 'source', 'try']);
    expect(stateOf(result, 'connect')).toBe('todo');
    expect(result.steps.find((s) => s.id === 'source')?.action?.path).toBe('/connections/new');
    expect(stateOf(result, 'try')).toBe('waiting');
    expect(result.complete).toBe(false);
  });

  it('never reports a step done from an answer it could not read', () => {
    const result = steps({ connections: failed, call: 'unknown' });
    expect(stateOf(result, 'source')).toBe('unknown');
    expect(result.steps.find((s) => s.id === 'source')?.detail).toContain('down');
    expect(stateOf(result, 'connect')).toBe('todo');
    expect(result.complete).toBe(false);
  });

  it('asks to sign in to a source that needs it, then to try it', () => {
    const pending = steps({
      connections: ok(list([connection({ id: 'c2', name: 'mail', status: 'auth_required', authType: 'oauth' })])),
    });
    expect(pending.steps.find((s) => s.id === 'source')?.action).toEqual({
      label: 'Sign in to mail',
      path: '/connections/c2',
    });
    const ready = steps({ connections: ok(list([connection()])), tools: ok(tools(2)) });
    expect(stateOf(ready, 'source')).toBe('done');
    expect(stateOf(ready, 'try')).toBe('todo');
    expect(tryPrompt('docs')).toContain('"docs"');
  });

  it('reads the first call from the run summary and the waiting calls', () => {
    expect(firstCall(undefined, 0)).toBe('unknown');
    expect(firstCall(failed, 0)).toBe('unknown');
    expect(firstCall(undefined, 1)).toBe('arrived');
    expect(firstCall(runs(), 0)).toBe('none');
    expect(firstCall(runs({ total: 1, succeeded: 0 }), 0)).toBe('arrived');
    expect(firstCall(runs({ total: 2, succeeded: 1 }), 0)).toBe('succeeded');
    const arrived = steps({ call: 'arrived' });
    expect(stateOf(arrived, 'connect')).toBe('done');
    expect(stateOf(arrived, 'try')).toBe('waiting');
    const done = steps({ call: 'succeeded' });
    expect(done.complete).toBe(true);
  });

  it('keeps the card until the first result, announces it while the setup is new, and can be hidden', () => {
    const base = {
      manage: true,
      remembered: null,
      call: 'none' as const,
      settled: true,
      connections: list([connection({ createdAt: 1_000 })]),
      now: 2_000,
    };
    expect(firstRunCard(base)).toBe('setup');
    expect(firstRunCard({ ...base, settled: false })).toBeNull();
    expect(firstRunCard({ ...base, call: 'succeeded' })).toBe('received');
    expect(firstRunCard({ ...base, remembered: 'seen' })).toBe('received');
    expect(firstRunCard({ ...base, remembered: 'seen', now: 1_000 + 15 * 86_400_000 })).toBeNull();
    expect(firstRunCard({ ...base, remembered: 'hidden' })).toBeNull();
    expect(firstRunCard({ ...base, manage: false })).toBeNull();
  });

  it('says when this session cannot add servers or the gateway serves none', () => {
    const reader = steps({ scopes: ['observability:read'], connections: undefined, call: 'unknown' });
    expect(stateOf(reader, 'source')).toBe('locked');
    const capabilities = { modules: [{ id: 'gateway', enabled: false, status: 'off' }] } as unknown as Parameters<
      typeof onboardingSteps
    >[0]['capabilities'];
    expect(stateOf(steps({ capabilities }), 'source')).toBe('unavailable');
  });
});

import {
  createRuntimeClient,
  refuse,
  type SwarmRuntime,
  swarmError,
  WEB_PRICE_VERSION,
  WORKSPACE_PRICE_VERSION,
} from '@agentkit-mcp/swarm';
import { describe, expect, it } from 'vitest';
import { agent, code, createSwarmHarness, leaveLittle, owner, task, value } from './swarm-harness.js';

const research = () => task('research-1', { profile: 'research' });

async function setup(web?: SwarmRuntime['web']) {
  const h = await createSwarmHarness();
  if (web) h.link.runtime.web = web;
  return h;
}
const configured = async () => ({ ok: true as const, search: 'Tavily' });
const off = async () => ({ ok: true as const, search: null });

describe('what a person reads about the web before a run starts', () => {
  it('names the provider and what a search costs, before and at the start', async () => {
    const { service } = await setup(configured);
    const line =
      'Web searches are done by Tavily, which receives the search terms and may keep them under its own terms. Each search is paid, and its 0.008 USD count toward the spending limit.';
    expect(value(await service.preview(agent(), research())).plan).toContain(line);
    expect(value(await service.start(agent(), research(), 'mcp'))).toMatchObject({
      status: 'started',
      message: expect.stringContaining(line),
    });
  });

  it('says for research that the web is not available', async () => {
    const { service } = await setup(off);
    const plan = value(await service.preview(agent(), research())).plan ?? [];
    expect(plan.join(' ')).toContain('Web search and reading web pages are not available here');
    expect(value(await service.start(agent(), research(), 'mcp'))).toMatchObject({
      message: expect.stringContaining('name no sources'),
    });
  });

  it('says so in the request for approval too', async () => {
    const { service } = await setup(off);
    await leaveLittle(service, agent());
    const asked = value(await service.start(agent(), research(), 'mcp'));
    expect(asked).toMatchObject({
      status: 'approval_required',
      message: expect.stringContaining('not available here'),
      approval: { plan: expect.arrayContaining([expect.stringContaining('not available here')]) },
    });
  });

  it('shows the person who decides the same line', async () => {
    const h = await setup(configured);
    await h.asking();
    value(await h.service.start(agent(), research(), 'mcp'));
    const { approvals } = value(await h.service.approvals(owner(), { limit: 5, offset: 0 }));
    expect(approvals[0]?.plan?.join(' ')).toContain('Web searches are done by Tavily');
    const decided = value(await h.service.decideApproval(owner(), approvals[0]?.approvalId ?? '', 'approved'));
    expect(decided.plan?.join(' ')).toContain('Web searches are done by Tavily');
  });
});

describe('direct model readiness on the hosted gateway', () => {
  it('can quote without a model but creates no reservation or approval until a runtime is ready', async () => {
    const h = await createSwarmHarness(undefined, undefined, true);
    const input = research();
    for (const check of [
      off,
      async () => ({ ...(await off()), directModelConfigured: false }),
      async () => refuse('runtime_unavailable', 'Offline'),
    ]) {
      h.link.runtime.web = check;
      const quote = value(await h.service.preview(agent(), input));
      expect(quote.blockedBy).toBe('runtime_unavailable');
      expect(quote.plan?.join(' ')).toContain('Nothing was started or reserved');
      expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('runtime_unavailable');
      expect(h.link.state.submitted).toHaveLength(0);
    }
    // Where the runtime takes personal models, the way forward is to connect one, not to retry.
    h.link.runtime.web = async () => ({ ...(await off()), directModelConfigured: false, personalModels: true });
    expect(value(await h.service.preview(agent(), input)).plan?.join(' ')).toContain('Swarm, Model providers');
    const refused = await h.service.start(agent(), input, 'mcp');
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'runtime_unavailable',
        retryable: false,
        remediation: expect.stringContaining('Connect a provider'),
      },
    });
    expect(h.link.state.submitted).toHaveLength(0);
    h.link.runtime.web = async () => ({ ...(await off()), directModelConfigured: true });
    expect(value(await h.service.start(agent(), input, 'mcp')).status).toBe('started');
    h.link.runtime.web = off;
    expect(value(await h.service.start(agent(), input, 'mcp')).status).toBe('started');
    expect(h.link.state.submitted).toHaveLength(1);
  });
});

describe('the price list and the runtime', () => {
  it('starts runs on a runtime from before web search, which knows only the older price lists', async () => {
    const h = await createSwarmHarness();
    const old = createRuntimeClient({
      url: 'https://runtime.test',
      key: 'k'.repeat(32),
      fetch: async () => Response.json(refuse('not_found', 'Unknown operation'), { status: 404 }),
    });
    h.link.runtime.web = () => old.web?.() ?? off();
    const { submit } = h.link.runtime;
    h.link.runtime.submit = async (request) =>
      request.budget.priceVersion === WEB_PRICE_VERSION
        ? { ok: false, error: swarmError('invalid_request', 'Unknown price list') }
        : submit(request);
    const run = await h.started(agent(), research());
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('completed');
    expect(h.link.state.submitted[0]?.budget.priceVersion).toBe(WORKSPACE_PRICE_VERSION);
  });

  it('counts searches only where search is configured', async () => {
    for (const [web, priceVersion] of [
      [configured, WEB_PRICE_VERSION],
      [off, WORKSPACE_PRICE_VERSION],
    ] as const) {
      const { service } = await setup(web);
      expect(value(await service.preview(agent(), research())).terms.priceVersion).toBe(priceVersion);
    }
  });

  it('keeps an approval while the runtime cannot say whether it searches', async () => {
    const h = await setup(configured);
    await h.approved(agent(), research());
    h.link.runtime.web = async () => ({ ok: false, error: swarmError('runtime_unavailable', 'No answer') });
    const refused = await h.service.start(agent(), research(), 'mcp');
    expect(code(refused)).toBe('runtime_unavailable');
    expect(refused).toMatchObject({ error: { retryable: true } });
    h.link.runtime.web = configured;
    expect(value(await h.service.start(agent(), research(), 'mcp'))).toMatchObject({ status: 'started' });
  });

  it('starts nothing paid while the runtime cannot say whether it searches', async () => {
    const h = await setup(async () => ({ ok: false, error: swarmError('runtime_unavailable', 'No answer') }));
    const refused = await h.service.start(agent(), research(), 'mcp');
    expect(code(refused)).toBe('runtime_unavailable');
    expect(h.link.state.submitted).toHaveLength(0);
    h.link.runtime.web = configured;
    expect(value(await h.service.start(agent(), research(), 'mcp'))).toMatchObject({ status: 'started' });
  });

  it('starts nothing under an expired approval while the runtime cannot say whether it searches', async () => {
    const h = await setup(configured);
    await h.approved(agent(), research());
    await h.later(2 * 60 * 60_000);
    const person = agent({ clientId: 'account-page', grantId: 'page', scopes: ['mcp:manage'] });
    const { version } = value(await h.service.limits(person));
    value(await h.service.setLimits(person, { perRunMicros: null, perDayMicros: null, version }));
    h.link.runtime.web = async () => ({ ok: false, error: swarmError('runtime_unavailable', 'No answer') });
    expect(code(await h.service.start(agent(), research(), 'mcp'))).toBe('runtime_unavailable');
    expect(h.link.state.submitted).toHaveLength(0);
  });
});

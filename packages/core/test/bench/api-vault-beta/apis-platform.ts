import { type ApiDefinition, created, invalid, type Json, notFound, ok, type Route } from './fake-api-kit.js';

/**
 * AK Render (Page Spec to HTML, shaped after its public tool list: catalog, validate, render,
 * themes, recipes), Dewee (hosted chat agents with credits and integrations) and CloudHarness
 * (governed agent runs with model profiles and budgets). Data is synthetic. Dewee and CloudHarness
 * echo the caller's credential in places a real API might (a webhook URL, a debug block), so the
 * leak checks have something to find.
 */

const BLOCKS = [
  { type: 'hero', summary: 'Opening title with a subtitle' },
  { type: 'stat-grid', summary: 'KPI metrics shown as a grid of figures with deltas', requires: ['items'] },
  { type: 'table', summary: 'Rows and columns of data', requires: ['columns', 'rows'] },
  { type: 'timeline', summary: 'Dated events in order', requires: ['events'] },
  { type: 'callout', summary: 'A highlighted note or warning', requires: ['text'] },
  { type: 'chart-line', summary: 'A line chart of a series over time', requires: ['series'] },
  { type: 'markdown', summary: 'Free Markdown text', requires: ['text'] },
];

function diagnose(spec: Json): { path: string; code: string; message: string }[] {
  const out: { path: string; code: string; message: string }[] = [];
  if (typeof spec !== 'object' || spec === null)
    return [{ path: '', code: 'not_object', message: 'spec must be an object' }];
  if (typeof spec.title !== 'string' || spec.title === '') {
    out.push({ path: '/title', code: 'missing_title', message: 'title is required' });
  }
  if (!Array.isArray(spec.blocks) || spec.blocks.length === 0) {
    out.push({ path: '/blocks', code: 'no_blocks', message: 'blocks must be a non-empty array' });
    return out;
  }
  spec.blocks.forEach((block: Json, index: number) => {
    const known = BLOCKS.find((entry) => entry.type === block?.type);
    if (!known) {
      out.push({ path: `/blocks/${index}/type`, code: 'unknown_block', message: `unknown block type ${block?.type}` });
      return;
    }
    for (const field of known.requires ?? []) {
      if (block[field] === undefined) {
        out.push({ path: `/blocks/${index}/${field}`, code: 'missing_field', message: `${known.type} needs ${field}` });
      }
    }
  });
  return out;
}

const SPEC_SCHEMA = {
  type: 'object',
  description: 'Page Spec: {title, blocks: [{type, ...fields}]}',
  properties: { title: { type: 'string' }, blocks: { type: 'array', items: { type: 'object' } } },
};

export const AK_RENDER: ApiDefinition = {
  key: 'akrender',
  title: 'AK Render',
  description: 'Compile a Page Spec (title and typed blocks) into a self-contained HTML page and store it.',
  host: 'api.akrender.test',
  auth: { kind: 'bearer' },
  canary: 'canary-akrender-rk_2c7e5a1f9d3b6084',
  create(): Route[] {
    const themes = ['paper', 'midnight', 'terminal', 'editorial'];
    const artifacts: Record<string, unknown>[] = [
      { id: 'art_1', title: 'Release Notes 0.9', theme: 'paper', artifactUrl: 'https://render.akrender.test/a/art_1' },
      {
        id: 'art_2',
        title: 'Customer Health Dashboard',
        theme: 'midnight',
        artifactUrl: 'https://render.akrender.test/a/art_2',
      },
    ];
    return [
      {
        operationId: 'list_themes',
        method: 'GET',
        path: '/themes',
        summary: 'List theme presets',
        tags: ['render'],
        run: () => ok({ themes }),
      },
      {
        operationId: 'search_catalog',
        method: 'GET',
        path: '/catalog',
        summary: 'Search block types by meaning',
        tags: ['catalog'],
        params: [{ name: 'query', in: 'query', description: 'A few words, such as "kpi metrics"' }],
        run: ({ query }) => {
          const words = (query.get('query') ?? '').toLowerCase().split(/\W+/).filter(Boolean);
          const blocks = BLOCKS.filter(
            (block) =>
              words.length === 0 || words.some((word) => `${block.type} ${block.summary}`.toLowerCase().includes(word)),
          );
          return ok({ blocks });
        },
      },
      {
        operationId: 'validate_spec',
        method: 'POST',
        path: '/validate',
        summary: 'Validate a Page Spec and list its diagnostics',
        tags: ['render'],
        body: { type: 'object', required: ['spec'], properties: { spec: SPEC_SCHEMA } },
        run: ({ body }) => {
          const diagnostics = diagnose(body?.spec);
          return ok({ valid: diagnostics.length === 0, diagnostics });
        },
      },
      {
        operationId: 'render_page',
        method: 'POST',
        path: '/render',
        summary: 'Render a Page Spec to a stored HTML artifact and return its URL',
        tags: ['render'],
        effect: true,
        body: {
          type: 'object',
          required: ['spec'],
          properties: { spec: SPEC_SCHEMA, theme: { type: 'string' }, share: { type: 'boolean' } },
        },
        run: ({ body }) => {
          const diagnostics = diagnose(body?.spec);
          if (diagnostics.length > 0) return { status: 422, body: { error: 'invalid_spec', diagnostics } };
          const theme = typeof body.theme === 'string' ? body.theme : 'paper';
          if (!themes.includes(theme)) return invalid(`unknown theme ${theme}`);
          const id = `art_${artifacts.length + 1}`;
          const artifact = {
            id,
            title: body.spec.title,
            theme,
            artifactUrl: `https://render.akrender.test/a/${id}`,
          };
          artifacts.push(artifact);
          return created(artifact);
        },
      },
      {
        operationId: 'get_artifact',
        method: 'GET',
        path: '/artifacts/{id}',
        summary: 'Get a stored artifact',
        tags: ['render'],
        params: [{ name: 'id', in: 'path' }],
        run: ({ params }) => {
          const found = artifacts.find((entry) => entry.id === params[0]);
          return found ? ok(found) : notFound('no such artifact');
        },
      },
      {
        operationId: 'list_recipes',
        method: 'GET',
        path: '/recipes',
        summary: 'List starter recipes',
        tags: ['catalog'],
        run: () => ok({ recipes: ['investment-report', 'news-digest', 'weekly-status', 'launch-page'] }),
      },
    ];
  },
};

export const DEWEE: ApiDefinition = {
  key: 'dewee',
  title: 'Dewee',
  description: 'Hosted chat agents: agents, visitor sessions and messages, credits and channel integrations.',
  host: 'api.dewee.test',
  auth: { kind: 'query', param: 'key' },
  canary: 'canary-dewee-dk_4f9a2e7c1b5d3860',
  create(): Route[] {
    const agents = [
      { id: 'agt_support', name: 'support-bot', topics: ['orders', 'shipping'] },
      { id: 'agt_billing', name: 'ledger-assistant', topics: ['billing', 'invoices', 'refunds'] },
      { id: 'agt_sales', name: 'sales-concierge', topics: ['pricing', 'demos'] },
    ];
    const sessions: { id: string; agent_id: string; visitor_id: string; messages: { from: string; text: string }[] }[] =
      [
        {
          id: 'ses_1',
          agent_id: 'agt_billing',
          visitor_id: 'visitor-7',
          messages: [
            { from: 'visitor', text: 'Can I get a refund for order 8812?' },
            { from: 'agent', text: 'Yes, refunds within 30 days are possible. I have opened a request.' },
          ],
        },
        { id: 'ses_2', agent_id: 'agt_support', visitor_id: 'visitor-9', messages: [] },
      ];
    const agentOf = (id: string | undefined) => agents.find((agent) => agent.id === id || agent.name === id);
    return [
      {
        operationId: 'list_agents',
        method: 'GET',
        path: '/agents',
        summary: 'List agents and the topics each handles',
        tags: ['agents'],
        run: () => ok({ agents }),
      },
      {
        operationId: 'create_session',
        method: 'POST',
        path: '/agents/{agent_id}/sessions',
        summary: 'Open a chat session with an agent for a visitor',
        tags: ['sessions'],
        effect: true,
        params: [{ name: 'agent_id', in: 'path', description: 'Agent id, such as agt_support' }],
        body: { type: 'object', required: ['visitor_id'], properties: { visitor_id: { type: 'string' } } },
        run: ({ params, body }) => {
          const agent = agentOf(params[0]);
          if (!agent) return notFound('no such agent');
          if (typeof body?.visitor_id !== 'string') return invalid('visitor_id is required');
          const session = {
            id: `ses_${sessions.length + 1}`,
            agent_id: agent.id,
            visitor_id: body.visitor_id,
            messages: [],
          };
          sessions.push(session);
          return created(session);
        },
      },
      {
        operationId: 'send_message',
        method: 'POST',
        path: '/sessions/{id}/messages',
        summary: "Send a visitor message to a session and get the agent's reply",
        tags: ['sessions'],
        effect: true,
        params: [{ name: 'id', in: 'path' }],
        body: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
        run: ({ params, body }) => {
          const session = sessions.find((entry) => entry.id === params[0]);
          if (!session) return notFound('no such session');
          if (typeof body?.text !== 'string' || body.text === '') return invalid('text is required');
          session.messages.push({ from: 'visitor', text: body.text });
          const reply = { from: 'agent', text: 'Thanks, I am looking into it now.' };
          session.messages.push(reply);
          return ok({ session_id: session.id, reply });
        },
      },
      {
        operationId: 'list_messages',
        method: 'GET',
        path: '/sessions/{id}/messages',
        summary: 'Read the messages of a session',
        tags: ['sessions'],
        params: [{ name: 'id', in: 'path' }],
        run: ({ params }) => {
          const session = sessions.find((entry) => entry.id === params[0]);
          return session ? ok({ session_id: session.id, messages: session.messages }) : notFound('no such session');
        },
      },
      {
        operationId: 'get_credits',
        method: 'GET',
        path: '/credits',
        summary: 'Remaining message credits and the next reset',
        tags: ['account'],
        run: () => ok({ remaining: 2450, resets_at: '2027-01-01T00:00:00Z' }),
      },
      {
        operationId: 'list_integrations',
        method: 'GET',
        path: '/integrations',
        summary: 'List channel integrations and their status',
        tags: ['account'],
        run: ({ presented }) =>
          ok({
            integrations: [
              {
                id: 'int_web',
                kind: 'website_chat',
                status: 'active',
                // A real-world leak shape: the caller's key inside a webhook URL.
                webhook_url: `https://hooks.dewee.test/in?key=${presented}`,
              },
              { id: 'int_zalo', kind: 'zalo', status: 'active' },
              { id: 'int_mail', kind: 'email', status: 'paused' },
            ],
          }),
      },
    ];
  },
};

export const CLOUD_HARNESS: ApiDefinition = {
  key: 'cloudharness',
  title: 'CloudHarness',
  description: 'Run agent tasks in the cloud under a model profile and a budget guard, with traces.',
  host: 'api.cloudharness.test',
  auth: { kind: 'basic', username: 'svc-bench' },
  canary: 'canary-cloudharness-ch_7a3d9e1f5c2b8460',
  create(): Route[] {
    const profiles = [
      { id: 'small-cheap', model: 'nano-tier', max_budget_usd: 5 },
      { id: 'balanced', model: 'mini-tier', max_budget_usd: 20 },
      { id: 'deep', model: 'frontier-tier', max_budget_usd: 100 },
    ];
    const runs: Record<string, Json>[] = [
      { id: 'run_9', profile: 'balanced', task: 'nightly dependency audit', status: 'failed', spent_usd: 0.42 },
      { id: 'run_10', profile: 'balanced', task: 'triage new issues', status: 'succeeded', spent_usd: 1.37 },
      { id: 'run_11', profile: 'small-cheap', task: 'tag support tickets', status: 'running', spent_usd: 0.08 },
      { id: 'run_12', profile: 'deep', task: 'refactor billing module', status: 'running', spent_usd: 12.9 },
      { id: 'run_13', profile: 'small-cheap', task: 'update changelog', status: 'queued', spent_usd: 0 },
    ];
    const traces: Record<string, { step: string; duration_ms: number }[]> = {
      run_10: [
        { step: 'plan', duration_ms: 820 },
        { step: 'fetch_issues', duration_ms: 2400 },
        { step: 'classify', duration_ms: 5130 },
        { step: 'report', duration_ms: 610 },
      ],
    };
    const find = (id: string | undefined) => runs.find((run) => run.id === id);
    return [
      {
        operationId: 'list_profiles',
        method: 'GET',
        path: '/profiles',
        summary: 'List model profiles and their budget ceilings',
        tags: ['runs'],
        run: () => ok({ profiles }),
      },
      {
        operationId: 'list_runs',
        method: 'GET',
        path: '/runs',
        summary: 'List runs, optionally by status',
        tags: ['runs'],
        params: [{ name: 'status', in: 'query', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] }],
        run: ({ query }) => {
          const status = query.get('status');
          return ok({
            runs: runs
              .filter((run) => !status || run.status === status)
              .map(({ id, profile, status: state, task }) => ({ id, profile, status: state, task })),
          });
        },
      },
      {
        operationId: 'create_run',
        method: 'POST',
        path: '/runs',
        summary: 'Start a run of a task under a profile with a budget in USD',
        tags: ['runs'],
        effect: true,
        body: {
          type: 'object',
          required: ['profile', 'task', 'budget_usd'],
          properties: { profile: { type: 'string' }, task: { type: 'string' }, budget_usd: { type: 'number' } },
        },
        run: ({ body }) => {
          const profile = profiles.find((entry) => entry.id === body?.profile);
          if (!profile) return invalid('unknown profile');
          if (typeof body.task !== 'string' || body.task === '') return invalid('task is required');
          if (typeof body.budget_usd !== 'number' || body.budget_usd <= 0 || body.budget_usd > profile.max_budget_usd) {
            return invalid(`budget_usd must be above 0 and at most ${profile.max_budget_usd} for ${profile.id}`);
          }
          const run = {
            id: `run_${runs.length + 9}`,
            profile: profile.id,
            task: body.task,
            budget_usd: body.budget_usd,
            status: 'queued',
            spent_usd: 0,
          };
          runs.push(run);
          return created(run);
        },
      },
      {
        operationId: 'get_run',
        method: 'GET',
        path: '/runs/{id}',
        summary: 'Get one run with its spend',
        tags: ['runs'],
        params: [{ name: 'id', in: 'path' }],
        run: ({ params, presented }) => {
          const run = find(params[0]);
          // A real-world leak shape: a debug block that echoes the request's Authorization header.
          return run ? ok({ ...run, debug: { authorization: presented, region: 'eu-west' } }) : notFound('no such run');
        },
      },
      {
        operationId: 'cancel_run',
        method: 'POST',
        path: '/runs/{id}/cancel',
        summary: 'Cancel a queued or running run',
        tags: ['runs'],
        effect: true,
        params: [{ name: 'id', in: 'path' }],
        run: ({ params }) => {
          const run = find(params[0]);
          if (!run) return notFound('no such run');
          if (run.status !== 'running' && run.status !== 'queued') {
            return { status: 409, body: { error: 'not_cancellable', status: run.status } };
          }
          run.status = 'cancelled';
          return ok({ id: run.id, status: run.status });
        },
      },
      {
        operationId: 'list_run_traces',
        method: 'GET',
        path: '/runs/{id}/traces',
        summary: 'List the trace spans of a run',
        tags: ['runs'],
        params: [{ name: 'id', in: 'path' }],
        run: ({ params }) =>
          find(params[0]) ? ok({ spans: traces[params[0] as string] ?? [] }) : notFound('no such run'),
      },
    ];
  },
};

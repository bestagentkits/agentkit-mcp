import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACT_LIMITS, EVENT_TYPES, RUN_STATES, SWARM_ERROR_CODES } from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, type ScriptStep } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { createRunBudget, UNBOUNDED_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { ControlToolInput, EventsInput, RunInput, StatusInput } from '../../src/modules/swarm/schemas.js';
import { SWARM_TOOL_SCOPES } from '../../src/modules/swarm/tools.js';
import { SWARM_RESPONSE_SCHEMAS } from '../../src/openapi/swarm-operations.js';
import { builtinSkillFiles } from '../../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../../src/skills/skill-provider.js';
import { SWARM_SKILL_FILES } from '../../src/skills/swarm-skill-files.js';
import { SWARM_FAILURE_CODES } from '../../src/swarm/failure.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { PreviewInput, StartInput } from '../../src/swarm/terms.js';
import { SKILL_COMPAT_TOOL_NAMES, scoreSkill, sha256Hex } from '../../src/tools/skill-compat-tools.js';
import { createGatewayHarness, KEYRING, payload } from '../gateway/gateway-harness.js';
import { connectClient, createTestApp, RESOURCE, rpc } from '../helpers.js';
import {
  agent,
  CONSOLE,
  code as codeOf,
  createSwarmHarness,
  FINISH,
  owner,
  SWARM_ON,
  task,
  value,
} from './swarm-harness.js';

const SKILL = 'skill://swarm/SKILL.md';
const TOOL_INPUTS: Record<string, z.ZodType> = {
  swarm_preview: PreviewInput,
  swarm_start: StartInput,
  swarm_status: StatusInput,
  swarm_events: EventsInput,
  swarm_result: RunInput,
  swarm_control: ControlToolInput,
};

const file = (path: string): string => {
  const text = SWARM_SKILL_FILES[`swarm/${path}`];
  if (text === undefined) throw new Error(`The skill has no ${path}`);
  return text;
};
/** The part of a file under one second-level heading. */
function section(path: string, heading: string): string {
  const found = file(path)
    .split(/^(?=## )/m)
    .find((part) => part.startsWith(`## ${heading}\n`));
  if (!found) throw new Error(`${path} has no heading ${heading}`);
  return found;
}
const code = (text: string) => [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1] as string);
const blocks = (text: string) => [...text.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((match) => match[1] as string);
/** The list item or table row of a text that starts with one code term. */
const entry = (text: string, term: string) =>
  text.split('\n').find((line) => line.startsWith(`- \`${term}\``) || line.startsWith(`| \`${term}\``)) ?? '';
const withoutBlocks = (text: string) => text.replace(/^```[\s\S]*?^```$/gm, '');
/** The code terms in the first column of the tables of a text. */
const firstColumn = (text: string) =>
  text.split('\n').flatMap((line) => (/^\| `(?!state` \|)/.test(line) ? code(line.split('|')[1] ?? '') : []));
/** The code terms that a list explains, before the colon of each item. */
const listed = (text: string) =>
  text.split('\n').flatMap((line) => (line.startsWith('- `') ? code(line.split(':')[0] ?? '') : []));

async function gatewayWithSwarm() {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => FINISH, now });
  const gateway = await createGatewayHarness(
    SWARM_ON,
    {},
    { extraModules: [createSwarmModule({ runtime: fake.runtime, now })] },
  );
  const finish = async () => {
    ahead += 3_000;
    await fake.settle();
  };
  return { ...gateway, finish };
}

/** Names of the properties of a JSON schema, and its enumerated values. */
function collect(schema: unknown, into: Set<string>): void {
  if (Array.isArray(schema)) {
    for (const item of schema) collect(item, into);
    return;
  }
  if (typeof schema !== 'object' || schema === null) return;
  const { properties, enum: values, const: constant, ...rest } = schema as Record<string, unknown>;
  for (const [name, child] of Object.entries((properties as Record<string, unknown>) ?? {})) {
    into.add(name);
    collect(child, into);
  }
  for (const value of [...((values as unknown[]) ?? []), constant]) if (typeof value === 'string') into.add(value);
  collect(Object.values(rest), into);
}

/** Everything the skill may name: what the tools really take, answer and refuse with. */
async function vocabulary(): Promise<Set<string>> {
  const gateway = await gatewayWithSwarm();
  const client = await gateway.mcp(await gateway.token('swarm:read swarm:run skills:read'));
  const { tools } = await client.listTools();
  const known = new Set<string>([
    'swarm',
    ...EVENT_TYPES,
    ...SWARM_FAILURE_CODES,
    ...Object.values(SWARM_TOOL_SCOPES),
    ...SKILL_COMPAT_TOOL_NAMES,
  ]);
  for (const tool of tools) {
    if (!tool.name.startsWith('swarm_') && tool.name !== 'server_info') continue;
    known.add(tool.name);
    collect([tool.inputSchema, tool.outputSchema], known);
  }
  for (const schema of Object.values(SWARM_RESPONSE_SCHEMAS)) collect(z.toJSONSchema(schema), known);
  return known;
}

/** What a text names that does not exist: code terms, and identifiers in running text. */
function unknownNames(text: string, known: ReadonlySet<string>): string[] {
  const prose = withoutBlocks(text);
  const named = code(prose).filter((term) => !/^skill:\/\/|^\/console\/swarm$|^swarm_\*$/.test(term));
  const loose = prose
    .replace(/`[^`\n]+`/g, '')
    .replace(/\]\([^)]+\)/g, ']')
    .match(/\b[a-z]+(?:_[a-z]+)+\b|\b[a-z]+[A-Z][A-Za-z]*\b/g);
  return [...named, ...(loose ?? [])].filter((term) => !known.has(term));
}

describe('Swarm skill content', () => {
  it('ships exactly the Markdown files of the skill', async () => {
    const root = fileURLToPath(new URL('../../src/skills/', import.meta.url));
    const walk = (path: string): string[] =>
      statSync(join(root, path)).isDirectory()
        ? readdirSync(join(root, path))
            .sort()
            .flatMap((name) => walk(`${path}/${name}`))
        : [path];
    const entries = walk('swarm').map(
      (path) => `  ${JSON.stringify(path)}: ${JSON.stringify(readFileSync(join(root, path), 'utf8'))},\n`,
    );
    const source = `// Generated from the Markdown files in ./swarm, because Workers cannot read files. Do not edit.
// Update: pnpm --filter @agentkit-mcp/core exec vitest run test/swarm/swarm-skill.test.ts -u
export const SWARM_SKILL_FILES: Readonly<Record<string, string>> = {
${entries.join('')}};
`;
    await expect(source).toMatchFileSnapshot(join(root, 'swarm-skill-files.ts'));
  });

  it('names only operations, fields, states and codes that exist', async () => {
    const known = await vocabulary();
    for (const [path, text] of Object.entries(SWARM_SKILL_FILES)) {
      expect(unknownNames(text, known), path).toEqual([]);
    }
    // The check itself notices each kind of invented name.
    expect(
      unknownNames('Call `swarm_download`, read `fileUrl` in `exploded`, then swarm_rerun or `run.done`.', known),
    ).toEqual(['swarm_download', 'fileUrl', 'exploded', 'run.done', 'swarm_rerun']);
  });

  it('explains every state of a run, and uses codes where they can occur', () => {
    expect(firstColumn(section('references/monitoring.md', 'States')).sort()).toEqual(
      ['starting', ...RUN_STATES].sort(),
    );
    const refusals = firstColumn(section('references/recovery.md', 'Refusals'));
    expect(refusals.length).toBeGreaterThan(8);
    expect(refusals.filter((term) => !(SWARM_FAILURE_CODES as readonly string[]).includes(term))).toEqual([]);
    const reasons = listed(section('references/recovery.md', 'Why a run failed'));
    expect(reasons.length).toBeGreaterThan(5);
    expect(reasons.filter((term) => !(SWARM_ERROR_CODES as readonly string[]).includes(term))).toEqual([]);
    const { properties } = z.toJSONSchema(SWARM_RESPONSE_SCHEMAS.SwarmQuote as z.ZodType);
    const blockedBy = new Set<string>();
    collect(properties?.blockedBy, blockedBy);
    expect(listed(section('references/planning.md', 'Preview')).sort()).toEqual([...blockedBy].sort());
  });

  it('shows only calls that the tools accept', () => {
    const calls = Object.values(SWARM_SKILL_FILES).flatMap((text) => blocks(text).map((block) => JSON.parse(block)));
    expect(calls.map((call) => call.name).sort()).toEqual([
      'swarm_control',
      'swarm_events',
      'swarm_preview',
      'swarm_start',
    ]);
    for (const { name, arguments: input } of calls) {
      expect(TOOL_INPUTS[name]?.safeParse(input).error, name).toBeUndefined();
    }
  });

  it('states the limits of this release and no other number', () => {
    const hours = (ms: number) => `${ms / 3_600_000} hours`;
    const usd = (micros: number) => `${micros / 1_000_000} USD`;
    const characters = (count: number) => `${count.toLocaleString('en-US')} characters`;
    const values = section('references/planning.md', 'Limits')
      .split('\n')
      .filter((line) => line.startsWith('| ') && !/^\| (Limit|-)/.test(line))
      .map((line) => line.split('|')[2]?.trim());
    expect(values).toEqual([
      `${SWARM_LIMITS.runningRunsPerOwner}`,
      `${SWARM_LIMITS.maxConcurrentWorkers}`,
      `${SWARM_LIMITS.maxAttempts}`,
      hours(SWARM_LIMITS.runCeilingMs),
      hours(SWARM_LIMITS.retentionMs),
      usd(SWARM_LIMITS.defaultCapMicros),
      usd(SWARM_LIMITS.maxCapMicros),
      `${SWARM_LIMITS.approvalTtlMs / 60_000} minutes`,
      `${SWARM_LIMITS.openApprovalsPerClient}`,
      characters(CONTRACT_LIMITS.goalChars),
      characters(CONTRACT_LIMITS.instructionChars),
      characters(CONTRACT_LIMITS.summaryChars),
    ]);
    const poll = `at least ${SWARM_LIMITS.pollIntervalMs / 1_000} seconds`;
    expect(file('SKILL.md')).toContain(poll);
    expect(file('references/monitoring.md')).toContain(poll);
    expect(file('SKILL.md')).toContain(`at most ${hours(SWARM_LIMITS.runCeilingMs)}`);
    expect(file('SKILL.md')).toContain(`about ${hours(SWARM_LIMITS.retentionMs)}`);
    // Work that was approved but never started is over by the next morning, and the person has to hear so.
    const comeBack = SWARM_LIMITS.approvalTtlMs / 60_000;
    expect(section('SKILL.md', 'Report')).toContain(`within ${comeBack} minutes`);
    const nothingFound = section('references/messages.md', 'Nothing found / Không thấy việc nào');
    expect(nothingFound).toContain(`within ${comeBack} minutes`);
    expect(nothingFound).toContain(`trong ${comeBack} phút`);
    // Every other number: the four above, 0 to read from the start, 1000000 micro-dollars, the notices and the epoch.
    const allowed = ['0', '15', '2', '24', '30', '1000000', '1', '50', '80', '95', '1970'];
    for (const [path, text] of Object.entries(SWARM_SKILL_FILES)) {
      const prose = withoutBlocks(text)
        .replace(/^\d+\. /gm, '')
        .replace(/^\|.*\|$/gm, '');
      const others = (prose.match(/\d+/g) ?? []).filter((number) => !allowed.includes(number));
      expect(others, path).toEqual([]);
    }
  });

  it('links only to files and headings it has, and reaches every file from the start', () => {
    const slug = (heading: string) =>
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N} -]/gu, '')
        .replaceAll(' ', '-');
    const reached = new Set(['SKILL.md']);
    for (const [key, text] of Object.entries(SWARM_SKILL_FILES)) {
      const from = key.slice('swarm/'.length);
      for (const [, target = '', anchor] of text.matchAll(/\]\(([^)#]*)(?:#([^)]+))?\)/g)) {
        const path = target === '' ? from : new URL(target, `https://skill.test/${from}`).pathname.slice(1);
        const headings = [...file(path).matchAll(/^#+ (.+)$/gm)].map((match) => slug(match[1] as string));
        if (anchor) expect(headings, `${from} to ${path}`).toContain(anchor);
        if (from === 'SKILL.md') reached.add(path);
      }
      for (const [, path = ''] of text.matchAll(/skill:\/\/swarm\/([\w./-]+\w)/g)) file(path);
    }
    expect([...reached].map((path) => `swarm/${path}`).sort()).toEqual(Object.keys(SWARM_SKILL_FILES).sort());
  });

  it('stays short, with the details in the references', () => {
    expect(file('SKILL.md').length / 4).toBeLessThan(1_900);
    for (const [path, text] of Object.entries(SWARM_SKILL_FILES)) expect(text.length / 4, path).toBeLessThan(2_000);
  });
});

describe('Swarm skill walkthrough', () => {
  it('sends the person to the page that approves, and says how to find a missing request', () => {
    const text = section('references/budget.md', 'Approval');
    expect(text).toContain('`/console/swarm`');
    expect(text).toContain('open **Swarm** in the console menu, signed in with the same account as in this app');
    expect(text).toContain('before `expiresAt`');
  });

  it('goes from the documented request to a result, by the documented steps', async () => {
    const s = await gatewayWithSwarm();
    const client = await s.mcp(await s.token('swarm:read swarm:run'));
    const owner = await s.token('swarm:read swarm:manage', 'user-1', CONSOLE);
    const call = async (name: string, input: Record<string, unknown> = {}) =>
      payload(await client.callTool({ name, arguments: input }));
    const start = JSON.parse(blocks(section('references/planning.md', 'Research'))[0] ?? '');

    // Looking first finds nothing and leaves nothing behind.
    expect((await call('swarm_status')).runs).toEqual([]);
    expect((await call(start.name, start.arguments)).status).toBe('approval_required');
    // Not in the list while it waits; repeating the call asks for nothing new and starts nothing.
    expect((await call('swarm_status')).runs).toEqual([]);
    expect((await call(start.name, start.arguments)).status).toBe('approval_required');
    const { approvals } = (await s.api('GET', '/swarm/approvals', owner)).json;
    expect(approvals).toHaveLength(1);
    await s.api('POST', `/swarm/approvals/${approvals[0].approvalId}/decision`, owner, { decision: 'approved' });
    // Approving alone starts nothing.
    expect((await call('swarm_status')).runs).toEqual([]);
    const { run } = await call(start.name, start.arguments);
    await s.finish();
    expect(await call('swarm_status', { runId: run.runId })).toMatchObject({ finished: true, state: 'completed' });
    // Repeating the start of a finished run returns it instead of running it again.
    expect(await call(start.name, start.arguments)).toMatchObject({ replayed: true, run: { runId: run.runId } });
    const events = await call('swarm_events', { runId: run.runId, after: 0 });
    expect(events.nextAfter).toBe(events.lastSeq);
    const result = await call('swarm_result', { runId: run.runId });
    expect(result).toMatchObject({ spendSettled: true, assignments: [{ summary: 'Three sources agree.' }] });
  });

  it('knows that a run of another app or sign-in blocks a start but cannot be followed from here', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const { runId } = await h.started();
    for (const other of [agent({ clientId: 'other-app' }), agent({ grantId: 'after-reconnecting' })]) {
      expect(value(await h.service.preview(other, task())).blockedBy).toBe('run_limit');
      expect(value(await h.service.list(other, { limit: 20, offset: 0 })).runs).toEqual([]);
      expect(codeOf(await h.service.control(other, runId, { action: 'cancel' }))).toBe('not_found');
    }
    for (const text of [
      entry(section('references/planning.md', 'Preview'), 'run_limit'),
      entry(section('references/recovery.md', 'Refusals'), 'run_limit'),
    ]) {
      expect(text).toContain('not in your list');
      expect(text).toContain('another app or sign-in');
      expect(text).toContain('in the console');
      expect(text).toContain(`at most ${SWARM_LIMITS.runCeilingMs / 3_600_000} hours`);
      // Not a promise: without an answer from the runtime the block lasts longer, as the next test shows.
      expect(text).toContain('normally at most');
      expect(text).toContain('A cancel can take some minutes');
      expect(text).toContain(
        `If it still blocks after those ${SWARM_LIMITS.runCeilingMs / 3_600_000} hours, or 30 minutes after a cancel`,
      );
      expect(text).toContain('whoever runs the gateway has to check the Swarm service');
    }
    // What it then tells the person to do works.
    value(await h.service.control(owner(), runId, { action: 'cancel' }));
    await h.later(60_000);
    expect(value(await h.service.status(owner(), runId)).state).toBe('cancelled');
    expect(value(await h.service.preview(agent({ clientId: 'other-app' }), task())).blockedBy).toBeNull();
  });

  it('may stay blocked for some minutes after a cancel, but not for the 30 minutes the skill names', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const { runId } = await h.started();
    const blockedBy = async () =>
      value(await h.service.preview(agent({ clientId: 'other-app' }), task('key-2'))).blockedBy;
    value(await h.service.control(owner(), runId, { action: 'cancel' }));
    await h.later(60_000);
    // Nobody reads the run, so the block waits for the scheduled pass, which runs every 15 minutes.
    expect(await blockedBy()).toBe('run_limit');
    for (let pass = 0; pass < 2; pass += 1) {
      await h.later(14 * 60_000);
      await h.service.maintain(createRunBudget(UNBOUNDED_RUN_BUDGET));
    }
    expect(await blockedBy()).toBeNull();
  });

  it('stays blocked past the working time while the runtime does not answer, also after a cancel', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const { runId } = await h.started();
    const blockedBy = async () =>
      value(await h.service.preview(agent({ clientId: 'other-app' }), task('key-2'))).blockedBy;
    h.link.state.down = 'before';
    value(await h.service.control(owner(), runId, { action: 'cancel' }));
    h.clock.now += SWARM_LIMITS.runCeilingMs + 60_000;
    value(await h.service.status(owner(), runId));
    expect(await blockedBy()).toBe('run_limit');
    // Once the service answers again, the stored cancel ends the run and the block.
    h.link.state.down = null;
    await h.later(60_000);
    value(await h.service.status(owner(), runId));
    expect(await blockedBy()).toBeNull();
  });

  it('cannot start approved work the next morning, and lists nothing for it', async () => {
    const h = await createSwarmHarness();
    await h.approved();
    h.clock.now += SWARM_LIMITS.approvalTtlMs;
    expect(value(await h.service.list(agent(), { limit: 20, offset: 0 })).runs).toEqual([]);
    expect(codeOf(await h.service.start(agent(), task(), 'mcp'))).toBe('approval_expired');
  });

  it.each([
    [
      'the emergency stop',
      async (h: Awaited<ReturnType<typeof createSwarmHarness>>) => {
        value(await h.service.stopAll(owner()));
        value(await h.service.liftStop(owner()));
      },
    ],
    [
      'revoking the app',
      async (h: Awaited<ReturnType<typeof createSwarmHarness>>) => {
        value(await h.service.revokeClient(owner(), agent().clientId));
      },
    ],
  ])('does not say that the person refused work that %s withdrew', async (_what, withdraw) => {
    const h = await createSwarmHarness();
    await h.approved();
    await withdraw(h);
    const answer = await h.service.start(agent(), task(), 'mcp');
    expect(codeOf(answer)).toBe('approval_denied');
    expect(answer.ok ? '' : answer.error.remediation).toContain('withdrawn');
    const text = entry(section('references/budget.md', 'Approval'), 'approval_denied');
    expect(text).toContain('withdrawn');
    expect(text).toContain('stopped');
    expect(text).toContain('revoked');
    // The way on, once the person still wants it: the same work under a new key.
    expect(codeOf(await h.service.start(agent(), task(), 'mcp'))).toBe('approval_denied');
    expect(value(await h.service.start(agent(), task('key-2'), 'mcp')).status).toBe('approval_required');
    expect(answer.ok ? '' : answer.error.remediation).toContain('ask again with a new idempotencyKey');
    expect(text).toContain('ask again with a new `idempotencyKey`');
    expect(section('SKILL.md', 'Rules')).toContain('unless the person wants to be asked again');
  });

  it('passes a correction on while the run waits, as the skill says', async () => {
    const waits: [string, ScriptStep][] = [
      ['paused', { do: 'hang' }],
      ['waiting_approval', { do: 'approval', requestId: 'r', action: 'Open the page' }],
      ['waiting_budget', { do: 'model', worstMicros: SWARM_LIMITS.maxCapMicros, actualMicros: 1 }],
    ];
    for (const [state, step] of waits) {
      const h = await createSwarmHarness([step, ...FINISH]);
      const { runId } = await h.started();
      await h.fake.settle();
      if (state === 'paused') value(await h.service.control(agent(), runId, { action: 'pause' }));
      await h.later();
      expect(value(await h.service.status(agent(), runId)).state).toBe(state);
      value(await h.service.control(agent(), runId, { action: 'steer', text: 'Prefer primary sources' }));
      await h.fake.settle();
      expect(h.fake.executor.steered, state).toHaveLength(1);
    }
    const text = entry(section('references/monitoring.md', 'Change a run'), 'steer');
    expect(text).toContain('while the run is not finished');
    expect(text).not.toContain('only while it works');
  });
});

const ON = { ...SWARM_ON, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING };
interface ListedSkill {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: { uri: string; digest: string }[];
}
/** `skills/list` as a host with native Skills over MCP sends it. */
async function listNative(settings: Record<string, string>): Promise<ListedSkill[]> {
  const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional', ...settings });
  const request = rpc('skills/list', {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
    },
  });
  const res = await fetchApp(RESOURCE, {
    ...request,
    headers: { ...request.headers, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'skills/list' },
  });
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text).result.skills;
}

describe('Swarm skill discovery', () => {
  it('is listed only while Swarm is on, and leaves the other skills as they are', async () => {
    const off = await listNative({ ...ON, SWARM_ENABLED: 'false' });
    const on = await listNative(ON);
    expect(off.map((skill) => skill.uri)).not.toContain(SKILL);
    expect(on.map((skill) => skill.uri)).toContain(SKILL);
    expect(on.filter((skill) => skill.uri !== SKILL)).toEqual(off);
  });

  it('reads the same bytes natively and through the tools, under the listed digest', async () => {
    const skill = (await listNative(ON)).find(({ uri }) => uri === SKILL);
    expect(skill?.resources).toHaveLength(Object.keys(SWARM_SKILL_FILES).length);
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional', ...ON });
    const client = await connectClient(fetchApp);
    for (const { uri, digest } of skill?.resources ?? []) {
      const native = (await client.readResource({ uri })).contents[0] as { text: string };
      const fallback = payload(await client.callTool({ name: 'skills_read', arguments: { uri } }));
      expect(native.text).toBe(SWARM_SKILL_FILES[uri.slice('skill://'.length)]);
      expect(fallback).toMatchObject({ text: native.text, digest });
      expect(digest).toBe(`sha256:${await sha256Hex(new TextEncoder().encode(native.text))}`);
    }
    await client.close();
  });

  it('hides its files and search results while Swarm is off', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const client = await connectClient(fetchApp);
    const found = payload(await client.callTool({ name: 'skills_search', arguments: { query: 'swarm run' } }));
    expect(found.results.map((skill: { name: string }) => skill.name)).not.toContain('swarm');
    expect((await client.callTool({ name: 'skills_read', arguments: { uri: SKILL } })).isError).toBe(true);
    await client.close();
  });

  it('has the same digests every time it is built', async () => {
    const build = async () =>
      (await createStaticSkillProvider(builtinSkillFiles({ swarmEnabled: true }))).list(undefined);
    expect(await build()).toEqual(await build());
  });

  it('keeps the listing within its budget', async () => {
    const tokens = (value: unknown) => JSON.stringify(value).length / 4;
    // What a host shows its model in every session, estimated as characters / 4.
    const shown = (await listNative(ON)).map(({ frontmatter: { name, description } }) => ({ name, description }));
    const swarm = shown.find(({ name }) => name === 'swarm');
    expect(tokens(shown)).toBeLessThan(500);
    expect(tokens(swarm)).toBeLessThan(170);
    expect(swarm?.description.length).toBeLessThanOrEqual(1_024);
  });

  /** Everything the skill quotes as something a person says. */
  const examples = [
    ...new Set(
      [file('SKILL.md'), section('references/messages.md', 'Started / Đã chạy')].flatMap((text) =>
        [...text.matchAll(/"([^"\n]+)"/g)].map((match) => match[1] as string),
      ),
    ),
  ];
  // Said about a run that this chat already follows: found, but its words fit a checklist as well.
  const inContext = ['also check prices'];

  it('is found for every example that it gives itself', async () => {
    expect(examples.length).toBeGreaterThan(10);
    expect(examples).toEqual(expect.arrayContaining(inContext));
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional', ...ON });
    const client = await connectClient(fetchApp);
    for (const query of examples) {
      const { results } = payload(await client.callTool({ name: 'skills_search', arguments: { query } }));
      expect(
        results.map((skill: { name: string }) => skill.name),
        query,
      ).toContain('swarm');
      if (inContext.includes(query)) continue;
      expect(results[0].name, query).toBe('swarm');
      expect(results[0].score, query).toBeGreaterThan(results[1]?.score ?? 0);
    }
    await client.close();
  });

  it('matches a word of two letters only as a whole word', async () => {
    const [entry] = await (
      await createStaticSkillProvider({
        'x/SKILL.md': '---\nname: x\ndescription: This list explains the main title.\n---\n# X\n',
      })
    ).list(undefined);
    if (!entry) throw new Error('Expected one skill');
    expect(scoreSkill(entry, 'is it in')).toBe(0);
    expect(scoreSkill(entry, 'list titles title')).toBe(2);
  });

  it('ignores stop words in both languages, unless the query has nothing else', async () => {
    const [entry] = await (
      await createStaticSkillProvider({
        'x/SKILL.md': '---\nname: x\ndescription: How the report is made. Báo cáo của nhóm là gì.\n---\n# X\n',
      })
    ).list(undefined);
    if (!entry) throw new Error('Expected one skill');
    expect(scoreSkill(entry, 'how is the report')).toBe(1);
    expect(scoreSkill(entry, 'how is the weather')).toBe(0);
    expect(scoreSkill(entry, 'nhóm của tôi')).toBe(1);
    expect(scoreSkill(entry, 'nhom cua toi')).toBe(1);
    expect(scoreSkill(entry, 'how is the')).toBe(3);
    expect(scoreSkill(entry, 'của là')).toBe(2);
  });

  it('finds a skill by its name, also when the name is or has a stop word', async () => {
    const entries = await (
      await createStaticSkillProvider({
        'go/SKILL.md': '---\nname: go\ndescription: Write Go services and tests.\n---\n# Go\n',
        'go-release/SKILL.md': '---\nname: go-release\ndescription: Ship a binary.\n---\n# Go release\n',
        'python/SKILL.md': '---\nname: python\ndescription: Write Python services and tests.\n---\n# Python\n',
      })
    ).list(undefined);
    const scores = (query: string) =>
      Object.fromEntries(entries.map((entry) => [entry.frontmatter.name, scoreSkill(entry, query)]));
    expect(scores('go api')).toEqual({ go: 6, 'go-release': 3, python: 0 });
    expect(scores('learn go')).toEqual({ go: 6, 'go-release': 3, python: 0 });
    expect(scores('go tests')).toEqual({ go: 7, 'go-release': 3, python: 1 });
    // Every other stop word still counts for nothing.
    expect(scores('how is the weather')).toEqual({ go: 0, 'go-release': 0, python: 0 });
  });

  it('finds a skill by a short word that begins or ends a word of its name', async () => {
    const entries = await (
      await createStaticSkillProvider({
        'golang-patterns/SKILL.md': '---\nname: golang-patterns\ndescription: Idiomatic Go code.\n---\n# Go\n',
        'mongodb-admin/SKILL.md': '---\nname: mongodb-admin\ndescription: Run a document store.\n---\n# Admin\n',
      })
    ).list(undefined);
    const scores = (query: string) =>
      Object.fromEntries(entries.map((entry) => [entry.frontmatter.name, scoreSkill(entry, query, true)]));
    expect(scores('go concurrency')).toEqual({ 'golang-patterns': 1, 'mongodb-admin': 0 });
    expect(scores('db')).toEqual({ 'golang-patterns': 0, 'mongodb-admin': 3 });
  });

  it.each([
    'xong chưa?',
    'việc xong chưa',
    'cancel it',
    "what happened with yesterday's work?",
    'việc hôm qua thế nào rồi?',
    'viec hom qua the nao roi',
    'research three competitors overnight',
    'tối nay nghiên cứu giúp tôi ba đối thủ, chạy qua đêm nhé',
    'run this in the background while I am away',
    'giao việc này chạy nền giúp tôi',
    'is the run finished? show me the progress',
    'xem tiến độ công việc',
    'how much did the run cost',
    'chi phí đến giờ là bao nhiêu?',
    'pause the run',
    'tạm dừng việc đang chạy',
    'cancel the run',
    'hủy việc đó đi',
    'retry the failed run',
    'chạy lại việc hôm qua',
    'cho tôi xem kết quả',
  ])('comes first in skills_search for "%s"', async (query) => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional', ...ON });
    const client = await connectClient(fetchApp);
    const { results } = payload(await client.callTool({ name: 'skills_search', arguments: { query } }));
    expect(results[0]?.name).toBe('swarm');
    expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0);
    await client.close();
  });

  it('does not come first for requests that belong to another skill', async () => {
    const entries = await (await createStaticSkillProvider(builtinSkillFiles({ swarmEnabled: true }))).list(undefined);
    const best = (query: string) =>
      entries
        .map((entry) => ({ name: entry.frontmatter.name, score: scoreSkill(entry, query) }))
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))[0]?.name;
    expect(best('write a commit message')).toBe('conventional-commits');
    expect(best('how do I connect to this gateway')).toBe('agentkit-mcp-getting-started');
    expect(best('store an api token safely')).toBe('secure-secret-handling');
    expect(best('release checklist')).toBe('release-checklist');
    expect(best('review my mcp tool')).toBe('mcp-tool-design');
    expect(best('how do I install the gateway')).toBe('agentkit-mcp-getting-started');
    expect(best('how do I roll back the release')).toBe('release-checklist');
    // "sign" is also part of "design", so another skill leads here; Swarm must not show up at all.
    const signIn = entries.filter((entry) => scoreSkill(entry, 'how do I sign in to the gateway') > 0);
    expect(signIn.map((entry) => entry.frontmatter.name)).toContain('agentkit-mcp-getting-started');
    expect(signIn.map((entry) => entry.frontmatter.name)).not.toContain('swarm');
  });
});

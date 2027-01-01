import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACT_LIMITS, EVENT_TYPES, RUN_STATES, SWARM_ERROR_CODES, swarmError } from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, MemoryArtifactStore, MemoryRunFiles, type ScriptStep } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { findArtifactsForPrincipal } from '../../src/artifacts/artifact-store.js';
import { createR2ArtifactStorage } from '../../src/artifacts/storage.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { jobPrincipal } from '../../src/modules/gateway/catalog-refresh-jobs.js';
import { RerankRouteInput } from '../../src/modules/gateway/decision-service.js';
import { createRunBudget, UNBOUNDED_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { ControlToolInput, EventsInput, RunInput, StatusInput } from '../../src/modules/swarm/schemas.js';
import { SWARM_TOOL_SCOPES } from '../../src/modules/swarm/tools.js';
import { SWARM_RESPONSE_SCHEMAS } from '../../src/openapi/swarm-operations.js';
import { builtinSkillFiles } from '../../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../../src/skills/skill-provider.js';
import { SWARM_SKILL_FILES } from '../../src/skills/swarm-skill-files.js';
import { PROBLEM_CODES, SWARM_FAILURE_CODES } from '../../src/swarm/failure.js';
import { DEFAULT_RETENTION, SWARM_LIMITS } from '../../src/swarm/limits.js';
import { inputsFor, PreviewInput, StartInput } from '../../src/swarm/terms.js';
import type { WireTask } from '../../src/tasks/mcp-tasks.js';
import { CALL_TOOL, SEARCH_TOOL } from '../../src/tools/own-tools.js';
import { SKILL_COMPAT_TOOL_NAMES, scoreSkill, sha256Hex } from '../../src/tools/skill-compat-tools.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { createGatewayHarness, KEYRING, payload } from '../gateway/gateway-harness.js';
import { connectClient, createTestApp, RESOURCE, rpc } from '../helpers.js';
import { createGitHubFake } from './github-fake.js';
import {
  APPROVED_PRESET,
  agent,
  text as bytesOf,
  CONSOLE,
  code as codeOf,
  createFilesHarness,
  createSwarmHarness,
  FINISH,
  flaky,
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
/** The ready sentences under one heading about cancelling and deleting: English, then Vietnamese. */
const sentences = (heading: string) =>
  section('references/deletion.md', heading)
    .split('\n')
    .filter((line) => line.startsWith('> '));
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

const PATCH = { kind: 'patch', mediaType: 'text/x-diff', content: bytesOf('+ one line\n') } as const;

/** With `files`, a gateway that stores files over a runtime that moves them, whose runs hand over a patch. */
async function gatewayWithSwarm({ files = false } = {}) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const outputs = new MemoryArtifactStore();
  const artifact = await outputs.put({ runId: 'sample', assignmentId: 'main' }, PATCH);
  const script: ScriptStep[] = files ? [{ do: 'artifact', artifact }, ...FINISH] : [...FINISH];
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => script, now });
  if (files) {
    Object.defineProperty(fake.runtime, 'files', {
      value: new MemoryRunFiles({ runtime: fake.runtime, outputs, now }),
    });
  }
  const { runtime } = flaky(fake.runtime);
  if (files) {
    const { submit } = runtime;
    runtime.submit = async (request) => {
      await outputs.put({ runId: request.runId, assignmentId: 'main' }, PATCH);
      return submit(request);
    };
  }
  // Every tool listed: the skill names tools an owner's listing holds only once used (ADR 0086).
  const env = { ...SWARM_ON, GATEWAY_LIST_ALL_TOOLS: 'true' };
  const gateway = await createGatewayHarness(
    files ? { ...env, ARTIFACTS_ENABLED: 'true', MCP_FILE_TRANSFER_ENABLED: 'true' } : env,
    {},
    {
      extraModules: [createSwarmModule({ runtime, now, preset: APPROVED_PRESET })],
      ...(files ? { artifactStorage: createR2ArtifactStorage(memoryR2Bucket().bucket) } : {}),
    },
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
  const toolsOf = async (files: boolean, scope: string) => {
    const gateway = await gatewayWithSwarm({ files });
    return (await (await gateway.mcp(await gateway.token(scope))).listTools()).tools;
  };
  // Two lists, because a long one leaves the output schemas out.
  const tools = [
    ...(await toolsOf(false, 'swarm:read swarm:run skills:read')),
    ...(await toolsOf(true, 'mcp:discover mcp:invoke')),
  ];
  const known = new Set<string>([
    'swarm',
    // A negotiated Tasks reply is part of the MCP extension, outside the REST and receipt schemas.
    'statusMessage' satisfies keyof WireTask,
    ...EVENT_TYPES,
    ...SWARM_FAILURE_CODES,
    ...PROBLEM_CODES,
    'problems',
    'correctedCall',
    ...Object.values(SWARM_TOOL_SCOPES),
    SCOPES.mcpDiscover,
    SCOPES.mcpInvoke,
    SCOPES.skillsRead,
    ...SKILL_COMPAT_TOOL_NAMES,
    // How an agent reaches a tool its listing leaves out.
    SEARCH_TOOL,
    CALL_TOOL,
  ]);
  for (const tool of tools) {
    if (!/^(swarm|artifact)_|^server_info$|^decisions_route$/.test(tool.name)) continue;
    known.add(tool.name);
    collect([tool.inputSchema, tool.outputSchema], known);
  }
  // With GitHub connections, a repository is named in another form.
  collect(z.toJSONSchema(inputsFor(true).preview), known);
  // With their flags on, a run also takes skills and connected tools.
  collect(z.toJSONSchema(inputsFor(true, true, true).preview), known);
  // The optional Decision Layer rerank field exists only when the gateway offers it.
  collect(z.toJSONSchema(RerankRouteInput), known);
  for (const schema of Object.values(SWARM_RESPONSE_SCHEMAS)) collect(z.toJSONSchema(schema), known);
  return known;
}

/** What a text names that does not exist: code terms, and identifiers in running text. */
function unknownNames(text: string, known: ReadonlySet<string>): string[] {
  // A path into an answer is known when it starts at an object of an answer and each of its parts is known.
  const isPath = (term: string) =>
    /^(content|terms|limits|repository)\.[A-Za-z]+$/.test(term) && term.split('.').every((part) => known.has(part));
  const prose = withoutBlocks(text);
  const named = code(prose).filter((term) => !/^skill:\/\/|^\/console\/swarm$|^(swarm|artifact)_\*$/.test(term));
  const loose = prose
    .replace(/`[^`\n]+`/g, '')
    .replace(/\]\([^)]+\)/g, ']')
    .match(/\b[a-z]+(?:_[a-z]+)+\b|\b[a-z]+[A-Z][A-Za-z]*\b/g);
  return [...named, ...(loose ?? [])].filter((term) => !known.has(term) && !isPath(term));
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
    expect(refusals).toEqual(
      expect.arrayContaining([
        'files_unavailable',
        'file_not_usable',
        'file_holds_secret',
        'content_deleted',
        'access_revoked',
      ]),
    );
    const reasons = listed(section('references/recovery.md', 'Why a run failed'));
    expect(reasons.length).toBeGreaterThan(5);
    expect(reasons.filter((term) => !(SWARM_ERROR_CODES as readonly string[]).includes(term))).toEqual([]);
    const { properties } = z.toJSONSchema(SWARM_RESPONSE_SCHEMAS.SwarmQuote as z.ZodType);
    const blockedBy = new Set<string>();
    collect(properties?.blockedBy, blockedBy);
    expect(listed(section('references/planning.md', 'Preview')).sort()).toEqual([...blockedBy].sort());
  });

  it('explains every state of a file and of the content of a run', () => {
    const { properties } = z.toJSONSchema(SWARM_RESPONSE_SCHEMAS.SwarmRunResult as z.ZodType) as {
      properties: Record<string, { items?: unknown; properties?: unknown }>;
    };
    const states = (schema: unknown) => {
      const found = new Set<string>();
      collect((schema as { properties: { state: unknown } }).properties.state, found);
      return [...found].sort();
    };
    const files = states(properties.files?.items);
    const content = states(properties.content);
    expect([files.length, content.length]).toEqual([6, 5]);
    expect(firstColumn(section('references/files.md', 'Fetch files')).sort()).toEqual(files);
    expect(firstColumn(section('references/files.md', 'How long it stays')).sort()).toEqual(content);
  });

  it('has every ready sentence in English and in Vietnamese with its diacritics', () => {
    const vietnamese = /[ăâđêôơưạảấầẩậắằặẹẻếềểệỉịọỏốồổộớờởợụủứừửựỳỹ]/i;
    const parts = ['references/messages.md', 'references/deletion.md', 'references/several-issues.md'].flatMap((path) =>
      file(path)
        .split(/^(?=## )/m)
        .slice(1)
        .filter((part) => path === 'references/messages.md' || part.includes('\n> ')),
    );
    expect(parts.length).toBeGreaterThan(19);
    for (const part of parts) {
      const [heading = '', ...rest] = part.split('\n');
      expect(heading).toMatch(/^## [^/]+ \/ [^/]+$/);
      const sentences = rest.filter((line) => line.startsWith('> '));
      expect(sentences.length, heading).toBeGreaterThan(0);
      expect(
        sentences.map((sentence) => vietnamese.test(sentence)),
        heading,
      ).toEqual(sentences.map((_, index) => index % 2 === 1));
      expect(sentences.length % 2, heading).toBe(0);
    }
  });

  it('shows only calls that the tools accept', () => {
    const calls = Object.values(SWARM_SKILL_FILES).flatMap((text) => blocks(text).map((block) => JSON.parse(block)));
    expect(calls.map((call) => call.name).sort()).toEqual([
      'swarm_control',
      'swarm_events',
      'swarm_preview',
      'swarm_preview',
      'swarm_preview',
      'swarm_preview',
      'swarm_start',
    ]);
    const byName = calls.filter((call) => call.arguments.repository && !call.arguments.repository.repositoryId);
    expect(byName).toHaveLength(3);
    for (const call of calls) {
      const { name, arguments: input } = call;
      const accepts = byName.includes(call) ? inputsFor(true).preview : TOOL_INPUTS[name];
      expect(accepts?.safeParse(input).error, name).toBeUndefined();
    }
  });

  it('states the limits of this release and no other number', () => {
    const hours = (ms: number) => `${ms / 3_600_000} hours`;
    const usd = (micros: number) => `${micros / 1_000_000} USD`;
    const mebibytes = (bytes: number) => `${bytes / 1_048_576} MiB`;
    const characters = (count: number) => `${count.toLocaleString('en-US')} characters`;
    const values = section('references/planning.md', 'Limits')
      .split('\n')
      .filter((line) => line.startsWith('| ') && !/^\| (Limit|-)/.test(line))
      .map((line) => line.split('|')[2]?.trim());
    expect(values).toEqual([
      `${SWARM_LIMITS.runningRunsPerOwner}`,
      `${SWARM_LIMITS.maxConcurrentWorkers}`,
      `${SWARM_LIMITS.team.workers}`,
      `${SWARM_LIMITS.team.issues}`,
      `${SWARM_LIMITS.maxAttempts}`,
      hours(SWARM_LIMITS.runCeilingMs),
      hours(SWARM_LIMITS.team.runMs),
      hours(SWARM_LIMITS.retentionMs),
      usd(SWARM_LIMITS.defaultCapMicros),
      `${SWARM_LIMITS.approvalTtlMs / 60_000} minutes`,
      `${SWARM_LIMITS.openApprovalsPerClient}`,
      characters(CONTRACT_LIMITS.goalChars),
      characters(CONTRACT_LIMITS.instructionChars),
      characters(CONTRACT_LIMITS.summaryChars),
      `${CONTRACT_LIMITS.inputs}`,
      mebibytes(CONTRACT_LIMITS.inputBytes),
      mebibytes(CONTRACT_LIMITS.inputTotalBytes),
      `${CONTRACT_LIMITS.skills}`,
      `${CONTRACT_LIMITS.tools}`,
      `${SWARM_LIMITS.filesPerRun}`,
      mebibytes(CONTRACT_LIMITS.outputBytes),
      mebibytes(SWARM_LIMITS.fileBytesPerRun),
    ]);
    const poll = `at least ${SWARM_LIMITS.pollIntervalMs / 1_000} seconds`;
    expect(file('SKILL.md')).toContain(poll);
    expect(file('references/monitoring.md')).toContain(poll);
    expect(file('SKILL.md')).toContain(`at most ${hours(SWARM_LIMITS.runCeilingMs)}`);
    expect(file('SKILL.md')).toContain(
      `Teams get ${hours(SWARM_LIMITS.team.runMs)} by default or ${SWARM_LIMITS.g2.teamRunMs / 3_600_000} on staging if enabled.`,
    );
    expect(section('references/planning.md', 'Limits')).toContain(`or ${SWARM_LIMITS.filesPerAgent} for each agent`);
    // The operator sets how long content stays, so the skill reads the time and never names one.
    expect(section('SKILL.md', 'What it can do today')).toContain('until the time in `content.availableUntil`');
    expect(section('references/files.md', 'How long it stays')).toContain('Never say one from memory');
    for (const [path, text] of Object.entries(SWARM_SKILL_FILES)) {
      expect(text.replace(/^\|.*\|$/gm, ''), path).not.toMatch(
        /about a day|\b(one|an|a single) hour\b|một (giờ|ngày)/i,
      );
    }
    // Work that was approved but never started is over by the next morning, and the person has to hear so.
    const comeBack = SWARM_LIMITS.approvalTtlMs / 60_000;
    expect(section('SKILL.md', 'Report')).toContain(`within ${comeBack} minutes`);
    const nothingFound = section('references/messages.md', 'Nothing found / Không thấy việc nào');
    expect(nothingFound).toContain(`within ${comeBack} minutes`);
    expect(nothingFound).toContain(`trong ${comeBack} phút`);
    const smallest = `at least ${SWARM_LIMITS.smallestTokenLimit.toLocaleString('en-US')}`;
    expect(section('references/budget.md', 'Tokens and tool calls')).toContain(smallest);
    // Every other number: the four above, 0 to read from the start, 1000000 micro-dollars, the notices and the epoch. UTF-8 is a name.
    const allowed = [
      '0',
      '15',
      '2',
      '8',
      String(SWARM_LIMITS.g2.teamRunMs / 3_600_000),
      '30',
      '1000000',
      '1',
      '50',
      '80',
      '95',
      '1970',
    ];
    for (const [path, text] of Object.entries(SWARM_SKILL_FILES)) {
      const prose = withoutBlocks(text)
        .replaceAll('UTF-8', '')
        .replaceAll(smallest, '')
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

  it('starts the documented request at once and tells its limit and how to end it', async () => {
    const s = await gatewayWithSwarm();
    const client = await s.mcp(await s.token('swarm:read swarm:run'));
    const start = JSON.parse(blocks(section('references/planning.md', 'Research'))[0] ?? '');
    const started = payload(await client.callTool({ name: start.name, arguments: start.arguments }));
    expect(started).toMatchObject({ status: 'started', message: expect.stringContaining('To end it') });
    expect(started.message).toContain('no spending limit');
    expect(section('SKILL.md', 'Start')).toContain('On `started`, tell them `message`');
    // The private-run notice comes first, because nothing else holds the start back.
    expect(section('SKILL.md', 'Start')).toContain('say before you start it [what gets deleted and how soon]');
  });

  it('previews and starts the authorized ten-issue example under a single 20 USD limit', async () => {
    const path = 'references/several-issues.md';
    const example = JSON.parse(blocks(section(path, 'Ten issues with one limit'))[0] ?? '');
    expect(example.name).toBe('swarm_preview');
    const inputs = inputsFor(true);
    const preview = inputs.preview.parse(example.arguments);
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const github = createGitHubFake();
    const issues = Array.from({ length: 10 }, (_, i) => i + 1);
    for (const issue of issues) {
      github.app.issues.set(issue, { title: `Issue ${issue}`, body: 'Fix this.', truncated: false });
    }
    const service = h.serviceOver(
      h.db,
      APPROVED_PRESET,
      { connector: github.connector, origin: 'https://gw.test' },
      undefined,
      10,
    );
    const { url } = value(await service.connectGitHub(owner()));
    value(await service.completeGitHub(owner(), github.signIn(url, 101)));
    const quote = value(await service.preview(agent(), preview));
    expect(quote).toMatchObject({ blockedBy: null, approvalRequired: false, terms: { capMicros: 20_000_000 } });
    expect(quote.terms.tasks?.map(({ issue }) => issue)).toEqual(issues);
    expect(h.link.state.submitted).toHaveLength(0);
    const start = inputs.start.parse({ ...preview, idempotencyKey: 'ten-issues' });
    expect(value(await service.start(agent(), start, 'mcp')).status).toBe('started');
    expect(h.link.state.submitted).toHaveLength(1);
    expect(h.link.state.submitted[0]?.budget.capMicros).toBe(20_000_000);
    const messages = section(path, 'What to say / Nói gì với người dùng')
      .split('\n')
      .filter((line) => line.startsWith('> '));
    // The first pair announces an authorized start. Only the next pair asks about conflicting requirements.
    expect(messages.slice(0, 4).map((text) => text.includes('?'))).toEqual([false, false, true, true]);
  });

  it('keeps draft publication conditional and explains incomplete work without a continuation call', () => {
    const path = 'references/several-issues.md';
    expect(file(path)).toContain('`repo.publish_draft`');
    const handover = section(path, 'Go on with what is left');
    expect(handover).toContain('Even when `continueCall` is null');
    expect(handover).toContain('`next` in `tasks`');
    expect(handover).toContain('new read grants');
    expect(section('references/recovery.md', 'Run it again')).toContain('fresh preview and new grants');
  });

  it('leaves raising a limit to the person', async () => {
    const text = section('references/budget.md', 'Limits');
    expect(text).toContain('To raise or remove one, give the person `settingsUrl`. You cannot do it');
    expect(text).toContain('only when the person asks');
    const h = await createSwarmHarness();
    value(await h.service.lowerLimits(agent(), { perDayMicros: 2_000_000 }));
    expect(codeOf(await h.service.lowerLimits(agent(), { perDayMicros: 3_000_000 }))).toBe('limit_not_lowered');
    const refusal = entry(section('references/recovery.md', 'Refusals'), 'limit_not_lowered');
    expect(refusal).toContain('only they can');
    expect(refusal).toContain('Without a link');
  });

  it('goes from the documented request to a result past a limit, by the documented steps', async () => {
    const s = await gatewayWithSwarm();
    const client = await s.mcp(await s.token('swarm:read swarm:run'));
    const owner = await s.token('swarm:read swarm:manage', 'user-1', CONSOLE);
    const call = async (name: string, input: Record<string, unknown> = {}) =>
      payload(await client.callTool({ name, arguments: input }));
    const start = JSON.parse(blocks(section('references/planning.md', 'Research'))[0] ?? '');

    await s.api('POST', '/swarm/limits/lower', owner, { perDayMicros: 1_000_000 });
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

  it('attaches a file, fetches the patch and deletes both only on request, by the documented steps', async () => {
    const s = await gatewayWithSwarm({ files: true });
    const client = await s.mcp(await s.token('mcp:discover mcp:invoke swarm:read swarm:run'));
    const answer = async (name: string, input: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: input });
    const call = async (name: string, input: Record<string, unknown> = {}) => payload(await answer(name, input));
    const attach = section('references/files.md', 'Attach files');
    const { tools } = await client.listTools();
    for (const name of ['artifact_create_upload', 'artifact_finalize', 'artifact_upload', 'artifact_pull']) {
      expect(
        tools.map((tool) => tool.name),
        name,
      ).toContain(name);
      expect(attach).toContain(`\`${name}\``);
    }
    const upload = async (filename: string, mimeType: string, content: Uint8Array<ArrayBuffer>) => {
      const reserved = await call('artifact_create_upload', { filename, mimeType, size: content.byteLength });
      const { url, headers } = reserved.upload;
      await s.fetchApp(url, { method: 'PUT', headers, body: content });
      return (await call('artifact_finalize', { artifactId: reserved.artifact.id })).artifact;
    };

    const data = await upload('prices.csv', 'text/csv', bytesOf('tool,price\n'));
    expect(data.status).toBe('ready');
    // Office files are ZIP archives inside.
    const office = await upload('prices.xlsx', 'application/octet-stream', Uint8Array.from([0x50, 0x4b, 3, 4, 20, 0]));
    expect(office.status).toBe('quarantined');
    expect(attach).toContain('Word and Excel files count as archives');
    const refused = payload(await answer('swarm_preview', { goal: 'Compare', files: [office.id] }));
    expect(refused.error.code).toBe('file_not_usable');
    // The value is built here, so that no source holds one.
    const leaky = await upload(
      'notes.txt',
      'text/plain',
      bytesOf(`key ${['ghp', 'A1b2C3d4'.repeat(5).slice(0, 36)].join('_')}`),
    );
    const withLeak = { goal: 'Compare', files: [leaky.id] };
    expect(payload(await answer('swarm_preview', withLeak)).error.code).toBe('file_holds_secret');
    expect(payload(await answer('swarm_start', { ...withLeak, idempotencyKey: 'leak' })).error.code).toBe(
      'file_holds_secret',
    );
    expect(attach).toContain('`swarm_preview` and `swarm_start` refuse these with `file_holds_secret`');

    const work = { goal: 'Compare the prices', files: [data.id] };
    const quote = await call('swarm_preview', work);
    expect(quote.terms.files).toMatchObject([{ name: 'prices.csv' }]);
    expect(quote.dataHandling).toMatchObject({ privacy: 'standard', notes: expect.any(Array) });
    const start = { ...work, idempotencyKey: 'prices' };
    const { runId } = (await call('swarm_start', start)).run;
    const early = await answer('swarm_control', { runId, action: 'purge' });
    expect([early.isError, payload(early).error.code]).toEqual([true, 'not_finished']);

    await s.finish();
    let result = await call('swarm_result', { runId });
    for (let looks = 0; looks < 5 && result.content.state === 'collecting'; looks += 1) {
      result = await call('swarm_result', { runId });
    }
    expect(result.content).toMatchObject({ state: 'available', availableUntil: expect.any(Number) });
    const [input, patch] = ['input', 'output'].map((direction) =>
      result.files.find((one: { direction: string }) => one.direction === direction),
    );
    expect(input).toMatchObject({ artifactId: data.id, state: 'ready', name: 'prices.csv' });
    expect(patch).toMatchObject({ kind: 'patch', state: 'ready', expiresAt: expect.any(Number) });
    const { download } = await call('artifact_get', { artifactId: patch.artifactId, includeDownload: true });
    expect(await (await s.fetchApp(download.url, { headers: download.headers })).text()).toBe('+ one line\n');
    // A person who only opens the address gets nothing.
    expect((await s.fetchApp(download.url)).status).toBe(401);
    expect(section('references/files.md', 'Fetch files')).toContain('does not open in a browser without that header');
    expect(section('references/files.md', 'Fetch files')).toContain('share only `filesUrl`');

    // After the deletion the run no longer tells how long the upload stays, so the skill has it noted before.
    const kept = (await call('artifact_get', { artifactId: data.id })).artifact.expiresAt;
    expect(Date.parse(kept)).toBeGreaterThan(Date.now());
    expect(input.expiresAt).toBe(Date.parse(kept));

    const { content } = await call('swarm_control', { runId, action: 'purge' });
    expect(['deleting', 'deleted']).toContain(content.state);
    expect((await s.fetchApp(download.url, { headers: download.headers })).status).toBe(401);
    expect((await answer('artifact_get', { artifactId: patch.artifactId })).isError).toBe(true);
    const after = await call('swarm_result', { runId });
    expect(after).toMatchObject({ state: 'completed', assignments: [], spend: { chargedMicros: expect.any(Number) } });
    expect(after.files.find((one: { direction: string }) => one.direction === 'output').state).toBe('deleted');
    expect(payload(await answer('swarm_events', { runId })).error.code).toBe('content_deleted');
    const listed = (await call('swarm_status')).runs.find((one: { runId: string }) => one.runId === runId);
    expect(listed.goal).not.toContain('prices');
    // The upload of a standard run is the person's own and stays until its time is over.
    // The run itself says otherwise, and no longer names it.
    expect(after.files.find((one: { direction: string }) => one.direction === 'input')).toMatchObject({
      state: 'deleted',
      artifactId: null,
      expiresAt: null,
    });
    const survivor = await call('artifact_get', { artifactId: data.id, includeDownload: true });
    expect(survivor.artifact).toMatchObject({ status: 'ready', expiresAt: kept });
    const { url, headers } = survivor.download;
    expect(await (await s.fetchApp(url, { headers })).text()).toBe('tool,price\n');
    const uploads = (await call('artifact_list')).artifacts.map(({ id }: { id: string }) => id);
    expect(uploads).toContain(data.id);
    // So whoever asks for the deletion hears about it before and after, in both languages.
    const [before, afterwards] = [
      sentences('Before deleting / Trước khi xóa'),
      sentences('Deleted now / Vừa xóa xong'),
    ];
    expect([before[0], before[1]]).toEqual([
      expect.stringContaining('[What happens to the attached files.]'),
      expect.stringContaining('[Tệp đính kèm sẽ ra sao.]'),
    ]);
    expect([afterwards[0], afterwards[1]]).toEqual([
      expect.stringContaining('[Which attached files are still here, and until when.]'),
      expect.stringContaining('[Tệp đính kèm nào còn ở đây, đến khi nào.]'),
    ]);
    expect(sentences('Attached files stay / Tệp đính kèm còn lại')).toEqual([
      expect.stringMatching(/files you attached \(\[file names\]\).* stay here until \[time\]/),
      expect.stringMatching(/Tệp bạn đính kèm \(\[tên các tệp\]\).* còn ở đây đến \[giờ\]/),
    ]);
    const purge = section('references/deletion.md', 'Delete for good');
    expect(purge).toContain('**Files attached to a `standard` run are not deleted**');
    expect(purge).toContain('Look up the attached files first: call `artifact_get`');
    expect(purge).toContain('do not trust `swarm_result` after the deletion');
    expect(purge).toContain('find them with `artifact_list`');
    expect(section('references/files.md', 'Private runs')).toContain('each stays until its upload expires');
    expect(entry(section('SKILL.md', 'Change'), 'purge')).toContain('not the files attached to a `standard` run');
    expect(purge).toContain('It cannot be undone');
    expect(purge).toContain('Only when the person asks');
    expect(entry(section('SKILL.md', 'Change'), 'purge')).toContain('Only when the person asks');
  });

  it('tells before the start what a private run deletes, and that is what happens', async () => {
    const h = await createFilesHarness([PATCH]);
    const upload = await h.uploaded('own.csv', bytesOf('a,b\n'), 'text/csv');
    const work = task('key-1', { privacy: 'private', files: [upload] });
    const { dataHandling } = value(await h.service.preview(agent(), work));
    expect(dataHandling.notes.join(' ')).toContain('attached files included');
    expect(dataHandling.sharedWith.length).toBeGreaterThan(0);
    const notice = section('references/files.md', 'Private runs');
    for (const fact of [
      'Before you start the run',
      'only a short time to take the results out',
      '**including the files they attached**',
      'A cancelled private run is deleted at once and keeps no results',
      '`sharedWith` lists who sees the content',
      'The time starts when the run ends, not when the person looks',
    ]) {
      expect(notice).toContain(fact);
    }
    const said = section('references/messages.md', 'Before a private run / Trước khi chạy riêng tư');
    for (const fact of [
      'Before I start',
      'including the files you attached',
      'If it is cancelled, everything is deleted at once',
      'Trước khi tôi cho chạy',
      'kể cả tệp bạn đính kèm',
      'Nếu hủy giữa chừng, mọi thứ bị xóa ngay',
    ]) {
      expect(said).toContain(fact);
    }

    const runId = await h.started(work);
    // Nobody looks: the scheduled pass alone ends, stores and deletes it.
    for (let passes = 0; passes < 6; passes += 1) {
      await h.later(60_000);
      await h.maintain();
    }
    const during = value(await h.service.result(agent(), runId));
    expect(during).toMatchObject({ content: { state: 'available' }, assignments: [{ id: 'main' }] });
    // The events go first; the result is still there.
    expect(codeOf(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('content_deleted');
    expect(entry(section('references/recovery.md', 'Refusals'), 'content_deleted')).toContain(
      'still read `swarm_result`',
    );
    h.clock.now = during.content.availableUntil ?? 0;
    await h.maintain();
    const gone = value(await h.service.result(agent(), runId));
    expect(gone).toMatchObject({ state: 'completed', assignments: [] });
    expect(gone.files.map(({ state }) => state)).toEqual(['deleted', 'deleted']);
    // The bytes are gone as well, those of the person's own upload included.
    expect(h.objects.size).toBe(0);
  });

  it('keeps no results of a private run that was cancelled', async () => {
    const h = await createFilesHarness([PATCH], [{ do: 'hang' }]);
    const runId = await h.started(task('key-1', { privacy: 'private' }));
    await h.later();
    value(await h.service.control(agent(), runId, { action: 'cancel' }));
    for (let passes = 0; passes < 5; passes += 1) {
      await h.later(60_000);
      await h.maintain();
    }
    expect(value(await h.service.result(agent(), runId))).toMatchObject({
      state: 'cancelled',
      assignments: [],
      content: { state: 'deleted' },
    });
    expect(entry(section('references/monitoring.md', 'States'), 'cancelled')).toContain('a private run keeps nothing');
  });

  it('warns wherever it offers a cancel that a private run loses everything with it, since nothing shows it', async () => {
    const working = async (privacy: 'standard' | 'private') => {
      const h = await createFilesHarness([PATCH], [{ do: 'hang' }]);
      const upload = await h.uploaded('own.csv', bytesOf('a,b\n'), 'text/csv');
      const runId = await h.started(task('key-1', { privacy, files: [upload] }));
      await h.later();
      return { h, runId, upload };
    };
    const left = async ({ h, runId }: Awaited<ReturnType<typeof working>>) => {
      value(await h.service.control(agent(), runId, { action: 'cancel' }));
      for (let passes = 0; passes < 5; passes += 1) {
        await h.later(60_000);
        await h.maintain();
      }
      return h.objects.size;
    };
    const [open, secret] = [await working('standard'), await working('private')];
    // A client that did not start it here learns the same from both.
    const shape = async ({ h, runId, upload }: typeof open) => {
      const seen = [
        value(await h.service.status(agent(), runId)),
        value(await h.service.list(agent(), { limit: 20, offset: 0 })),
        value(await h.service.events(agent(), runId, { after: 0, limit: 100 })),
      ];
      return JSON.stringify(seen)
        .replaceAll(runId, 'run')
        .replaceAll(upload, 'upload')
        .replace(/"(jobId|attemptId)":"[^"]+"/g, '"$1":"random"');
    };
    expect(await shape(secret)).toBe(await shape(open));
    expect(await shape(secret)).not.toMatch(/privacy|private/);
    // The upload and the patch it had made so far stay after one cancel; nothing is left after the other.
    expect(secret.h.objects.size).toBe(1);
    expect(await left(secret)).toBe(0);
    expect(await left(open)).toBeGreaterThan(0);

    const cancel = entry(section('SKILL.md', 'Change'), 'cancel');
    expect(cancel).toContain('**Cancelling a private run deletes everything at once, attached files included**');
    expect(cancel).toContain('get a clear yes first');
    expect(cancel).toContain('No tool shows that a working run is private');
    for (const text of [
      cancel,
      section('references/budget.md', 'Over budget'),
      entry(section('references/planning.md', 'Preview'), 'run_limit'),
      entry(section('references/recovery.md', 'Refusals'), 'run_limit'),
    ]) {
      expect(text).toContain('deletion.md#cancel-a-run)');
    }
    for (const said of [
      section('references/messages.md', 'Over budget / Chạm giới hạn'),
      section('references/deletion.md', 'Before a cancel / Trước khi hủy'),
    ]) {
      expect(said).toMatch(
        /If this run is private, cancelling deletes everything here at once.* the files you attached/,
      );
      expect(said).toMatch(/Nếu đây là lượt chạy riêng tư, hủy là xóa ngay mọi thứ ở đây.* tệp bạn đính kèm/);
    }
  });

  it('finds out whether a finished run was private, or says that the attached files may go too', async () => {
    const finished = async (
      privacy: 'standard' | 'private',
      { deletes = true, filesMs = DEFAULT_RETENTION.filesMs } = {},
    ) => {
      const h = await createFilesHarness([PATCH], undefined, { retention: { ...DEFAULT_RETENTION, filesMs } });
      const upload = await h.uploaded('own.csv', bytesOf('a,b\n'), 'text/csv');
      // A runtime that cannot confirm a deletion yet leaves the client without its report.
      if (!deletes) {
        h.files.purge = async () => ({ ok: false, error: swarmError('runtime_unavailable', 'Not now') });
      }
      const runId = await h.started(task('key-1', { privacy, files: [upload] }));
      for (let looks = 0; looks < 6; looks += 1) {
        await h.later(60_000);
        await h.maintain();
      }
      const { content } = value(await h.service.result(agent(), runId));
      expect(content.state).toBe('available');
      const attached = async () =>
        (await findArtifactsForPrincipal(h.db, jobPrincipal(agent()), [upload], h.clock.now))[0]?.expiresAt ?? null;
      const events = codeOf(await h.service.events(agent(), runId, { after: 0, limit: 10 }));
      return { h, runId, content, events, attached };
    };
    /** What the skill has a client conclude that was never told. */
    const judged = async ({ content, events, attached }: Awaited<ReturnType<typeof finished>>) => {
      if (content.runtimeDeletion !== null || events === 'content_deleted') return 'private';
      return ((await attached()) ?? 0) > (content.availableUntil ?? Number.POSITIVE_INFINITY) ? 'standard' : 'unclear';
    };
    const secret = await finished('private');
    expect(secret.content.runtimeDeletion).not.toBeNull();
    expect(secret.events).toBe('content_deleted');
    expect(await judged(secret)).toBe('private');
    // Its upload has a time like any other, and is deleted long before that all the same.
    expect(await secret.attached()).toBeGreaterThan(secret.h.clock.now);
    value(await secret.h.service.control(agent(), secret.runId, { action: 'purge' }));
    expect(await secret.attached()).toBeNull();

    const silent = await finished('private', { deletes: false });
    expect(await judged(silent)).toBe('unclear');

    // The upload lasts longer than the results only where those are kept for a shorter time.
    expect(await judged(await finished('standard'))).toBe('unclear');
    const open = await finished('standard', { filesMs: 86_400_000 });
    expect(await judged(open)).toBe('standard');
    const kept = await open.attached();
    value(await open.h.service.control(agent(), open.runId, { action: 'purge' }));
    expect(await open.attached()).toBe(kept);

    const how = section('references/deletion.md', 'Is it private?');
    for (const fact of [
      '`content.runtimeDeletion` in `swarm_result` is set while `content.state` is `available`',
      '`swarm_events` answers `content_deleted` while the result is still there',
      'an `expiresAt` later than `content.availableUntil`',
      'say that the attached files may be deleted too, and that the person needs their own copies',
    ]) {
      expect(how).toContain(fact);
    }
    const purge = section('references/deletion.md', 'Delete for good');
    expect(purge).toContain('Do not promise that an attached file stays unless you know that the run is `standard`');
    expect(purge).toContain(
      'Call `artifact_get` again for each file you noted, and only then say which are still here',
    );
    expect(sentences('Attached files go, or may go / Tệp đính kèm bị xóa, hoặc có thể bị xóa')).toEqual([
      expect.stringContaining('[are / may be] deleted too'),
      expect.stringContaining('[cũng bị / có thể cũng bị] xóa'),
    ]);
  });

  it('promises no more about a deletion than the gateway does: backups can hold the content for a while', async () => {
    const h = await createSwarmHarness();
    for (const privacy of ['standard', 'private'] as const) {
      const { dataHandling } = value(await h.service.preview(agent(), task('key-1', { privacy })));
      expect(dataHandling.notes).toContain(
        'Deleted content cannot be restored by request, but backups the operator keeps of the database can hold it until they expire.',
      );
    }
    for (const text of [
      section('references/deletion.md', 'Delete for good'),
      section('references/files.md', 'Private runs'),
    ]) {
      expect(text).toMatch(/restore .*on request, but .*backups that whoever runs the gateway keeps of the database/);
      expect(text).toContain('until they expire');
    }
    const notice = section('references/messages.md', 'Before a private run / Trước khi chạy riêng tư')
      .split('\n')
      .filter((line) => line.startsWith('> '));
    for (const [english, vietnamese] of [
      sentences('Before deleting / Trước khi xóa'),
      sentences('Deleted now / Vừa xóa xong'),
      notice,
    ]) {
      expect(english).toMatch(/[Bb]ackups kept by whoever runs the gateway can hold some of it until they expire/);
      expect(vietnamese).toMatch(/[Bb]ản sao lưu của bên vận hành gateway có thể còn giữ một phần cho đến khi hết hạn/);
    }
    for (const [path, text] of Object.entries(SWARM_SKILL_FILES)) {
      expect(text, path).not.toMatch(/cannot be (brought back|restored)|không ai khôi phục|không khôi phục được/i);
    }
  });

  it('reads the result after the events are gone, until the time that the operator set', async () => {
    for (const filesMs of [3 * 86_400_000, DEFAULT_RETENTION.filesMs]) {
      const h = await createFilesHarness([PATCH], undefined, { retention: { ...DEFAULT_RETENTION, filesMs } });
      const runId = await h.started();
      for (let looks = 0; looks < 5; looks += 1) {
        await h.later();
        value(await h.service.status(agent(), runId));
      }
      const { content, expiresAt } = value(await h.service.result(agent(), runId));
      const until = content.availableUntil ?? 0;
      expect(until).toBeGreaterThan(expiresAt);
      expect(until - h.clock.now).toBeGreaterThan(filesMs - 60_000);
      h.clock.now = expiresAt + 60_000;
      expect(codeOf(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('expired');
      expect(value(await h.service.result(agent(), runId)).assignments).toHaveLength(1);
    }
    expect(section('references/files.md', 'How long it stays')).toContain('still read `swarm_result`');
  });

  it('loses the events no earlier than the result where the operator keeps results only for a day', async () => {
    const filesMs = 86_400_000;
    const h = await createFilesHarness([PATCH], undefined, { retention: { ...DEFAULT_RETENTION, filesMs } });
    const runId = await h.started();
    for (let looks = 0; looks < 5; looks += 1) {
      await h.later();
      value(await h.service.status(agent(), runId));
    }
    const { content, expiresAt } = value(await h.service.result(agent(), runId));
    expect(content.availableUntil).toBeLessThan(expiresAt);
    const events = () => h.service.events(agent(), runId, { after: 0, limit: 10 });
    h.clock.now = (content.availableUntil ?? 0) - 1;
    expect(value(await h.service.result(agent(), runId)).assignments).toHaveLength(1);
    expect(codeOf(await events())).toBe('ok');
    h.clock.now += 1;
    expect(value(await h.service.result(agent(), runId)).assignments).toEqual([]);
    expect(codeOf(await events())).toBe('content_deleted');
    expect(section('references/files.md', 'How long it stays')).toContain('both end together');
    expect(section('references/monitoring.md', 'Events')).toContain('Events normally go');
    expect(entry(section('references/recovery.md', 'Refusals'), 'expired')).toContain('normally stay longer');
  });

  it('names a program among the files that are not stored, and leaves the last word to the reason', async () => {
    const program = {
      ...PATCH,
      kind: 'report',
      content: Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
    } as const;
    const h = await createFilesHarness([program]);
    const runId = await h.started();
    for (let looks = 0; looks < 5; looks += 1) {
      await h.later();
      value(await h.service.status(agent(), runId));
    }
    const { files } = value(await h.service.result(agent(), runId));
    expect(files).toMatchObject([{ state: 'refused', reason: 'executable' }]);
    const text = entry(section('references/files.md', 'Fetch files'), 'refused');
    for (const fact of ['for example', 'is a program', 'could not be checked', 'from `reason`']) {
      expect(text).toContain(fact);
    }
  });

  it('asks before it makes confidential work private, in both places that explain the choice', () => {
    const planning = entry(section('references/planning.md', 'Goal'), 'privacy');
    const files = section('references/files.md', 'Private runs');
    for (const text of [planning, files]) {
      expect(text).toMatch(/wants the content deleted soon after the run\. When they only say/);
      expect(text).toMatch(/explain both choices and ask/);
    }
    expect(planning).toContain('(files.md#private-runs)');
  });

  it('works without files where the gateway stores none or its runtime moves none', async () => {
    const s = await gatewayWithSwarm();
    const client = await s.mcp(await s.token('mcp:discover mcp:invoke swarm:read swarm:run'));
    expect((await client.listTools()).tools.filter(({ name }) => name.startsWith('artifact_'))).toEqual([]);
    const refused = await client.callTool({
      name: 'swarm_preview',
      arguments: { goal: 'Compare', files: ['x'.repeat(43)] },
    });
    expect(payload(refused).error.code).toBe('files_unavailable');
    expect(section('SKILL.md', 'When a tool is missing')).toContain('Swarm still works, only without files');

    const artifact = await new MemoryArtifactStore().put({ runId: 'sample', assignmentId: 'main' }, PATCH);
    const h = await createSwarmHarness([{ do: 'artifact', artifact }, ...FINISH]);
    const { runId } = await h.started();
    for (let looks = 0; looks < 5; looks += 1) {
      await h.later();
      value(await h.service.status(agent(), runId));
    }
    const result = value(await h.service.result(agent(), runId));
    expect(result.assignments[0]?.summary).toBe('Three sources agree.');
    expect(result.files).toMatchObject([{ state: 'refused', reason: 'files_unavailable', artifactId: null }]);
    expect(entry(section('references/files.md', 'Fetch files'), 'refused')).toContain('this gateway stores no files');
    expect(section('references/files.md', 'Attach files')).toContain('or the answer is `files_unavailable`');
  });

  it('closes results, events and controls to an app that lost its access', async () => {
    const h = await createSwarmHarness();
    const { runId } = await h.started();
    await h.later();
    value(await h.service.revokeClient(owner(), agent().clientId));
    expect(codeOf(await h.service.result(agent(), runId))).toBe('access_revoked');
    expect(codeOf(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('access_revoked');
    expect(codeOf(await h.service.control(agent(), runId, { action: 'purge' }))).toBe('access_revoked');
    expect(value(await h.service.result(owner(), runId)).assignments).toHaveLength(1);
    expect(entry(section('references/recovery.md', 'Refusals'), 'access_revoked')).toContain('also `purge`');
    // Its list looks as if the results were gone, although the owner still has them.
    const [listed] = value(await h.service.list(agent(), { limit: 20, offset: 0 })).runs;
    expect(listed).toMatchObject({ runId, goal: 'Deleted', content: { state: 'deleting' } });
    const [owned] = value(await h.service.list(owner(), { limit: 20, offset: 0 })).runs;
    expect(owned?.content.state).toBe('available');
    expect(section('SKILL.md', 'Report')).toContain('Call `swarm_result` before you say that it is gone');
    expect(section('SKILL.md', 'Report')).toContain('the person may still have it in the console');
    expect(entry(section('references/files.md', 'How long it stays'), 'deleting')).toContain(
      'a run that this app may no longer open',
    );
    expect(section('references/monitoring.md', 'Hand over')).toContain('Never conclude that from `swarm_status` alone');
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
      expect(text).toContain(`A staging team can have up to ${SWARM_LIMITS.g2.teamRunMs / 3_600_000} hours`);
      expect(text).toContain('A cancel can take some minutes');
      expect(text).toContain(
        `or ${SWARM_LIMITS.team.runMs / 3_600_000} with several issues or research tasks. A cancel can take some minutes to end the block. If it still blocks after that time, or 30 minutes after a cancel`,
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
        const blocked = await h.service.start(agent(), task(), 'mcp');
        expect(codeOf(blocked)).toBe('app_stopped');
        expect(entry(section('references/recovery.md', 'Refusals'), 'app_stopped')).toContain('allow it again');
        value(await h.service.allowClient(owner(), agent().clientId));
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
      ['waiting_budget', { do: 'model', worstMicros: 4 * SWARM_LIMITS.defaultCapMicros, actualMicros: 1 }],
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

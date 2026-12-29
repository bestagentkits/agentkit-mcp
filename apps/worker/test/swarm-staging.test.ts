import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { production, staging } from './wrangler-config.js';

type Service = { binding: string; service: string; entrypoint?: string };
type Target = { name?: string; vars?: Record<string, string>; services?: Service[]; routes?: unknown[] };
type Config = Target & { account_id?: string; keep_vars?: boolean; env: Record<string, Target> };
type State = Record<'entrypoints' | 'variables' | 'secrets' | 'on', string[]> & { services: Service[] };
type Worker = Pick<State, 'entrypoints' | 'services'> & {
  dir: string;
  name: string;
  variables: Record<string, string>;
  secrets: Record<string, string>;
};

const file = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const script = file('scripts/deploy-swarm.mjs');
const {
  PREVIEW,
  TOOLS_BINDING,
  WORKERS,
  configProblems,
  mask,
  parseArgs,
  readVersion,
  readiness,
  toolsBinding,
  toolsWanted,
} = (await import(script)) as {
  PREVIEW: Worker;
  TOOLS_BINDING: Service;
  WORKERS: Worker[];
  configProblems: (configs: Record<string, Config>) => string[];
  mask: (text: string) => string;
  parseArgs: (argv: string[]) => { mode: string };
  readVersion: (version: unknown) => State;
  readiness: (states: Record<string, State | null>) => { lines: string[]; missing: string[] };
  toolsWanted: (vars: Record<string, string> | undefined, state: Pick<State, 'on'> | null) => boolean;
  toolsBinding: (
    vars: Record<string, string> | undefined,
    state: { on: string[]; entrypoints: string[] } | null | undefined,
  ) => 'bind' | 'without' | 'refuse';
};
const { parseJsonc } = (await import(file('scripts/lib/jsonc.mjs'))) as { parseJsonc: (text: string) => Config };
const { swarmGuard } = (await import(file('scripts/lib/swarm-guard.mjs'))) as {
  swarmGuard: (target: Target) => { problems: string[]; secrets: string[] };
};

const shipped = (): Record<string, Config> =>
  Object.fromEntries(
    [...WORKERS, PREVIEW].map(({ dir }) => [dir, parseJsonc(readFileSync(file(`${dir}/wrangler.jsonc`), 'utf8'))]),
  );
const config = (configs: Record<string, Config>, dir: string) => configs[dir] as Config;
const target = ({ env }: Config, name: 'staging' | 'production') => env[name] as Target;

describe('connected tools at a deploy', () => {
  it('counts the flag of the configuration and of the serving gateway, also when that cannot be read', () => {
    expect(toolsWanted({ SWARM_TOOLS_ENABLED: 'true' }, null)).toBe(true);
    expect(toolsWanted({}, { on: ['SWARM_TOOLS_ENABLED'] })).toBe(true);
    expect(toolsWanted({ SWARM_TOOLS_ENABLED: 'false' }, { on: [] })).toBe(false);
    expect(toolsWanted(undefined, null)).toBe(false);
  });

  it('never leaves the binding out when the gateway could not be read', () => {
    expect(toolsBinding({}, undefined)).toBe('bind');
    expect(toolsBinding({}, null)).toBe('without');
    expect(toolsBinding({}, { on: ['SWARM_TOOLS_ENABLED'], entrypoints: [] })).toBe('refuse');
    expect(toolsBinding({}, { on: [], entrypoints: ['SwarmGatewayTools'] })).toBe('bind');
  });
});

describe('the committed configuration', () => {
  it('connects the staging Workers and keeps what is set in the dashboard', () => {
    expect(configProblems(shipped())).toEqual([]);
  });

  it('isolates the two deployments and reserves the trial limits and preview domain for staging', () => {
    expect(staging).toMatchObject({ SWARM_ENABLED: 'true', SWARM_GITHUB_ENABLED: 'true', SWARM_OWNER_ONLY: 'true' });
    expect(staging.SWARM_PREVIEW_DOMAIN).toBe('devpocket.app');
    expect(production).toMatchObject({
      SWARM_ENABLED: 'true',
      SWARM_GITHUB_ENABLED: 'true',
      SWARM_CI_FIX_ENABLED: 'true',
      SWARM_TOOLS_ENABLED: 'true',
      SWARM_SKILLS_ENABLED: 'true',
      SWARM_LIVE_OUTPUT_ENABLED: 'true',
    });
    for (const name of [
      'SWARM_PREVIEW_DOMAIN',
      'SWARM_GITHUB_TRIGGERS_ENABLED',
      'SWARM_OWNER_ONLY',
      'SWARM_G2_LIMITS_ENABLED',
    ]) {
      expect(production[name]).toBeUndefined();
    }
    for (const { dir } of [...WORKERS, PREVIEW]) {
      const services = target(config(shipped(), dir), 'production').services ?? [];
      expect(services.every(({ service }) => !service.includes('staging'))).toBe(true);
    }
  });

  it('binds only Workers that are deployed before, so a first deploy works', () => {
    const before: string[] = [];
    for (const { name, services } of WORKERS) {
      for (const { service } of services) expect(before, `${name} binds ${service}`).toContain(service);
      before.push(name);
    }
  });

  it('binds only entrypoints that the Workers export', () => {
    for (const { dir, entrypoints } of WORKERS) {
      const source = readFileSync(file(`${dir}/src/index.ts`), 'utf8');
      for (const name of entrypoints) expect(source).toMatch(new RegExp(`export class ${name}\\b`));
    }
    const exported = WORKERS.flatMap(({ name, entrypoints }) => entrypoints.map((entry) => `${name} ${entry}`));
    for (const { service, entrypoint } of WORKERS.flatMap(({ services }) => services)) {
      if (entrypoint) expect(exported).toContain(`${service} ${entrypoint}`);
    }
  });

  it('is refused when a deploy would connect the wrong Worker, publish one, or lose a setting', () => {
    const configs = shipped();
    const github = config(configs, 'apps/swarm-github');
    github.keep_vars = false;
    Object.assign(target(github, 'staging'), { vars: { GITHUB_APP_ID: '1' }, routes: ['swarm.example.test'] });
    const [sandbox] = target(config(configs, 'apps/swarm-runtime'), 'staging').services as [Service];
    sandbox.service = 'agentkit-swarm-sandbox-production';
    const problems = configProblems(configs).join('\n');
    for (const text of ['keep_vars', 'declares GITHUB_APP_ID', 'no public address', 'must bind SANDBOX']) {
      expect(problems).toContain(text);
    }
  });
});

describe('the gateway deploy', () => {
  it('needs the bindings and the key only once Swarm is on', () => {
    const on = { SWARM_ENABLED: 'true' };
    const both = { ...on, SWARM_GITHUB_ENABLED: 'true' };
    const { services = [] } = target(config(shipped(), 'apps/worker'), 'staging');
    const off: Record<string, string> = { SWARM_ENABLED: 'false', SWARM_GITHUB_ENABLED: 'false' };
    for (const vars of [{}, off]) expect(swarmGuard({ vars })).toEqual({ problems: [], secrets: [] });
    expect(swarmGuard({ vars: both, services })).toEqual({ problems: [], secrets: ['SWARM_RUNTIME_KEY'] });
    const mine = { ...both, SWARM_OWNER_ONLY: 'true' };
    expect(swarmGuard({ vars: mine, services }).secrets).toEqual(['SWARM_RUNTIME_KEY', 'SWARM_OPENCODE_OWNER']);
    const unbound = (name: string) => `Swarm is on without the service binding ${name}`;
    expect(swarmGuard({ vars: on }).problems).toEqual([unbound('SWARM_RUNTIME')]);
    expect(swarmGuard({ vars: both }).problems).toEqual([unbound('SWARM_RUNTIME'), unbound('SWARM_GITHUB')]);
  });

  it('is refused when only the first of the two settings was removed', () => {
    const left: Record<string, string> = { SWARM_GITHUB_ENABLED: 'true' };
    for (const vars of [left, { ...left, SWARM_ENABLED: 'false' }]) {
      const { problems } = swarmGuard({ vars });
      expect(problems).toEqual(['SWARM_GITHUB_ENABLED needs SWARM_ENABLED: set both or remove both']);
    }
  });

  it('checks dependent settings before a partial shutdown can prevent startup', () => {
    const current = target(config(shipped(), 'apps/worker'), 'staging');
    expect(swarmGuard(current).problems).toEqual([]);
    const vars = { ...current.vars };
    for (const name of [
      'SWARM_ENABLED',
      'SWARM_GITHUB_ENABLED',
      'SWARM_PREVIEW_DOMAIN',
      'SWARM_SKILLS_ENABLED',
      'SWARM_TOOLS_ENABLED',
      'SWARM_CI_FIX_ENABLED',
      'SWARM_GITHUB_TRIGGERS_ENABLED',
    ])
      delete vars[name];
    expect(swarmGuard({ vars })).toEqual({ problems: [], secrets: [] });
    for (const name of ['SWARM_SKILLS_ENABLED', 'SWARM_TOOLS_ENABLED', 'SWARM_PREVIEW_DOMAIN']) {
      const value = name === 'SWARM_PREVIEW_DOMAIN' ? 'preview.example' : 'true';
      expect(swarmGuard({ vars: { ...vars, [name]: value } }).problems).toEqual([`${name} needs SWARM_ENABLED`]);
    }
    for (const name of ['SWARM_CI_FIX_ENABLED', 'SWARM_GITHUB_TRIGGERS_ENABLED']) {
      const partial = { ...vars, SWARM_ENABLED: 'true', SWARM_GITHUB_ENABLED: 'false', [name]: 'true' };
      expect(swarmGuard({ ...current, vars: partial }).problems).toEqual([`${name} needs SWARM_GITHUB_ENABLED`]);
    }
  });

  it('checks the webhook secret only for enabled GitHub triggers', () => {
    const current = target(config(shipped(), 'apps/worker'), 'staging');
    const vars = { ...current.vars, SWARM_ENABLED: 'true', SWARM_GITHUB_ENABLED: 'true' };
    const check = (value: string) =>
      swarmGuard({ ...current, vars: { ...vars, SWARM_GITHUB_TRIGGERS_ENABLED: value } });
    expect(check('false').secrets).not.toContain('SWARM_GITHUB_WEBHOOK_SECRET');
    expect(check('true').secrets).toContain('SWARM_GITHUB_WEBHOOK_SECRET');
    expect(check('true').problems).toEqual([]);
  });

  it('is refused for a spelling that the gateway could read differently', () => {
    for (const name of [
      'SWARM_ENABLED',
      'SWARM_GITHUB_ENABLED',
      'SWARM_OWNER_ONLY',
      'SWARM_SKILLS_ENABLED',
      'SWARM_TOOLS_ENABLED',
      'SWARM_CI_FIX_ENABLED',
      'SWARM_GITHUB_TRIGGERS_ENABLED',
    ]) {
      for (const value of ['1', 'TRUE', ' true', 'yes', '']) {
        const { problems } = swarmGuard({ vars: { [name]: value } });
        expect(problems).toEqual([`${name} must be "true" or "false", or be left out`]);
      }
    }
  });
});

describe('the arguments', () => {
  it('accept staging only', () => {
    expect(parseArgs(['--env', 'staging'])).toEqual({ mode: 'deploy' });
    expect(parseArgs(['--env=staging', '--check'])).toEqual({ mode: 'check' });
    for (const argv of [[], ['--env'], ['--env', 'production'], ['--env=dev', '--check']]) {
      expect(() => parseArgs(argv)).toThrow('staging only');
    }
    expect(() => parseArgs(['--env', 'staging', '--force'])).toThrow('Unexpected argument');
    expect(() => parseArgs(['--env', 'staging', '--check', '--dry-run'])).toThrow('Unexpected argument');
  });
});

describe('the readiness check', () => {
  const complete = (): Record<string, State> =>
    Object.fromEntries(
      WORKERS.map(({ name, entrypoints, services, variables, secrets }) => [
        name,
        { entrypoints, services, variables: Object.keys(variables), secrets: Object.keys(secrets), on: [] },
      ]),
    );
  const change = (states: Record<string, State>, name: string, part: Partial<State>) =>
    Object.assign(states[name] as State, part);

  it('finds nothing missing when everything is set', () => {
    const { lines, missing } = readiness(complete());
    expect(missing).toEqual([]);
    expect(lines.at(-1)).toBe('Gateway settings: SWARM_ENABLED is off, SWARM_GITHUB_ENABLED is off');
  });

  it('names each missing Worker, binding, variable and secret', () => {
    const states = complete();
    change(states, 'agentkit-swarm-github-staging', { variables: ['GITHUB_APP_ID'] });
    change(states, 'agentkit-swarm-runtime-staging', { secrets: ['SWARM_RUNTIME_KEY'] });
    change(states, 'agentkit-mcp-staging', {
      on: ['SWARM_ENABLED'],
      services: [
        { binding: 'SWARM_RUNTIME', service: 'agentkit-swarm-runtime-staging' },
        { binding: 'SWARM_GITHUB', service: 'agentkit-swarm-github-staging' },
      ],
    });
    const { lines, missing } = readiness({ ...states, 'agentkit-swarm-sandbox-staging': null });
    const expected = [
      'GITHUB_APP_CLIENT_ID',
      'Deploy the Sandbox',
      'DEEPSEEK_API_KEY',
      'Connect SWARM_GITHUB',
      'Connect SWARM_GITHUB_STATUS',
    ];
    expect(missing).toHaveLength(expected.length);
    for (const [index, text] of expected.entries()) expect(missing[index]).toContain(text);
    expect(lines.at(-1)).toContain('SWARM_ENABLED is on, SWARM_GITHUB_ENABLED is off');
  });

  it('asks for every part of the OpenCode Go setup once one of them exists', () => {
    const states = complete();
    const runtime = 'agentkit-swarm-runtime-staging';
    change(states, runtime, { secrets: [...(states[runtime] as State).secrets, 'OPENCODE_API_KEY'] });
    const { missing } = readiness(states);
    expect(missing).toHaveLength(2);
    expect(missing[0]).toContain('in apps/swarm-runtime run npx wrangler secret put SWARM_OPENCODE_OWNER');
    expect(missing[1]).toContain('in apps/worker run npx wrangler secret put SWARM_OPENCODE_OWNER');
  });

  it('treats previews as optional until any part of their setup exists', () => {
    expect(readiness(complete()).lines.join('\n')).toContain('Previews: not set up, which is allowed');
    const states = complete();
    const runtime = 'agentkit-swarm-runtime-staging';
    change(states, runtime, { secrets: [...(states[runtime] as State).secrets, 'PREVIEW_LABEL_KEY'] });
    const { missing } = readiness(states);
    for (const text of ['Deploy the Preview Worker', 'PREVIEW_DOMAIN', 'PREVIEWS', 'SWARM_PREVIEW_DOMAIN']) {
      expect(missing.some((todo) => todo.includes(text))).toBe(true);
    }
  });

  it('keeps the names of a version and leaves the values behind', () => {
    const state = readVersion({
      resources: {
        script: { named_handlers: [{ name: 'GitHubConnection', handlers: ['identify'] }] },
        bindings: [
          { type: 'plain_text', name: 'GITHUB_APP_ID', text: 'synthetic-value' },
          { type: 'plain_text', name: 'GITHUB_APP_CLIENT_ID', text: '' },
          { type: 'plain_text', name: 'SWARM_ENABLED', text: 'TRUE' },
          { type: 'secret_text', name: 'GITHUB_APP_PRIVATE_KEY' },
          { type: 'service', name: 'GITHUB', service: 'one', entrypoint: 'Two' },
        ],
      },
    });
    expect(state).toEqual({
      entrypoints: ['GitHubConnection'],
      services: [{ binding: 'GITHUB', service: 'one', entrypoint: 'Two' }],
      variables: ['GITHUB_APP_ID', 'SWARM_ENABLED'],
      secrets: ['GITHUB_APP_PRIVATE_KEY'],
      on: ['SWARM_ENABLED'],
    });
    expect(mask(`registry/${'0a'.repeat(16)}/image`)).toBe('registry/<id>/image');
  });
});

describe('a deploy, with stand-ins for wrangler and Docker', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** What wrangler answers about a preview Worker that has its domain and secret. */
  const previewIsSet = `  *'deployments status --name ${PREVIEW.name}'*) echo '{"versions":[{"version_id":"one","percentage":100}]}';;
  *'versions view one --name ${PREVIEW.name}'*) echo '{"resources":{"script":{},"bindings":[{"type":"plain_text","name":"PREVIEW_DOMAIN","text":"preview.example"},{"type":"secret_text","name":"PREVIEW_LABEL_KEY"}]}}';;`;

  /** Runs the script with `npx` and `docker` replaced: `npx` logs each call and fails where `failing` matches. */
  const run = (
    args: string[],
    { failing = 'nothing', docker = 0, token = 'synthetic', account = '', preview = false, answers = '' } = {},
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-staging-'));
    dirs.push(dir);
    const log = join(dir, 'calls');
    writeFileSync(log, '');
    writeFileSync(
      join(dir, 'npx'),
      `#!/bin/sh
call="$(basename "$PWD") $*"
echo "$call" >> '${log}'
case "$call" in
  *'${failing}'*) echo 'refused' >&2; exit 1;;
  *' deploy '*) echo "pushed registry/$CLOUDFLARE_ACCOUNT_ID/image";;
${preview ? previewIsSet : ''}
${answers}
  *) echo 'This Worker does not exist [code: 10007]' >&2; exit 1;;
esac
`,
    );
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\nexit ${docker}\n`);
    for (const name of ['npx', 'docker']) chmodSync(join(dir, name), 0o755);
    const result = spawnSync(process.execPath, [script, '--env', 'staging', ...args], {
      encoding: 'utf8',
      env: { PATH: `${dir}:/usr/bin:/bin`, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account },
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls,
      deploys: calls.filter((call) => call.includes(' deploy ')),
    };
  };

  it('goes GitHub, sandbox, runtime, never the gateway, and then says what is missing', () => {
    const { status, output, deploys } = run([]);
    expect(status).toBe(0);
    expect(deploys).toEqual(
      ['swarm-github', 'swarm-sandbox', 'swarm-runtime'].map((dir) => `${dir} wrangler deploy --env staging`),
    );
    expect(output).toContain('Still missing before the first run');
    expect(output).toContain('registry/<id>/image');
    expect(output).not.toContain(config(shipped(), 'apps/worker').account_id);
  });

  it('deploys the preview Worker last, and only once its domain and secret are set', () => {
    const { status, deploys } = run([], { preview: true });
    expect(status).toBe(0);
    expect(deploys.at(-1)).toBe('swarm-preview wrangler deploy --env staging');
    expect(deploys).toHaveLength(4);
    expect(run([]).output).toContain('previews are optional');
  });

  const gatewayIsNew = `  *'deployments status --name agentkit-mcp-staging'*) echo '{"versions":[{"version_id":"gw","percentage":100}]}';;
  *'versions view gw --name agentkit-mcp-staging'*) echo '{"resources":{"script":{"named_handlers":[{"name":"SwarmGatewayTools"}]},"bindings":[]}}';;`;
  const idle = `  *'d1 execute agentkit-mcp-staging --env staging --remote --command '*) echo '[{"success":true,"results":[{"open_runs":0}]}]';;`;

  it('updates only the bound runtime, after checking remote staging for unfinished work', () => {
    const { status, calls, deploys } = run(['--runtime-only'], {
      docker: 1,
      preview: true,
      answers: gatewayIsNew + '\n' + idle,
    });
    expect(status).toBe(0);
    expect(calls.at(-2)).toContain("FROM swarm_runs WHERE phase NOT IN ('ended', 'reconciling')");
    expect(deploys).toEqual(['swarm-runtime wrangler deploy --env staging --config wrangler.generated.jsonc']);
    expect(existsSync(file('apps/swarm-runtime/wrangler.generated.jsonc'))).toBe(false);
  });

  it('updates idle sandbox Worker code with no Docker or container rollout', () => {
    const answers = gatewayIsNew + '\n' + idle;
    const ready = run(['--sandbox-only'], { docker: 1, answers });
    expect(ready.status).toBe(0);
    expect(ready.deploys).toEqual(['swarm-sandbox wrangler deploy --env staging --containers-rollout=none']);
    const busy = run(['--sandbox-only'], { answers: answers.replace('open_runs":0', 'open_runs":1') });
    expect(busy.status).toBe(1);
    expect(busy.deploys).toEqual([]);
  });

  it('updates only the GitHub Worker on idle staging and refuses while work is active', () => {
    const answers = gatewayIsNew + '\n' + idle;
    const ready = run(['--github-only'], { docker: 1, answers });
    expect(ready.status).toBe(0);
    expect(ready.deploys).toEqual(['swarm-github wrangler deploy --env staging']);
    const busy = run(['--github-only'], { answers: answers.replace('open_runs":0', 'open_runs":1') });
    expect(busy.status).toBe(1);
    expect(busy.deploys).toEqual([]);
  });

  it('refuses the runtime update without the gateway entrypoint or a confirmed zero count', () => {
    for (const answers of [
      idle,
      gatewayIsNew,
      ...['1', 'null', '"0"'].map((value) => gatewayIsNew + '\n' + idle.replace(':0', ':' + value)),
    ]) {
      const { status, deploys } = run(['--runtime-only'], { answers });
      expect(status).toBe(1);
      expect(deploys).toEqual([]);
    }
  });

  it('binds the runtime to the gateway only once the gateway has the entrypoint', () => {
    const { status, deploys } = run([], { answers: gatewayIsNew });
    expect(status).toBe(0);
    expect(deploys[2]).toBe('swarm-runtime wrangler deploy --env staging --config wrangler.generated.jsonc');
    expect(existsSync(file('apps/swarm-runtime/wrangler.generated.jsonc'))).toBe(false);
    expect(run([]).output).toContain('Without connected tools');
  });

  it('asks for the gateway binding only while connected tools are on', () => {
    const states = Object.fromEntries(
      WORKERS.map(({ name, entrypoints, services, variables, secrets }) => [
        name,
        { entrypoints, services, variables: Object.keys(variables), secrets: Object.keys(secrets), on: [] },
      ]),
    ) as Record<string, State>;
    (states['agentkit-mcp-staging'] as State).on = ['SWARM_TOOLS_ENABLED'];
    expect(readiness(states).missing).toHaveLength(2);
    (states['agentkit-mcp-staging'] as State).entrypoints = ['SwarmGatewayTools'];
    const runtime = states['agentkit-swarm-runtime-staging'] as State;
    runtime.services = [...runtime.services, TOOLS_BINDING];
    expect(readiness(states).missing).toEqual([]);
    const entry = readFileSync(file('apps/worker/src/entry.ts'), 'utf8');
    expect(entry).toMatch(new RegExp(`export class ${TOOLS_BINDING.entrypoint}\\b`));
  });

  it('stops at the first failure and says what was deployed', () => {
    const { status, output, deploys } = run([], { failing: 'swarm-sandbox' });
    expect(status).toBe(1);
    expect(deploys).toHaveLength(2);
    expect(output).toContain('Sandbox failed');
    expect(output).toContain('Deployed before it: GitHub Worker.');
  });

  it('stays a success when the check after it cannot read Cloudflare', () => {
    const { status, output, deploys } = run([], { failing: 'deployments status' });
    expect(status).toBe(0);
    expect(deploys).toHaveLength(3);
    expect(output).toContain('The Workers are deployed');
    expect(output).toContain('pnpm check:swarm:staging');
    expect(output).not.toContain('MISSING');
  });

  it('touches nothing without Docker, without a token, for another account, or as a dry run', () => {
    const cases = [
      { result: run([], { docker: 1 }), status: 1, text: 'Docker does not answer' },
      { result: run([], { token: '' }), status: 1, text: 'CLOUDFLARE_API_TOKEN is not set' },
      { result: run([], { account: 'other' }), status: 1, text: 'is another account' },
      { result: run(['--dry-run']), status: 0, text: 'nothing was executed' },
    ];
    for (const { result, status, text } of cases) {
      expect(result.output).toContain(text);
      expect(result.status).toBe(status);
      expect(result.calls).toEqual([]);
    }
  });

  it('only reads for a check, and fails it while something is missing or cannot be read', () => {
    const missing = run(['--check']);
    expect(missing.status).toBe(1);
    expect(missing.deploys).toEqual([]);
    expect(missing.output).toContain('Deploy the Sandbox: pnpm deploy:swarm:staging');
    const unreadable = run(['--check'], { failing: 'deployments status' });
    expect(unreadable.status).toBe(1);
    expect(unreadable.output).toContain('failed:\nrefused');
    expect(unreadable.output).not.toContain('MISSING');
  });
});

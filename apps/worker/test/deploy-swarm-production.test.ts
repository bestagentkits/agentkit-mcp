import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

type Target = {
  name: string;
  services?: { binding: string; service: string; entrypoint: string; environment?: string }[];
  durable_objects?: { bindings: { name: string; class_name: string; script_name?: string }[] };
  vars?: Record<string, string>;
};
type Config = { account_id?: string; env: { production: Target } };
const file = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const script = file('scripts/deploy-swarm-production.mjs');
const { validateConfig } = (await import(script)) as { validateConfig: (configs: Record<string, Config>) => string };
const { parseJsonc } = (await import(file('scripts/lib/jsonc.mjs'))) as { parseJsonc: (text: string) => Config };
const entrypoints = {
  worker: ['SwarmGatewayTools'],
  'swarm-github': ['GitHubDelivery', 'GitHubConnection', 'GitHubStatus', 'RepositoryCredentials'],
  'swarm-sandbox': ['SandboxService', 'OutboundGateway'],
  'swarm-runtime': ['PreviewGate'],
  'swarm-preview': [],
};
const configs = () =>
  Object.fromEntries(
    Object.keys(entrypoints).map((dir) => [
      `apps/${dir}`,
      parseJsonc(readFileSync(file(`apps/${dir}/wrangler.jsonc`), 'utf8')),
    ]),
  ) as Record<string, Config>;
const config = (all: Record<string, Config>, dir: string) => all[`apps/${dir}`] as Config;

describe('production infrastructure', () => {
  it('checks the committed Workers and their actual exports', () => {
    const shipped = configs();
    expect(validateConfig(shipped)).toBe(config(shipped, 'worker').account_id);
    for (const [dir, names] of Object.entries(entrypoints)) {
      const source = readFileSync(file(`apps/${dir}/src/${dir === 'worker' ? 'entry' : 'index'}.ts`), 'utf8');
      for (const name of names) expect(source).toContain(name);
    }
  });

  it.each([
    { workers_dev: true },
    { preview_urls: true },
    { routes: ['example.test/*'] },
    { route: 'example.test/*' },
    { account_id: 'other' },
  ])('rejects a public address or another account at either level, %j', (change) => {
    const shipped = configs();
    const preview = config(shipped, 'swarm-preview');
    Object.assign(preview.env.production, change);
    expect(() => validateConfig(shipped)).toThrow();
    const topLevel = configs();
    Object.assign(config(topLevel, 'swarm-preview'), change);
    expect(() => validateConfig(topLevel)).toThrow();
  });

  it('rejects other names, unexpected settings and losing dashboard variables', () => {
    for (const change of [
      { name: 'agentkit-swarm-github-staging' },
      { vars: { GITHUB_APP_ID: 'placeholder' } },
      { services: [{ binding: 'UNEXPECTED', service: 'agentkit-mcp' }] },
    ]) {
      const shipped = configs();
      Object.assign(config(shipped, 'swarm-github').env.production, change);
      expect(() => validateConfig(shipped)).toThrow();
    }
    const shipped = configs();
    Object.assign(config(shipped, 'swarm-sandbox'), { keep_vars: false });
    expect(() => validateConfig(shipped)).toThrow();
  });

  it('refuses the wrong environment, service, entrypoint or external Durable Object', () => {
    for (const change of [
      { service: 'agentkit-mcp-staging' },
      { environment: 'staging' },
      { entrypoint: 'SwarmOperator' },
    ]) {
      const shipped = configs();
      const { services } = config(shipped, 'swarm-runtime').env.production;
      Object.assign(services?.find((s) => s.binding === 'GATEWAY') ?? {}, change);
      expect(() => validateConfig(shipped)).toThrow();
    }
    const shipped = configs();
    const { durable_objects } = config(shipped, 'swarm-sandbox').env.production;
    Object.assign(durable_objects?.bindings[0] ?? {}, { script_name: 'agentkit-swarm-sandbox-staging' });
    expect(() => validateConfig(shipped)).toThrow();
  });
});

// Simulate the installed Wrangler and Docker, with nothing else on PATH. Include a private value in every
// response and error to verify that the script never forwards child output, even on a partial deployment.
const canary = 'private-operator-value';
type Binding = { type: string; name: string; service?: string; entrypoint?: string; text?: string };
type Serving = { script: { named_handlers: { name: string }[] }; bindings: Binding[] };
function run(
  args: string[],
  overrides: Record<string, string | undefined> = {},
  edit?: (dir: string, state: Serving) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-production-'));
  try {
    const shipped = configs();
    const account = validateConfig(shipped);
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    const responses = Object.entries(entrypoints).map(([folder, names]) => {
      const target = config(shipped, folder).env.production;
      const resources: Serving = {
        script: { named_handlers: names.map((name) => ({ name })) },
        bindings: [
          { type: 'plain_text', name: 'OPERATOR_SETTING', text: canary },
          { type: 'secret_text', name: 'OPERATOR_KEY' },
          ...Object.entries(folder === 'worker' ? {} : (target.vars ?? {})).map(([name, text]) => ({
            type: 'plain_text',
            name,
            text,
          })),
          ...(target.services ?? []).map(({ binding, ...rest }) => ({ type: 'service', name: binding, ...rest })),
          ...(target.durable_objects?.bindings ?? []).map((row) => ({ type: 'durable_object_namespace', ...row })),
        ],
      };
      edit?.(folder, resources);
      return `*'versions view '*' --name ${target.name} --json') echo '${JSON.stringify({ resources })}';;`;
    });
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\necho docker >> "$CALLS"\nexit "$DOCKER"\n', { mode: 0o755 });
    writeFileSync(
      join(dir, 'npx'),
      `#!/bin/sh
echo "\${PWD##*/} $*" >> "$CALLS"
echo "${canary}" >&2
case "$*" in
  *'wrangler deploy '*) echo "${canary}"; if [ "\${PWD##*/}" = "$FAIL" ]; then echo "$HINT" >&2; exit 1; fi;;
  *'deployments status '*) echo '{"versions":[{"percentage":'"\${WEIGHT:-100}"',"version_id":"11111111-1111-4111-8111-111111111111"}]}';;
  ${responses.join('\n  ')}
  *) exit 1;;
esac
`,
      { mode: 0o755 },
    );
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: {
        PATH: dir,
        CALLS: calls,
        DOCKER: '0',
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'deploy-production',
        GITHUB_REF: 'refs/heads/main',
        CLOUDFLARE_API_TOKEN: canary,
        CLOUDFLARE_ACCOUNT_ID: account,
        ...overrides,
      },
    });
    const output = stdout + stderr;
    expect(output).not.toContain(canary);
    expect(output).not.toContain(account);
    const log = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
    return { status, output, log, deploys: log.filter((call) => call.includes(' deploy ')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the production command', () => {
  it('checks its plan with no credentials, subprocesses or writes', () => {
    const result = run(['--dry-run'], { CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' });
    expect(result.status).toBe(0);
    expect(result.log).toEqual([]);
    expect(result.output).toContain('agentkit-swarm-preview-production');
  });

  it('never deploys outside the correct CI job and account, or with unrecognized flags', () => {
    for (const override of [
      { GITHUB_REF: 'refs/heads/dev' },
      { GITHUB_JOB: 'deploy-staging' },
      { GITHUB_ACTIONS: '' },
      { CLOUDFLARE_ACCOUNT_ID: 'other' },
      { CLOUDFLARE_API_TOKEN: '' },
    ])
      expect(run([], override)).toMatchObject({ status: 1, log: [] });
    for (const args of [
      ['--env', 'staging'],
      ['--check', '--dry-run'],
    ]) {
      expect(run(args)).toMatchObject({ status: 1, log: [] });
    }
    expect(run([], { DOCKER: '1' })).toMatchObject({ status: 1, log: ['docker'] });
  });

  it('requires the live gateway entrypoint at full traffic before the first write', () => {
    const result = run([], {}, (dir, state) => {
      if (dir === 'worker') state.script.named_handlers = [];
    });
    expect(result.status).toBe(1);
    expect(result.output).toContain('SwarmGatewayTools');
    expect(result.deploys).toEqual([]);
    expect(run([], { WEIGHT: '90' })).toMatchObject({ status: 1, deploys: [] });
  });

  it('deploys only the four production Workers in order and stops on a failed dependency', () => {
    const result = run([]);
    expect(result.output).toContain('Verified agentkit-swarm-preview-production');
    expect(result.status).toBe(0);
    expect(result.deploys).toEqual(
      ['github', 'sandbox', 'runtime', 'preview'].map(
        (name) => `swarm-${name} --no-install wrangler deploy --env production --config wrangler.jsonc`,
      ),
    );
    const failed = run([], { FAIL: 'swarm-sandbox' });
    expect(failed.status).toBe(1);
    expect(failed.deploys).toEqual(result.deploys.slice(0, 2));
  });

  it('passes App bindings only to the isolated GitHub Worker', () => {
    const result = run([], { SWARM_APP_FILE: '/tmp/app.json', SWARM_WEBHOOK_FILE: '/tmp/hook.json' });
    expect(result.status).toBe(0);
    expect(result.deploys[0]).toContain('swarm-github --no-install wrangler deploy');
    expect(result.deploys[0]).toContain('--secrets-file /tmp/app.json');
    expect(result.deploys.slice(1).join(' ')).not.toContain('--secrets-file');
    expect(result.log.join(' ')).not.toContain('hook.json');
  });

  it.each([
    ['failed to solve', 'Container image build failed.'],
    ['[code: 10000]', 'Authentication failed.'],
    ['ECONNRESET', 'Network failure.'],
    ['unknown failure', 'Check Cloudflare access and Worker status.'],
  ])('only emits a fixed diagnosis for %s', (hint, message) => {
    const result = run([], { FAIL: 'swarm-sandbox', HINT: hint + ' ' + canary });
    expect(result.status).toBe(1);
    expect(result.output).toContain('failed during deploy. ' + message);
    expect(result.deploys).toHaveLength(2);
  });

  it('checks all live dependencies without requiring CI, Docker or provisioned credentials on the Workers', () => {
    const result = run(['--check'], { GITHUB_ACTIONS: '', DOCKER: '1' });
    expect(result.status).toBe(0);
    expect(result.deploys).toEqual([]);
    expect(result.log.filter((line) => line.includes(' versions view '))).toHaveLength(5);
    expect(result.log).not.toContain('docker');
    expect(run(['--check'], { CLOUDFLARE_ACCOUNT_ID: 'other' })).toMatchObject({ status: 1, log: [] });
  });

  it('fails closed on missing, additional and cross-environment live bindings and missing exports', () => {
    const edits: ((state: Serving) => void)[] = [
      (state) => {
        state.script.named_handlers = [];
      },
      (state) => {
        state.bindings = state.bindings.filter((row) => row.name !== 'SWARM_AGENT');
      },
      (state) => {
        state.bindings = state.bindings.filter((row) => row.name !== 'GITHUB');
      },
      (state) => {
        state.bindings.push({ type: 'service', name: 'OTHER' });
      },
      (state) => {
        Object.assign(state.bindings.find((row) => row.name === 'GATEWAY') ?? {}, { service: 'agentkit-mcp-staging' });
      },
      (state) => {
        Object.assign(state.bindings.find((row) => row.name === 'GATEWAY') ?? {}, { entrypoint: 'SwarmOperator' });
      },
      (state) => {
        Object.assign(state.bindings.find((row) => row.name === 'SWARM_VERIFY') ?? {}, { text: 'off' });
      },
    ];
    for (const edit of edits) {
      const result = run(['--check'], {}, (dir, state) => {
        if (dir === 'swarm-runtime') edit(state);
      });
      expect(result.status).toBe(1);
      expect(result.deploys).toEqual([]);
    }
  });
});

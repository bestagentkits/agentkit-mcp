import { consoleChange } from '@agentkit-mcp/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { consoleOAuthScopes, createConsoleAuthorizationClient } from '../../core/src/console/authorization-server.js';
import { NAV, navListed, navLock, renewLink } from '../src/app/app.js';
import { parseRoute } from '../src/app/router.js';
import {
  EMPTY_SETUP,
  grantEnd,
  jobLabel,
  jobOutcome,
  jobStatus,
  KEEP_END,
  keepLinkedName,
  readOnlyRights,
  requestedJob,
  type SshTarget,
  sameRights,
  selectedRights,
  serviceStartsTicked,
  setupFiles,
  setupProblems,
  takeLinkedName,
} from '../src/app/ssh.js';

describe('SSH console', () => {
  it('shows SSH only when running and locks it without management access', () => {
    expect(parseRoute('/console/ssh')).toEqual({ page: 'ssh' });
    expect(parseRoute('/console/ssh/runner')).toEqual({ page: 'not_found' });
    const item = NAV.flatMap((s) => s.items).find((i) => i.path === '/ssh');
    if (!item) throw new Error('SSH navigation missing');
    const module = {
      id: 'ssh',
      status: 'active',
      enabled: true,
      servicePrincipals: false,
      enterprisePrincipals: false,
    };
    expect(navListed(item, undefined)).toBe(false);
    expect(navListed(item, [{ ...module, enabled: false }])).toBe(false);
    expect(navListed(item, [module])).toBe(true);
    expect(navLock(item, ['ssh:manage'], ['ssh:discover'])).toBeNull();
    const lock = navLock(item, ['ssh:approve'], ['ssh:discover']);
    expect(lock).toBe('needs ssh:manage');
    expect(renewLink(item, lock, [])).toBeNull();
    expect(renewLink(item, lock, ['ssh:manage'])).toContain('/console/login');
  });

  it('only proxies management changes and decisions', () => {
    const fields = (path: string) => consoleChange('POST', `/api/v1/ssh/${path}`)?.fields;
    expect(fields('pair')).toEqual([]);
    expect(fields('runners')).toEqual(['runnerId', 'action']);
    expect(fields('grants')).toEqual([
      'targetId',
      'clientId',
      'actions',
      'services',
      'read',
      'write',
      'replace',
      'export',
      'expiresAt',
    ]);
    expect(fields('decide')).toEqual(['jobId', 'decision']);
    expect(fields('revoke')).toEqual(['grantId']);
    for (const path of ['files', 'runner/poll', 'runner/complete', 'runner/pair', 'decide/extra']) {
      expect(consoleChange('POST', `/api/v1/ssh/${path}`)).toBeUndefined();
    }
  });

  it('starts services ticked, so one tick adds a service action without widening a grant', () => {
    expect(serviceStartsTicked(undefined, 'nginx')).toBe(true);
    const lookOnly = { actions: ['service.status'], services: ['nginx'], read: [], write: [], export: [] };
    expect(serviceStartsTicked(lookOnly, 'nginx')).toBe(true);
    expect(serviceStartsTicked(lookOnly, 'postgres')).toBe(false);
    expect(serviceStartsTicked({ ...lookOnly, actions: ['disk.usage'], services: undefined }, 'nginx')).toBe(true);
    expect(sameRights(lookOnly, { ...lookOnly })).toBe(true);
    expect(sameRights(lookOnly, { ...lookOnly, actions: ['service.status', 'service.restart'] })).toBe(false);
  });

  it('keeps the end time of access being updated unless another is chosen', () => {
    expect(grantEnd(KEEP_END, 5_000_000, 1_000)).toBe(5_000_000);
    expect(grantEnd('1', 5_000_000, 1_000)).toBe(3_601_000);
    expect(grantEnd('8', undefined, 0)).toBe(28_800_000);
  });

  it('says in plain words where a decided request stands', () => {
    expect(jobOutcome('queued')).toBe('It was approved and waits for the runner to pick it up.');
    for (const status of ['dispatched', 'cancel_requested', 'succeeded', 'failed', 'denied', 'expired', 'cancelled']) {
      expect(jobOutcome(status), status).not.toContain('receipt');
      expect(jobStatus(status), status).not.toContain('_');
    }
    expect(jobStatus('outcome_unknown')).toBe('result unknown');
  });

  it('restricts grants to the chosen server and includes read access for exports', () => {
    const target: SshTarget = {
      targetId: 'a',
      alias: 'Checkout',
      environment: 'staging',
      os: 'linux',
      hostKey: 'pinned',
      actions: [{ actionId: 'disk.usage' }, { actionId: 'system.summary' }],
      roots: [
        { rootId: 'logs', read: true, write: false, export: true },
        { rootId: 'inbox', read: false, write: true, export: false },
      ],
    };
    const form = new FormData();
    expect(selectedRights(target, form)).toEqual({ actions: [], read: [], write: [], export: [] });
    for (const value of ['logs', 'inbox', 'other']) {
      form.append('export', value);
      form.append('write', value);
    }
    form.append('actions', 'disk.usage');
    form.append('actions', 'unknown');
    expect(selectedRights(target, form)).toEqual({
      actions: ['disk.usage'],
      read: ['logs'],
      write: ['inbox'],
      export: ['logs'],
    });
  });

  it('requires explicit replacement on a managed root and includes the corresponding read and create rights', () => {
    const root = { rootId: 'project', read: true, write: true, export: false, replace: true };
    const target: SshTarget = {
      targetId: 'a',
      alias: 'Checkout',
      environment: 'staging',
      os: 'windows',
      hostKey: 'pinned',
      actions: [],
      roots: [
        { ...root, backend: 'managed' },
        { ...root, rootId: 'old' },
        { ...root, rootId: 'readonly', backend: 'managed', write: false },
        { ...root, rootId: 'create', backend: 'managed', replace: false },
      ],
    };
    const create = new FormData();
    create.append('write', 'project');
    expect(selectedRights(target, create)).toEqual({ actions: [], read: [], write: ['project'], export: [] });
    const form = new FormData();
    for (const value of ['project', 'old', 'readonly', 'create', 'unknown']) form.append('replace', value);
    expect(selectedRights(target, form)).toEqual({
      actions: [],
      read: ['project'],
      write: ['project'],
      replace: ['project'],
      export: [],
    });
  });

  it('permits only services shared by all selected actions and never silently chooses one', () => {
    const target: SshTarget = {
      targetId: 'a',
      alias: 'Checkout',
      environment: 'staging',
      os: 'linux',
      hostKey: 'pinned',
      actions: [
        { actionId: 'service.status', services: ['web', 'worker'] },
        { actionId: 'service.restart', services: ['worker', 'queue'] },
      ],
      roots: [],
    };
    const form = new FormData();
    form.append('actions', 'service.status');
    expect(selectedRights(target, form).services).toEqual([]);
    for (const id of ['web', 'worker', 'queue']) form.append('services', id);
    expect(selectedRights(target, form).services).toEqual(['web', 'worker']);
    form.append('actions', 'service.restart');
    expect(selectedRights(target, form).services).toEqual(['worker']);
    form.delete('actions');
    expect(selectedRights(target, form).services).toBeUndefined();
  });

  it('keeps older issuers usable and requests SSH decision scopes only when supported and enabled', async () => {
    const issuer = 'https://auth.example.org';
    const asked = async (enabled: boolean, supported?: string[]) => {
      const client = createConsoleAuthorizationClient({
        issuer,
        clientId: 'console',
        redirectUri: 'https://gateway.example.org/console/callback',
        resource: 'https://gateway.example.org/mcp',
        scopes: consoleOAuthScopes(false, false, enabled),
        fetch: async () =>
          Response.json({
            issuer,
            authorization_endpoint: `${issuer}/auth`,
            token_endpoint: `${issuer}/token`,
            scopes_supported: supported,
          }),
      });
      const url = new URL(await client.authorizeUrl({ state: 'state', codeChallenge: 'challenge' }));
      return url.searchParams.get('scope')?.split(' ');
    };
    const base = ['mcp:manage', 'observability:read'];
    const ssh = ['ssh:manage', 'ssh:approve'];
    expect(await asked(false, ssh)).toEqual(base);
    expect(await asked(true)).toEqual(base);
    expect(await asked(true, ['ssh:run'])).toEqual(base);
    expect(await asked(true, ['ssh:manage'])).toEqual(base);
    expect(await asked(true, ['ssh:discover'])).toEqual([...base, ...ssh]);
    expect(await asked(true, ssh)).toEqual([...base, ...ssh]);
  });
});

describe('SSH setup and approval links', () => {
  const input = {
    ...EMPTY_SETUP,
    name: 'Checkout API',
    address: '10.0.0.5:22',
    hostKey: `SHA256:${'A'.repeat(43)}`,
    services: 'web, worker web',
  };

  it('opens the page from an approval link', () => {
    expect(parseRoute('/console/ssh/requests/ssh_abc-1')).toEqual({ page: 'ssh' });
    expect(parseRoute('/console/ssh/requests')).toEqual({ page: 'not_found' });
    expect(requestedJob('/console/ssh/requests/ssh_abc-1')).toBe('ssh_abc-1');
    expect(requestedJob('/console/ssh')).toBeUndefined();
    expect(consoleChange('POST', '/api/v1/ssh/preapprovals')?.fields).toEqual([
      'grantId',
      'actionId',
      'serviceId',
      'definition',
      'approved',
    ]);
  });

  it('writes a runner configuration that names key paths only, with restart off until chosen', () => {
    expect(setupProblems(input)).toEqual([]);
    expect(setupProblems({ ...input, address: 'db.internal:22', hostKey: 'abc', services: 'a.service' })).toHaveLength(
      3,
    );
    const files = setupFiles('https://gateway.example.org', input);
    const config = JSON.parse(files.runner);
    expect(config).toMatchObject({ gateway: 'https://gateway.example.org' });
    expect(config.targets[0]).toMatchObject({
      targetId: 'checkout-api',
      roots: [],
      helper: { identityFile: '/etc/agentkit/operations' },
    });
    expect(config.targets[0].actions.map((a: { actionId: string }) => a.actionId)).toEqual([
      'system.summary',
      'disk.usage',
      'service.status',
    ]);
    expect(JSON.parse(files.helper).services.web).toEqual({ name: 'web', restart: false });
    expect(files.sshd).toContain('ForceCommand /usr/local/bin/ssh-runner helper /etc/agentkit/helper.json');
    expect(files.runner + files.helper + files.sshd).not.toContain('PRIVATE KEY');
    const restart = setupFiles('https://gateway.example.org', { ...input, restart: true });
    expect(JSON.parse(restart.runner).targets[0].actions).toHaveLength(4);
  });

  it('presets access that only looks', () => {
    const rights = readOnlyRights({
      targetId: 'a',
      alias: 'Checkout',
      environment: 'staging',
      os: 'linux',
      hostKey: 'pinned',
      actions: [
        { actionId: 'system.summary' },
        { actionId: 'service.status', services: ['web'] },
        { actionId: 'service.restart', services: ['web'] },
        { actionId: 'task.reindex' },
      ],
      roots: [{ rootId: 'logs', read: true, write: true, export: true, replace: true, backend: 'managed' }],
    });
    expect(rights).toEqual({
      actions: ['system.summary', 'service.status'],
      services: ['web'],
      read: ['logs'],
      write: [],
      export: [],
    });
  });

  it('words each request for a person', () => {
    const job = { jobId: 'j', targetId: 'a', clientId: 'c', status: 's', createdAt: 0, traceId: 't', deadline: 0 };
    expect(
      jobLabel({
        ...job,
        tool: 'ssh_run_action',
        actionId: 'service.restart',
        plan: { args: { params: { serviceId: 'web' } } },
      }),
    ).toBe('Restart web');
    expect(jobLabel({ ...job, tool: 'ssh_upload_file', plan: { args: { rootId: 'logs', path: 'a.txt' } } })).toBe(
      'Create logs/a.txt',
    );
    expect(jobLabel({ ...job, tool: 'ssh_read_file' })).toBe('Read a file');
  });
});

describe('a server name from a chat link', () => {
  const tab = () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    return stored;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('fills the name from the address, or keeps it through sign-in and reads it once', () => {
    tab();
    expect(takeLinkedName('?name=web%00%E2%80%AE-1')).toBe('web-1');
    keepLinkedName('/console/ssh', '?name=shop', 1000);
    expect(takeLinkedName('', 2000)).toBe('shop');
    expect(takeLinkedName('', 3000)).toBe('');
  });

  it('keeps nothing from another page, without a name, or for longer than a quarter hour', () => {
    const stored = tab();
    keepLinkedName('/console/databases/new', '?name=shop');
    keepLinkedName('/console/ssh', '?tab=x');
    expect(stored.size).toBe(0);
    keepLinkedName('/console/ssh', '?name=shop', 0);
    expect(takeLinkedName('', 16 * 60_000)).toBe('');
  });
});

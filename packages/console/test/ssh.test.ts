import { consoleChange } from '@agentkit-mcp/core';
import { describe, expect, it } from 'vitest';
import { consoleOAuthScopes, createConsoleAuthorizationClient } from '../../core/src/console/authorization-server.js';
import { NAV, navListed, navLock, renewLink } from '../src/app/app.js';
import { parseRoute } from '../src/app/router.js';
import { type SshTarget, selectedRights } from '../src/app/ssh.js';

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

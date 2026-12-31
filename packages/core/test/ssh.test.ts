import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { inputs } from '../src/modules/ssh/jobs.js';
import { expire } from '../src/modules/ssh/maintenance.js';
import { builtinSkillFiles } from '../src/skills/builtin-skills.js';
import { SSH_SKILL_FILES } from '../src/skills/ssh-skill-files.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { ensureSchema } from '../src/store/sql.js';
import { compactInputSchema } from '../src/tools/tool-listing.js';
import { KEYRING } from './gateway/gateway-harness.js';
import { connectClient, createTestApp } from './helpers.js';

const env = {
  MODULES: 'gateway,ssh',
  DATA_ENCRYPTION_KEYS: KEYRING,
  CONSOLE_OAUTH_CLIENT_ID: 'console',
  CONSOLE_ENABLED: 'true',
};
describe('SSH module', () => {
  it('bundles exactly the reviewed Markdown and only when enabled', () => {
    const off = builtinSkillFiles({ swarmEnabled: false });
    const on = builtinSkillFiles({ swarmEnabled: false, enabledModules: ['gateway', 'ssh'] });
    for (const [path, source] of Object.entries(SSH_SKILL_FILES)) {
      expect(readFileSync(fileURLToPath(new URL(`../src/skills/${path}`, import.meta.url)), 'utf8')).toBe(source);
      expect(off[path]).toBeUndefined();
      expect(on[path]).toBe(source);
    }
    expect(Object.keys(on).filter((k) => /^ssh-.*\/SKILL.md$/.test(k))).toHaveLength(2);
  });
  it('names params.serviceId in the compact tool list, which drops nested properties', () => {
    // Justified cast: a zod object converts to a JSON Schema object, which is what a listing carries.
    const schema = z.toJSONSchema(inputs.ssh_run_action) as Parameters<typeof compactInputSchema>[0];
    expect(compactInputSchema(schema).properties?.params).toMatchObject({
      description: expect.stringContaining('"serviceId"'),
    });
  });

  it('does not accept destination, credential, command or unsafe path parameters', () => {
    for (const field of ['address', 'proxy', 'username', 'privateKey', 'command', 'shell'])
      expect(
        inputs.ssh_run_action.safeParse({ targetId: 'demo', actionId: 'system.summary', [field]: 'x' }).success,
      ).toBe(false);
    for (const path of [
      '..',
      '/abs',
      'dir/../secret',
      'a\\b',
      'C:/file',
      'CON',
      'a//b',
      'a:b',
      'a.',
      'a\u0000b',
      '.ssh/config',
      'a~1/b',
    ])
      expect(inputs.ssh_read_file.safeParse({ targetId: 'demo', rootId: 'logs', path }).success, path).toBe(false);
  });
  it('requires an OAuth grant and excludes privileged console scopes from discovery', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const { issuer, fetchApp } = await createTestApp(env, { db });
    const metadata = await fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp');
    const { scopes_supported: scopes } = (await metadata.json()) as { scopes_supported: string[] };
    expect(scopes.filter((s) => s.startsWith('ssh:')).sort()).toEqual([
      'ssh:discover',
      'ssh:files:export',
      'ssh:files:read',
      'ssh:files:write',
      'ssh:run',
    ]);
    const missing = await connectClient(fetchApp, await issuer.sign({ scope: 'ssh:discover' }));
    try {
      expect((await missing.callTool({ name: 'ssh_list_targets', arguments: {} })).isError).toBe(true);
    } finally {
      await missing.close();
    }
    const auth = await issuer.sign({ scope: 'ssh:discover', grant_id: 'fixture' });
    const client = await connectClient(fetchApp, auth);
    try {
      expect(
        (await client.listTools()).tools
          .filter((t) => t.name.startsWith('ssh_'))
          .map((t) => t.name)
          .sort(),
      ).toEqual(['ssh_get_target', 'ssh_list_targets']);
      expect((await client.callTool({ name: 'ssh_list_targets', arguments: {} })).structuredContent).toMatchObject({
        targets: [],
        clientId: 'client-1',
        nextStep: expect.stringContaining('https://gw.test/console/ssh'),
      });
    } finally {
      await client.close();
    }
  });
  it('persists an interrupted receipt and never requeues a timed out dispatch', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    await db
      .prepare(
        "INSERT INTO ssh_jobs(id,issuer,owner,client,oauth,grant_id,runner,target,tool,effect,idem,request_hash,digest,status,created,deadline,trace,sent) VALUES('job','issuer','owner','agent','grant','g','runner','test','ssh_run_action','write','key','request','digest','dispatched',1,20,'trace',10)",
      )
      .run();
    await expire(db, 'owner', 'other', 21);
    expect((await db.prepare('SELECT status FROM ssh_jobs').first())?.status).toBe('dispatched');
    await expire(db, 'owner', 'issuer', 21);
    await expire(db, 'owner', 'issuer', 22);
    expect((await db.prepare('SELECT status FROM ssh_jobs').first())?.status).toBe('outcome_unknown');
    expect(
      (await db.prepare("SELECT target FROM audit_events WHERE action='ssh.job.interrupted'").all()).results,
    ).toEqual([{ target: 'job' }]);
  });
});

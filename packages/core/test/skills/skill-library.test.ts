import { describe, expect, it } from 'vitest';
import type { ArtifactStorage } from '../../src/artifacts/storage.js';
import type { Principal } from '../../src/auth/verifier.js';
import { MAX_LIBRARY_PACKAGES } from '../../src/skills/library-store.js';
import { createSkillLibrary, SkillLibraryError } from '../../src/skills/skill-library.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { createLibraryRegistry, PACKAGE } from './library-registry.js';

const SKILL = 'skill://acme/notes/SKILL.md';
const GUIDE = 'skill://acme/notes/references/guide.md';
const decoder = new TextDecoder();

function principal(subject: string): Principal {
  return { subject, clientId: 'client-1', scopes: ['skills:read'], kind: 'user' } as unknown as Principal;
}

function memoryStorage(): ArtifactStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    kind: 'filesystem',
    objects,
    async put(key, bytes) {
      objects.set(key, bytes.slice());
    },
    async read(key) {
      return objects.get(key)?.slice() ?? null;
    },
    async open() {
      return null;
    },
    async delete(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
}

async function setup(versions?: string[]) {
  const registry = await createLibraryRegistry(versions);
  const db = openNodeSqlite();
  await ensureSchema(db);
  const storage = memoryStorage();
  let clock = 1_000_000;
  const library = createSkillLibrary({ db, client: registry.client, storage, now: () => clock++ });
  return { registry, db, storage, library };
}

async function expectRefusal(promise: Promise<unknown>, code: SkillLibraryError['code']) {
  await expect(promise).rejects.toBeInstanceOf(SkillLibraryError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('skill library', () => {
  it('installs the latest stable release and serves it only to its owner', async () => {
    const { library } = await setup();
    const { installation, changed } = await library.install('user-1', PACKAGE);
    expect(changed).toBe(true);
    expect(installation).toMatchObject({
      identity: PACKAGE,
      version: '1.3.0',
      enabled: true,
      revision: 1,
      previous: [],
    });

    const [entry, ...rest] = await library.provider.list(principal('user-1'));
    expect(rest).toEqual([]);
    expect(entry?.uri).toBe(SKILL);
    expect(entry?.frontmatter.description).toBe('Notes skill 1.3.0.');
    const guide = await library.provider.read(GUIDE, principal('user-1'));
    expect(decoder.decode(guide?.bytes)).toBe('Guide for 1.3.0\n');

    expect(await library.provider.list(principal('user-2'))).toEqual([]);
    expect(await library.provider.read(GUIDE, principal('user-2'))).toBeUndefined();
    expect(await library.provider.list(undefined)).toEqual([]);
  });

  it('is idempotent per release and moves to another release on a second install', async () => {
    const { library } = await setup();
    await library.install('user-1', PACKAGE, '1.0.0');
    const again = await library.install('user-1', PACKAGE, '1.0.0');
    expect(again).toMatchObject({ changed: false, installation: { version: '1.0.0', revision: 1 } });
    const moved = await library.install('user-1', PACKAGE, '1.1.0');
    expect(moved).toMatchObject({ changed: true, installation: { version: '1.1.0', revision: 2 } });
    expect(moved.installation.previous.map((p) => p.version)).toEqual(['1.0.0']);
  });

  it('updates, keeps three earlier pins and rolls back to the most recent one', async () => {
    const { library, registry } = await setup(['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']);
    await library.install('user-1', PACKAGE, '1.0.0');
    for (const version of ['1.1.0', '1.2.0', '1.3.0']) await library.update('user-1', PACKAGE, version);
    const latest = await library.update('user-1', PACKAGE);
    expect(latest.version).toBe('1.4.0');
    expect(latest.previous.map((p) => p.version)).toEqual(['1.3.0', '1.2.0', '1.1.0']);

    const back = await library.rollback('user-1', PACKAGE, latest.revision);
    expect(back.version).toBe('1.3.0');
    expect(back.releaseDigest).toBe(registry.release('1.3.0')?.releaseDigest);
    expect(back.previous.map((p) => p.version)).toEqual(['1.4.0', '1.2.0', '1.1.0']);
    const [entry] = await library.provider.list(principal('user-1'));
    expect(entry?.frontmatter.description).toBe('Notes skill 1.3.0.');
  });

  it('refuses a rollback with no earlier pin and a change on a stale revision', async () => {
    const { library } = await setup();
    const { installation } = await library.install('user-1', PACKAGE, '1.0.0');
    await expectRefusal(library.rollback('user-1', PACKAGE), 'conflict');
    await library.update('user-1', PACKAGE, '1.1.0', installation.revision);
    await expectRefusal(library.setEnabled('user-1', PACKAGE, false, installation.revision), 'conflict');
    await expectRefusal(library.uninstall('user-1', PACKAGE, installation.revision), 'conflict');
  });

  it('stops serving a disabled package and forgets an uninstalled one', async () => {
    const { library } = await setup();
    await library.install('user-1', PACKAGE);
    const disabled = await library.setEnabled('user-1', PACKAGE, false);
    expect(disabled.enabled).toBe(false);
    expect(await library.provider.list(principal('user-1'))).toEqual([]);
    expect(await library.provider.read(GUIDE, principal('user-1'))).toBeUndefined();
    await library.setEnabled('user-1', PACKAGE, true);
    expect(await library.provider.list(principal('user-1'))).toHaveLength(1);
    await library.uninstall('user-1', PACKAGE);
    expect(await library.list('user-1')).toEqual([]);
    await expectRefusal(library.get('user-1', PACKAGE), 'not_found');
  });

  it('refuses reserved and malformed identities, unknown packages and non-SemVer versions', async () => {
    const { library } = await setup();
    await expectRefusal(library.install('user-1', '@agentkit/engineer'), 'invalid_request');
    await expectRefusal(library.install('user-1', 'acme/notes'), 'invalid_request');
    await expectRefusal(library.install('user-1', PACKAGE, 'latest'), 'invalid_request');
    await expectRefusal(library.install('user-1', PACKAGE, '9.9.9'), 'not_found');
    await expectRefusal(library.install('user-1', '@acme/missing'), 'not_found');
  });

  it('keeps serving installed skills from the stored manifest and bytes while SkillX is down', async () => {
    const { registry, db, storage, library } = await setup();
    await library.install('user-1', PACKAGE);
    await library.provider.read(GUIDE, principal('user-1'));
    expect(storage.objects.size).toBe(2);

    registry.state.offline = true;
    // A fresh instance (a restarted Worker) has no in-memory cache: it reads D1 and object storage.
    const restarted = createSkillLibrary({ db, client: registry.client, storage });
    const [entry] = await restarted.provider.list(principal('user-1'));
    expect(entry?.uri).toBe(SKILL);
    const guide = await restarted.provider.read(GUIDE, principal('user-1'));
    expect(decoder.decode(guide?.bytes)).toBe('Guide for 1.3.0\n');
    await expectRefusal(restarted.update('user-1', PACKAGE), 'registry_unavailable');
  });

  it('never serves stored bytes that no longer match the signed digest', async () => {
    const { registry, db, storage, library } = await setup();
    await library.install('user-1', PACKAGE);
    await library.provider.read(GUIDE, principal('user-1'));
    for (const key of storage.objects.keys()) storage.objects.set(key, new TextEncoder().encode('tampered!'));
    registry.state.offline = true;
    const restarted = createSkillLibrary({ db, client: registry.client, storage });
    // SKILL.md cannot be verified from storage or SkillX, so the package is left out, never served unverified.
    expect(await restarted.provider.list(principal('user-1'))).toEqual([]);
  });

  it(`caps a library at ${MAX_LIBRARY_PACKAGES} packages`, async () => {
    const { db, library } = await setup();
    const now = Date.now();
    for (let i = 0; i < MAX_LIBRARY_PACKAGES; i++) {
      await db
        .prepare(
          `INSERT INTO skill_installations (owner, identity, version, release_digest, enabled, previous, revision, installed_at, updated_at)
           VALUES ('user-1', ?, '1.0.0', ?, 0, '[]', 1, ?, ?)`,
        )
        .bind(`@filler/p${i}`, `sha256:${'0'.repeat(64)}`, now, now)
        .run();
    }
    await expectRefusal(library.install('user-1', PACKAGE), 'limit_reached');
    expect((await library.install('user-2', PACKAGE)).changed).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import type { ArtifactStorage } from '../../src/artifacts/storage.js';
import type { Principal } from '../../src/auth/verifier.js';
import { countInstallations, MAX_LIBRARY_PACKAGES } from '../../src/skills/library-store.js';
import {
  createSkillLibrary,
  LIBRARY_COLD_BUILDS_PER_LIST,
  LIBRARY_REVERIFY_MS,
  SkillLibraryError,
} from '../../src/skills/skill-library.js';
import { sha256Hex } from '../../src/skillx/index.js';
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
  const clock = { at: 1_000_000 };
  const work: Promise<unknown>[] = [];
  const library = createSkillLibrary({
    db,
    client: registry.client,
    storage,
    now: () => clock.at,
    background: (promise) => work.push(promise),
  });
  /** Wait for every build and re-check handed to the background hook so far. */
  const settle = async () => {
    while (work.length > 0) await Promise.allSettled(work.splice(0));
  };
  return { registry, db, storage, library, clock, work, settle };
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

  it('serves the projected AgentKit skill with matching resource metadata after an offline restart', async () => {
    const identity = '@bestagentkits/plan';
    const version = '0.1.0';
    const uri = 'skill://bestagentkits/plan/SKILL.md';
    const guide = 'skill://bestagentkits/plan/references/guide.md';
    const owner = principal('user-1');
    const otherOwner = principal('user-2');
    const { db, library, registry, storage } = await setup([]);
    const release = await registry.publish(identity, version, version, 'ak:plan');
    const { installation } = await library.install('user-1', identity, version, {
      expectedDigest: release.releaseDigest,
    });
    expect(installation).toMatchObject({ identity, version, releaseDigest: release.releaseDigest });
    expect(await library.provider.list(owner)).toMatchObject([{ uri, frontmatter: { name: 'plan' } }]);
    expect((await library.provider.read(guide, owner))?.bytes).toEqual(release.files.get('references/guide.md'));

    registry.state.offline = true;
    const restarted = createSkillLibrary({ db, client: registry.client, storage });
    const entry = await restarted.provider.get(uri, owner);
    const document = await restarted.provider.read(uri, owner);
    const reference = await restarted.provider.read(guide, owner);
    if (!entry || entry.resources === 'dynamic' || !document || !reference) {
      throw new Error('Missing projected skill resources');
    }
    expect(entry.frontmatter.name).toBe('plan');
    expect(decoder.decode(document.bytes)).toBe(
      '---\nname: plan\ndescription: Notes skill 0.1.0.\n---\n# Notes 0.1.0\n',
    );
    expect(reference.bytes).toEqual(release.files.get('references/guide.md'));
    expect(entry.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri,
          digest: `sha256:${await sha256Hex(document.bytes)}`,
          size: document.bytes.length,
        }),
        expect.objectContaining({
          uri: guide,
          digest: `sha256:${await sha256Hex(reference.bytes)}`,
          size: reference.bytes.length,
        }),
      ]),
    );
    expect((await restarted.get('user-1', identity)).releaseDigest).toBe(release.releaseDigest);
    expect(await restarted.provider.list(otherOwner)).toEqual([]);
    expect(await restarted.provider.get(uri, otherOwner)).toBeUndefined();
    expect(await restarted.provider.read(uri, otherOwner)).toBeUndefined();
    expect(await restarted.provider.read(uri, undefined)).toBeUndefined();
  });

  it.each([
    ['@bestagentkits/plan', 'ak:other'],
    ['@acme/plan', 'ak:plan'],
  ])('refuses the signed skill %s with frontmatter name %s', async (identity, name) => {
    const { library, registry } = await setup([]);
    const version = '0.1.0';
    await registry.publish(identity, version, version, name);
    await expectRefusal(library.install('user-1', identity, version), 'release_unusable');
    expect(await library.list('user-1')).toEqual([]);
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

  it('refuses a stale create-only install without moving the current pin', async () => {
    const { library, registry } = await setup();
    const { installation } = await library.install('user-1', PACKAGE, '1.3.0');
    const requests = registry.calls.length;
    await expectRefusal(library.install('user-1', PACKAGE, '1.0.0', { createOnly: true }), 'conflict');
    expect(registry.calls).toHaveLength(requests);
    expect(await library.get('user-1', PACKAGE)).toEqual(installation);
  });

  it('accepts only one concurrent create-only request even for the same pin', async () => {
    const { library } = await setup();
    const create = () => library.install('user-1', PACKAGE, '1.0.0', { createOnly: true });
    const results = await Promise.allSettled([create(), create()]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'conflict', status: 409 },
    });
    expect(await library.get('user-1', PACKAGE)).toMatchObject({ revision: 1, previous: [] });
  });

  it('compares the reviewed digest with the signed manifest before storing or changing a pin', async () => {
    const { library, registry, storage } = await setup();
    const reviewed = registry.release('1.0.0');
    const next = registry.release('1.1.0');
    if (!reviewed || !next) throw new Error('Missing signed test releases');
    const expectedDigest = reviewed.releaseDigest;
    await expectRefusal(library.install('user-1', PACKAGE, '1.1.0', { expectedDigest }), 'conflict');
    expect(storage.objects.size).toBe(0);
    expect(await library.list('user-1')).toEqual([]);
    const { installation } = await library.install('user-1', PACKAGE, '1.0.0', { createOnly: true, expectedDigest });
    await registry.publish(PACKAGE, '1.1.0', 'replacement');
    await expectRefusal(
      library.update('user-1', PACKAGE, '1.1.0', installation.revision, next.releaseDigest),
      'conflict',
    );
    expect(await library.get('user-1', PACKAGE)).toEqual(installation);
    const updated = await library.update(
      'user-1',
      PACKAGE,
      '1.1.0',
      installation.revision,
      registry.release('1.1.0')?.releaseDigest,
    );
    expect(updated.installation).toMatchObject({ version: '1.1.0', revision: 2 });
  });

  it('updates, keeps three earlier pins and rolls back to the most recent one', async () => {
    const { library, registry } = await setup(['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']);
    await library.install('user-1', PACKAGE, '1.0.0');
    for (const version of ['1.1.0', '1.2.0', '1.3.0']) await library.update('user-1', PACKAGE, version);
    const { installation: latest } = await library.update('user-1', PACKAGE);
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
    expect(disabled).toMatchObject({ changed: true, installation: { enabled: false } });
    expect((await library.setEnabled('user-1', PACKAGE, false)).changed).toBe(false);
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
    await expectRefusal(library.install('user-1', '@agentkit/engineer'), 'entitlement_required');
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
  it('keeps two packages with identical files apart', async () => {
    const { library, registry } = await setup(['1.0.0']);
    // Same files, so the same release digest, under another package and version.
    const twin = await registry.publish('@other/notes', '2.0.0', '1.0.0');
    expect(twin.releaseDigest).toBe(registry.release('1.0.0')?.releaseDigest);
    await library.install('user-a', PACKAGE, '1.0.0');
    await library.install('user-b', '@other/notes', '2.0.0');
    expect((await library.provider.list(principal('user-a'))).map((e) => e.uri)).toEqual([SKILL]);
    expect((await library.provider.list(principal('user-b'))).map((e) => e.uri)).toEqual([
      'skill://other/notes/SKILL.md',
    ]);
    expect(await library.provider.read(GUIDE, principal('user-b'))).toBeUndefined();
  });

  it('treats a release with identical files but another version as a change', async () => {
    const { library, registry } = await setup(['1.0.0']);
    await registry.publish(PACKAGE, '1.0.1', '1.0.0');
    await library.install('user-1', PACKAGE, '1.0.0');
    const moved = await library.update('user-1', PACKAGE, '1.0.1');
    expect(moved).toMatchObject({
      changed: true,
      installation: { version: '1.0.1', previous: [{ version: '1.0.0' }] },
    });
    expect((await library.update('user-1', PACKAGE, '1.0.1')).changed).toBe(false);
  });

  it('stops serving a release SkillX quarantines once the re-verification answers', async () => {
    const { library, registry, clock, settle } = await setup(['1.0.0']);
    await library.install('user-1', PACKAGE, '1.0.0');
    expect(await library.provider.list(principal('user-1'))).toHaveLength(1);
    registry.state.quarantined.add(registry.release('1.0.0')?.releaseDigest ?? '');
    expect(await library.provider.list(principal('user-1'))).toHaveLength(1);
    clock.at += LIBRARY_REVERIFY_MS;
    // The listing that finds the build due starts the re-check and serves the build meanwhile.
    await library.provider.list(principal('user-1'));
    await settle();
    expect(await library.provider.list(principal('user-1'))).toEqual([]);
    expect(await library.provider.read(GUIDE, principal('user-1'))).toBeUndefined();
  });

  it('installs two packages with identical files at the same version', async () => {
    const { library, registry } = await setup(['1.0.0']);
    const twin = await registry.publish('@other/notes', '1.0.0', '1.0.0');
    expect(twin.releaseDigest).toBe(registry.release('1.0.0')?.releaseDigest);
    await library.install('user-a', PACKAGE, '1.0.0');
    await library.install('user-b', '@other/notes', '1.0.0');
    expect((await library.provider.list(principal('user-a'))).map((e) => e.uri)).toEqual([SKILL]);
    expect((await library.provider.list(principal('user-b'))).map((e) => e.uri)).toEqual([
      'skill://other/notes/SKILL.md',
    ]);
    const read = await library.provider.read('skill://other/notes/SKILL.md', principal('user-b'));
    expect(decoder.decode(read?.bytes)).toContain('name: notes');
  });

  it('keeps serving installed skills while a re-check waits on a hanging SkillX', async () => {
    const { library, registry, clock, settle } = await setup(['1.0.0']);
    await library.install('user-1', PACKAGE, '1.0.0');
    registry.state.hang = true;
    clock.at += LIBRARY_REVERIFY_MS;
    const started = Date.now();
    expect((await library.provider.list(principal('user-1'))).map((e) => e.uri)).toEqual([SKILL]);
    expect(await library.provider.get(SKILL, principal('user-1'))).toMatchObject({ uri: SKILL });
    // SKILL.md was read and verified at install, so it is served from the verified bytes.
    expect(decoder.decode((await library.provider.read(SKILL, principal('user-1')))?.bytes)).toContain('# Notes 1.0.0');
    expect(Date.now() - started).toBeLessThan(1_000);
    // The re-check fails like a dropped connection: the verified build keeps serving.
    registry.unhang();
    await settle();
    expect(await library.provider.list(principal('user-1'))).toHaveLength(1);
  });

  it('never lets concurrent installs overshoot the cap', async () => {
    const { db, library, registry } = await setup(['1.0.0']);
    for (const slug of ['a', 'b', 'c']) await registry.publish(`@acme/${slug}`, '1.0.0');
    const now = Date.now();
    for (let i = 0; i < MAX_LIBRARY_PACKAGES - 1; i++) {
      await db
        .prepare(
          `INSERT INTO skill_installations (owner, identity, version, release_digest, enabled, previous, revision, installed_at, updated_at)
           VALUES ('user-1', ?, '1.0.0', ?, 0, '[]', 1, ?, ?)`,
        )
        .bind(`@filler/p${i}`, `sha256:${'0'.repeat(64)}`, now, now)
        .run();
    }
    const results = await Promise.allSettled(['a', 'b', 'c'].map((slug) => library.install('user-1', `@acme/${slug}`)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(
      ['limit_reached', 'limit_reached'],
    );
    expect(await countInstallations(db, 'user-1')).toBe(MAX_LIBRARY_PACKAGES);
  });

  it('builds a bounded number of cold releases per listing and serves the rest on later ones', async () => {
    const { db, registry, library, storage } = await setup(['1.0.0']);
    const slugs = Array.from({ length: LIBRARY_COLD_BUILDS_PER_LIST + 3 }, (_, i) => `s${i}`);
    for (const slug of slugs) {
      await registry.publish(`@acme/${slug}`, '1.0.0');
      await library.install('user-1', `@acme/${slug}`);
    }
    const restarted = createSkillLibrary({ db, client: registry.client, storage });
    expect(await restarted.provider.list(principal('user-1'))).toHaveLength(LIBRARY_COLD_BUILDS_PER_LIST);
    expect(await restarted.provider.list(principal('user-1'))).toHaveLength(slugs.length);
  });
});

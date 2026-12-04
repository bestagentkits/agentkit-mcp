import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/auth/verifier.js';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createCompositeSkillProvider } from '../src/skills/composite-skill-provider.js';
import { createStaticSkillProvider, type SkillProvider } from '../src/skills/skill-provider.js';
import { createSkillxSkillProvider, SkillxClient } from '../src/skillx/index.js';
import { base64ToBytes, fixtureTrust, json, KEYS_OK, stubFetch } from './skillx/fixture-helpers.js';
import v1 from './skillx/fixtures/release-manifest-v1.json' with { type: 'json' };

const guardrails = v1.valid[0];
if (!guardrails) throw new Error('fixture is missing a valid manifest');
const ID = guardrails.manifest.identity;
const SX_BASE = 'skill://publisher/review-guardrails/';
const contents: Record<string, string> = Object.fromEntries(
  Object.entries(guardrails.fileContentsBase64).filter((e): e is [string, string] => typeof e[1] === 'string'),
);

/** A stub SkillX serving the guardrails fixture; `down.value` turns it into an outage answering 503. */
function registry() {
  const down = { value: false };
  const stub = stubFetch((url) => {
    if (down.value) return json({ error: { code: 'unavailable', message: 'down' } }, 503);
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/v1/keys') return json(KEYS_OK);
    if (path === `/api/v1/packages/${ID}/releases`) {
      return json({ identity: ID, releases: [{ version: '1.2.0', channel: 'stable', state: 'published' }] });
    }
    if (path === `/api/v1/packages/${ID}/releases/1.2.0`) return new Response(guardrails?.document);
    const file = /\/files\/(.+)$/s.exec(path)?.[1];
    if (file && contents[file]) return new Response(base64ToBytes(contents[file]));
    return json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });
  return { ...stub, down };
}

function skillxProvider(stub: ReturnType<typeof registry>, onError?: (id: string, error: unknown) => void) {
  const client = new SkillxClient({ fetch: stub.fetch, trust: fixtureTrust(), sleep: async () => {} });
  return createSkillxSkillProvider({ client, packages: [ID], refreshMs: 0, ...(onError ? { onError } : {}) });
}

function skillMd(name: string, body = 'Body.'): string {
  return `---\nname: ${name}\ndescription: Test skill ${name}.\n---\n${body}\n`;
}

const builtins = () => createStaticSkillProvider(BUILTIN_SKILL_FILES);

describe('composite skill provider', () => {
  it('lists built-ins first, then SkillX packages with their signed digests', async () => {
    const builtin = await builtins();
    const composite = createCompositeSkillProvider({ providers: [builtin, skillxProvider(registry())] });
    const entries = await composite.list(undefined);
    const builtinUris = (await builtin.list(undefined)).map((e) => e.uri);
    expect(entries.map((e) => e.uri)).toEqual([...builtinUris, `${SX_BASE}SKILL.md`]);

    const sx = await composite.get(`${SX_BASE}SKILL.md`, undefined);
    if (!sx || sx.resources === 'dynamic') throw new Error('expected the SkillX entry with static resources');
    const signed = new Set(guardrails.manifest.files.map((f) => `sha256:${f.sha256}`));
    for (const resource of sx.resources) {
      expect(signed.has(resource.digest)).toBe(true);
      const file = await composite.read(resource.uri, undefined);
      expect(file?.bytes.length).toBe(resource.size);
    }
    const commits = await composite.read('skill://conventional-commits/SKILL.md', undefined);
    expect(new TextDecoder().decode(commits?.bytes)).toContain('# Conventional Commits');
    expect(await composite.read('skill://unknown/SKILL.md', undefined)).toBeUndefined();
  });

  it('keeps the earlier source on an exact URI collision', async () => {
    const first = await createStaticSkillProvider({ 'dup/SKILL.md': skillMd('dup', 'first') });
    const second = await createStaticSkillProvider({ 'dup/SKILL.md': skillMd('dup', 'second') });
    const onShadowed = vi.fn();
    const composite = createCompositeSkillProvider({ providers: [first, second], onShadowed });
    expect(await composite.list(undefined)).toHaveLength(1);
    await composite.list(undefined);
    const read = await composite.read('skill://dup/SKILL.md', undefined);
    expect(new TextDecoder().decode(read?.bytes)).toContain('first');
    expect(await composite.get('skill://dup/SKILL.md', undefined)).toEqual((await first.list(undefined))[0]);
    expect(onShadowed).toHaveBeenCalledTimes(1);
    expect(onShadowed).toHaveBeenCalledWith('skill://dup/SKILL.md', 1);
  });

  it('drops a SkillX skill whose URI space sits inside a built-in skill', async () => {
    const builtin = await createStaticSkillProvider({ 'publisher/SKILL.md': skillMd('publisher') });
    const onShadowed = vi.fn();
    const composite = createCompositeSkillProvider({ providers: [builtin, skillxProvider(registry())], onShadowed });
    expect((await composite.list(undefined)).map((e) => e.uri)).toEqual(['skill://publisher/SKILL.md']);
    expect(await composite.get(`${SX_BASE}SKILL.md`, undefined)).toBeUndefined();
    // The built-in owns the whole prefix, so the SkillX bytes are never served under it.
    expect(await composite.read(`${SX_BASE}SKILL.md`, undefined)).toBeUndefined();
    expect(onShadowed).toHaveBeenCalledWith(`${SX_BASE}SKILL.md`, 1);
  });

  it('serves the built-ins during a SkillX outage and picks the package up once SkillX recovers', async () => {
    const stub = registry();
    stub.down.value = true;
    const packageErrors: string[] = [];
    const composite = createCompositeSkillProvider({
      providers: [await builtins(), skillxProvider(stub, (id) => packageErrors.push(id))],
    });
    const during = await composite.list(undefined);
    expect(during.map((e) => e.uri)).not.toContain(`${SX_BASE}SKILL.md`);
    expect(during.length).toBeGreaterThanOrEqual(5);
    expect(packageErrors).toEqual([ID]);

    stub.down.value = false;
    expect((await composite.list(undefined)).map((e) => e.uri)).toContain(`${SX_BASE}SKILL.md`);
  });

  it('skips a slow source for the cooldown, then tries it again', async () => {
    let clock = 0;
    let calls = 0;
    const hanging: SkillProvider = {
      list: () => {
        calls++;
        return new Promise(() => {});
      },
      get: async () => undefined,
      read: async () => undefined,
    };
    const onError = vi.fn();
    const composite = createCompositeSkillProvider({
      providers: [await builtins(), hanging],
      listTimeoutMs: 5,
      cooldownMs: 1_000,
      onError,
      now: () => clock,
    });
    expect((await composite.list(undefined)).length).toBeGreaterThanOrEqual(5);
    expect(onError).toHaveBeenCalledWith(1, expect.any(Error));
    clock = 500;
    await composite.list(undefined);
    expect(calls).toBe(1);
    clock = 1_001;
    await composite.list(undefined);
    expect(calls).toBe(2);
  });

  it('skips a source that throws, even synchronously, and keeps serving the others', async () => {
    const broken: SkillProvider = {
      list: () => {
        throw new Error('boom');
      },
      get: async () => undefined,
      read: async () => undefined,
    };
    const onError = vi.fn();
    const composite = createCompositeSkillProvider({ providers: [await builtins(), broken], onError });
    expect((await composite.list(undefined)).map((e) => e.uri)).toContain('skill://conventional-commits/SKILL.md');
    expect(await composite.get('skill://missing/SKILL.md', undefined)).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBeInstanceOf(Error);
  });

  it('answers get and read for a built-in without listing later sources', async () => {
    const later = vi.fn(() => new Promise<never>(() => {}));
    const hanging: SkillProvider = { list: later, get: async () => undefined, read: async () => undefined };
    const composite = createCompositeSkillProvider({ providers: [await builtins(), hanging], listTimeoutMs: 60_000 });
    const uri = 'skill://conventional-commits/SKILL.md';
    expect((await composite.get(uri, undefined))?.uri).toBe(uri);
    expect((await composite.read(uri, undefined))?.bytes.length).toBeGreaterThan(0);
    expect(later).not.toHaveBeenCalled();
  });

  it('passes the caller through so a source can hide entries per principal', async () => {
    const principal: Principal = {
      subject: 'user-1',
      clientId: 'client-1',
      scopes: ['skills:read'],
      expiresAt: 0,
      kind: 'user',
    };
    const seen: unknown[] = [];
    const spy: SkillProvider = {
      list: async (p) => {
        seen.push(p);
        return [];
      },
      get: async () => undefined,
      read: async () => undefined,
    };
    await createCompositeSkillProvider({ providers: [spy] }).list(principal);
    expect(seen).toEqual([principal]);
  });
});

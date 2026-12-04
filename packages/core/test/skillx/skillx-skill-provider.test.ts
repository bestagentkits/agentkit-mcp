import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSkillxSkillProvider,
  DigestCache,
  parsePackageRef,
  SkillxClient,
  SkillxError,
  type SkillxSkillProviderOptions,
} from '../../src/skillx/index.js';
import { base64ToBytes, fixtureTrust, json, KEYS_OK, stubFetch } from './fixture-helpers.js';
import v1 from './fixtures/release-manifest-v1.json' with { type: 'json' };

const guardrails = v1.valid[0];
const tiny = v1.valid[1];
if (!guardrails || !tiny) throw new Error('fixture is missing valid manifests');
const ID = guardrails.manifest.identity;
const contents: Record<string, string> = Object.fromEntries(
  Object.entries(guardrails.fileContentsBase64).filter((e): e is [string, string] => typeof e[1] === 'string'),
);
const BASE = 'skill://publisher/review-guardrails/';
const REFERENCE = 'references/café & notes .md';

/** A stub SkillX serving the guardrails and tiny fixture releases, with per-test overrides. */
type Override = (url: URL) => Response | undefined | Promise<Response | undefined>;

function registry(override?: Override) {
  const stub = stubFetch(async (url) => {
    const answer = await override?.(url);
    if (answer) return answer;
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/v1/keys') return json(KEYS_OK);
    if (path === `/api/v1/packages/${ID}/releases`) {
      return json({ identity: ID, releases: [{ version: '1.2.0', channel: 'stable', state: 'published' }] });
    }
    const digestPath = `/api/v1/releases/${guardrails?.manifest.releaseDigest}/manifest`;
    if (path === `/api/v1/packages/${ID}/releases/1.2.0` || path === digestPath)
      return new Response(guardrails?.document);
    if (path === `/api/v1/packages/${tiny?.manifest.identity}/releases/0.1.0-beta.1`)
      return new Response(tiny?.document);
    const file = /\/files\/(.+)$/s.exec(path)?.[1];
    if (file && contents[file]) return new Response(base64ToBytes(contents[file]));
    return json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });
  return stub;
}

function provider(
  stub: ReturnType<typeof registry>,
  options: Partial<SkillxSkillProviderOptions> = {},
): ReturnType<typeof createSkillxSkillProvider> {
  const client = new SkillxClient({ fetch: stub.fetch, trust: fixtureTrust(), sleep: async () => {} });
  return createSkillxSkillProvider({ client, packages: [ID], ...options });
}

/**
 * The refresh deadline is a timer, so a test that crosses it fakes setTimeout and fires the deadline
 * explicitly. A real 20 ms deadline would also expire under a loaded host while a newer refresh is
 * still verifying, and the listing would then serve nothing instead of that refresh's result.
 */
function fakeDeadlineTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

describe('SkillX skill provider', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists the verified release with signed digests and serves matching bytes', async () => {
    const stub = registry();
    const p = provider(stub);
    const [entry, ...rest] = await p.list(undefined);
    expect(rest).toEqual([]);
    expect(entry?.uri).toBe(`${BASE}SKILL.md`);
    expect(entry?.frontmatter.name).toBe('review-guardrails');
    if (!entry || entry.resources === 'dynamic') throw new Error('expected static resources');
    const byDigest = Object.fromEntries(guardrails.manifest.files.map((f) => [`sha256:${f.sha256}`, f]));
    expect(entry.resources).toHaveLength(2);
    for (const resource of entry.resources) {
      const file = byDigest[resource.digest];
      expect(file?.size).toBe(resource.size);
      const read = await p.read(resource.uri, undefined);
      expect(read?.bytes).toEqual(base64ToBytes(contents[file?.path ?? ''] ?? ''));
    }
    expect(await p.get(`${BASE}SKILL.md`, undefined)).toEqual(entry);
  });

  it('never lists or requests declared scripts', async () => {
    const stub = registry();
    const p = provider(stub);
    expect(await p.read(`${BASE}scripts/check.sh`, undefined)).toBeUndefined();
    await p.list(undefined);
    expect(stub.calls.some((c) => c.url.includes('scripts'))).toBe(false);
  });

  it('caches verified bytes by digest and fetches a file at most once', async () => {
    const stub = registry();
    const p = provider(stub);
    const uri = `${BASE}${REFERENCE.split('/').map(encodeURIComponent).join('/')}`;
    const entries = await p.list(undefined);
    const resource =
      entries[0]?.resources === 'dynamic' ? undefined : entries[0]?.resources.find((r) => r.uri !== `${BASE}SKILL.md`);
    expect(resource).toBeDefined();
    const first = await p.read(resource?.uri ?? uri, undefined);
    first?.bytes.fill(0);
    const second = await p.read(resource?.uri ?? uri, undefined);
    expect(second?.bytes).toEqual(base64ToBytes(contents[REFERENCE] ?? ''));
    expect(stub.calls.filter((c) => c.url.includes('/files/references'))).toHaveLength(1);
  });

  it('refuses a file whose bytes do not match the manifest', async () => {
    const stub = registry((url) => (url.pathname.includes('/files/references') ? new Response('tampered') : undefined));
    const p = provider(stub);
    const entries = await p.list(undefined);
    const resources = entries[0]?.resources === 'dynamic' ? [] : (entries[0]?.resources ?? []);
    const reference = resources.find((r) => r.uri.includes('references'));
    await expect(p.read(reference?.uri ?? '', undefined)).rejects.toMatchObject({ code: 'source.untrusted' });
  });

  it('resolves pinned versions and digests, and skips a package that cannot be projected', async () => {
    const errors: string[] = [];
    const stub = registry();
    const p = provider(stub, {
      packages: [`${ID}@1.2.0@${guardrails.manifest.releaseDigest}`, `${tiny.manifest.identity}@0.1.0-beta.1`],
      onError: (identity) => errors.push(identity),
    });
    stub.calls.length = 0;
    const entries = await p.list(undefined);
    expect(entries.map((e) => e.uri)).toEqual([`${BASE}SKILL.md`]);
    // The tiny fixture's frontmatter name differs from its slug, which Skills over MCP refuses.
    expect(errors).toEqual([tiny.manifest.identity]);
  });

  it('refuses hidden packages on list, get and read alike', async () => {
    const p = provider(registry(), { isAllowed: () => false });
    expect(await p.list(undefined)).toEqual([]);
    expect(await p.get(`${BASE}SKILL.md`, undefined)).toBeUndefined();
    expect(await p.read(`${BASE}SKILL.md`, undefined)).toBeUndefined();
  });

  it('keeps the verified release while offline and drops it once revoked', async () => {
    let now = 0;
    let answer: Response | undefined;
    const stub = registry((url) => (url.pathname.includes('/releases') ? answer?.clone() : undefined));
    const p = provider(stub, { now: () => now, onError: () => {} });
    expect(await p.list(undefined)).toHaveLength(1);
    now += 61_000;
    answer = new Response(null, { status: 503 });
    expect(await p.list(undefined)).toHaveLength(1);
    now += 61_000;
    answer = json({ error: { code: 'release_yanked' } }, 410);
    expect(await p.list(undefined)).toHaveLength(0);
  });

  it('retries a failing package once per refresh interval, not on every request', async () => {
    let now = 0;
    const stub = registry((url) =>
      url.pathname.includes('/releases') ? new Response(null, { status: 404 }) : undefined,
    );
    const p = provider(stub, { now: () => now, onError: () => {} });
    expect(await p.list(undefined)).toEqual([]);
    const afterFirst = stub.calls.length;
    await p.list(undefined);
    await p.list(undefined);
    expect(stub.calls.length).toBe(afterFirst);
    now += 61_000;
    await p.list(undefined);
    expect(stub.calls.length).toBeGreaterThan(afterFirst);
  });

  it('abandons a refresh that never settles once its deadline passes', async () => {
    let now = 0;
    let hang = true;
    const stub = registry((url) =>
      hang && url.pathname.includes('/releases') ? new Promise<never>(() => {}) : undefined,
    );
    fakeDeadlineTimers();
    const p = provider(stub, { now: () => now, refreshDeadlineMs: 20, onError: () => {} });
    // A cancelled runtime fetch leaves the shared refresh pending forever; callers stop waiting at the deadline.
    const waiting = p.list(undefined);
    await vi.advanceTimersByTimeAsync(20);
    expect(await waiting).toEqual([]);
    hang = false;
    now += 20;
    // The newer refresh is awaited until it settles: its deadline timer is never advanced.
    expect(await p.list(undefined)).toHaveLength(1);
  });

  it('ignores an abandoned refresh that settles after a newer one', async () => {
    let now = 0;
    let release: ((r: Response) => void) | undefined;
    let first = true;
    const stub = registry((url) => {
      if (!url.pathname.includes('/releases')) return undefined;
      if (!first) return undefined;
      first = false;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const refreshes: Promise<void>[] = [];
    fakeDeadlineTimers();
    const p = provider(stub, {
      now: () => now,
      refreshDeadlineMs: 20,
      onError: () => {},
      onRefresh: (refresh) => refreshes.push(refresh),
    });
    const waiting = p.list(undefined);
    await vi.advanceTimersByTimeAsync(20);
    expect(await waiting).toEqual([]);
    now += 20;
    expect(await p.list(undefined)).toHaveLength(1);
    expect(refreshes).toHaveLength(2);
    release?.(json({ error: { code: 'not_found', message: 'gone' } }, 404));
    // Wait for the abandoned refresh itself to settle, so its late failure has had its chance to land.
    await refreshes[0];
    expect(await p.list(undefined)).toHaveLength(1);
  });

  it('still lists when the refresh hook throws', async () => {
    const p = provider(registry(), {
      onRefresh: () => {
        throw new Error('request already ended');
      },
    });
    expect(await p.list(undefined)).toHaveLength(1);
  });

  it('parses package references', () => {
    expect(parsePackageRef('@a/b')).toEqual({ identity: '@a/b' });
    expect(parsePackageRef(`@a/b@1.0.0@sha256:${'0'.repeat(64)}`)).toEqual({
      identity: '@a/b',
      version: '1.0.0',
      digest: `sha256:${'0'.repeat(64)}`,
    });
    expect(() => parsePackageRef('a/b')).toThrow(SkillxError);
    expect(() => parsePackageRef(`@a/b@sha256:${'0'.repeat(64)}`)).toThrow(SkillxError);
  });
});

describe('verified-bytes cache', () => {
  it('evicts least recently used blobs to stay within its byte and entry bounds', () => {
    const cache = new DigestCache(10, 2);
    cache.set('a', new Uint8Array(4));
    cache.set('b', new Uint8Array(4));
    cache.get('a');
    cache.set('c', new Uint8Array(4));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    cache.set('huge', new Uint8Array(11));
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.size.bytes).toBeLessThanOrEqual(10);
    expect(() => new DigestCache(-1)).toThrow(RangeError);
  });
});

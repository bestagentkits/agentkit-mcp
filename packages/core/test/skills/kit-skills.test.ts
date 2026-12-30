import { createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { durableCommit, sqlAuditSink } from '../../src/audit/audit.js';
import { TokenExchangeError, type TokenExchanger } from '../../src/auth/token-exchange.js';
import { bearerTokenOf, type Principal, principalOf } from '../../src/auth/verifier.js';
import { KIT_LEASE_SWEEP_COST } from '../../src/modules/gateway/index.js';
import { listKitEntries, listKitSyncs, saveKitSync, writeKitSelection } from '../../src/skills/kit-skill-store.js';
import {
  createKitSkills,
  KIT_FETCHES_PER_SYNC,
  KIT_SYNC_TTL_MS,
  sweepKitLeaseRevocations,
} from '../../src/skills/kit-skills.js';
import { libraryDocument } from '../../src/skills/library-document.js';
import { canonicalJson, type JsonObject, signingPayload } from '../../src/skillx/canonical-json.js';
import { KitLeaseClient, leaseApiResource } from '../../src/skillx/kit-lease.js';
import { sha256Hex, treeDigest } from '../../src/skillx/skill-tree.js';
import { createTrustSet, type VerifiedRelease, verifyReleaseManifest } from '../../src/skillx/verify.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { countingDatabase } from '../gateway/gateway-harness.js';
import v2 from '../skillx/fixtures/release-manifest-v2.json' with { type: 'json' };

// Synthetic kit only: no commercial content.
const ISSUER = 'https://agentkit.best';
const AUDIENCE = 'https://mcp.agentkit.best/mcp';
const SKILLX = 'https://skillx.sh';
const KIT = 'synthetic-kit';
const NEW_DIGEST = `sha256:${'a'.repeat(64)}`;
const OLD_DIGEST = `sha256:${'b'.repeat(64)}`;
const NOW = Date.parse('2026-12-16T00:00:00Z');
const URI = 'skill://agentkit/review-guardrails/SKILL.md';

let leaseKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
let signer: { keyId: string; publicKey: Uint8Array; sign(o: JsonObject): Promise<string> };
let manifestDoc: string;
let manifest: VerifiedRelease;
const bindings = new Map<string, string>();
const files: Record<string, Uint8Array> = {};

async function edSigner(keyId: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    keyId,
    publicKey,
    async sign(obj: JsonObject) {
      const unsigned: JsonObject = { ...obj, keyId };
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: 'Ed25519' },
          pair.privateKey,
          signingPayload(unsigned) as Uint8Array<ArrayBuffer>,
        ),
      );
      return canonicalJson({ ...unsigned, signature: btoa(String.fromCharCode(...sig)) });
    },
  };
}

const trust = () => createTrustSet({ [signer.keyId]: signer.publicKey });

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  leaseKey = pair.privateKey as CryptoKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
  signer = await edSigner('skillx-test-kit-binding');
  const vector = v2.valid[0] as { document: string; fileContentsBase64: Record<string, string> };
  for (const [path, b64] of Object.entries(vector.fileContentsBase64)) {
    files[path] = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  }
  const base = JSON.parse(vector.document) as JsonObject;
  const { signature: _s, ...unsigned } = base;
  manifestDoc = await signer.sign({
    ...unsigned,
    sourceProvenance: { ...(base.sourceProvenance as JsonObject), path: `kits/${KIT}/skills/review` },
  });
  manifest = await verifyReleaseManifest(new TextEncoder().encode(manifestDoc), trust());
  // Only the newest kit release's digest is bound; the older one has no published binding.
  bindings.set(
    NEW_DIGEST,
    await signer.sign({
      schemaVersion: 'skillx.kit-binding/v1',
      identity: manifest.identity,
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      manifestDigest: manifest.manifestDigest,
      kit: KIT,
      kitReleaseDigests: [NEW_DIGEST],
      issuedAt: manifest.createdAt,
      signatureAlgorithm: 'ed25519',
    }),
  );
});

function person(subject = 'user-1', kind?: string): Principal {
  const principal = principalOf({
    token: `token-of-${subject}`,
    clientId: 'client',
    scopes: ['skills:read'],
    expiresAt: NOW / 1000 + 3600,
    extra: { subject, ...(kind ? { principalKind: kind } : {}) },
  });
  if (!principal) throw new Error('no principal');
  return principal;
}

interface Options {
  channels?: ('stable' | 'beta')[];
  releaseFailure?: (path: string) => Response | undefined;
  /** Status the kit listing answers instead of kits. */
  listStatus?: () => number | undefined;
  bindingsStatus?: () => number | undefined;
  beforeBindings?: () => Promise<void>;
  fileMissing?: () => boolean;
  /** Fail SkillX file reads with a network error. */
  fileError?: () => boolean;
  /** Kits the listing answers; default: the synthetic kit with a newer bound and an older release. */
  kits?: () => unknown[];
  /** Status the lease endpoint answers instead of a lease. */
  leaseStatus?: (pkg: { id: string; digest: string }) => number | undefined;
  revoked?: string[];
  /** Refuse the delegated token exchange. */
  exchangeError?: () => TokenExchangeError | undefined;
  /** Synthetic single-file skills bound to the newest kit release instead of the default one. */
  manySkills?: SyntheticSkill[];
  skillsByKit?: Record<string, SyntheticSkill[]>;
}

interface SyntheticSkill {
  identity: string;
  releaseDigest: string;
  document: string;
  binding: string;
  skillMd: Uint8Array;
  /** Binding state SkillX answers; default `published`. */
  state?: string;
}

/** `count` distinct, validly signed one-file kit skills bound to NEW_DIGEST. */
async function syntheticSkills(
  count: number,
  kit = KIT,
  documentFor?: (slug: string) => string,
): Promise<SyntheticSkill[]> {
  const base = JSON.parse(manifestDoc) as JsonObject;
  const { signature: _s, keyId: _k, ...unsigned } = base;
  const out: SyntheticSkill[] = [];
  for (let i = 0; i < count; i++) {
    const slug = `synthetic-skill-${String(i).padStart(2, '0')}`;
    const skillMd = new TextEncoder().encode(
      documentFor?.(slug) ?? `---\nname: ${slug}\ndescription: Synthetic skill ${i} from ${kit}.\n---\n# ${slug}\n`,
    );
    const fileList = [{ mode: '100644', path: 'SKILL.md', sha256: await sha256Hex(skillMd), size: skillMd.length }];
    const releaseDigest = await treeDigest(fileList);
    const document = await signer.sign({
      ...unsigned,
      identity: `@agentkit/${slug}`,
      files: fileList,
      declaredScripts: [],
      fileCount: 1,
      treeSize: skillMd.length,
      releaseDigest,
      sourceProvenance: { ...(base.sourceProvenance as JsonObject), path: `kits/${kit}/skills/${slug}` },
    });
    const verified = await verifyReleaseManifest(new TextEncoder().encode(document), trust());
    const binding = await signer.sign({
      schemaVersion: 'skillx.kit-binding/v1',
      identity: verified.identity,
      version: verified.version,
      releaseDigest: verified.releaseDigest,
      manifestDigest: verified.manifestDigest,
      kit,
      kitReleaseDigests: [NEW_DIGEST],
      issuedAt: verified.createdAt,
      signatureAlgorithm: 'ed25519',
    });
    out.push({ identity: verified.identity, releaseDigest, document, binding, skillMd });
  }
  return out;
}

async function setup(options: Options = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const clock = { at: NOW };
  let leaseNo = 0;
  const calls: { method: string; url: string; auth: string | null }[] = [];
  const exchanger: TokenExchanger = {
    configured: true,
    async exchange(rq) {
      expect(rq.audience).toBe(leaseApiResource(ISSUER));
      const refusal = options.exchangeError?.();
      if (refusal) throw refusal;
      return {
        accessToken: `delegated-${rq.principal.subject}`,
        scopes: ['skills:read'],
        expiresAt: clock.at / 1000 + 60,
      };
    },
  };
  const defaultKits = () => [
    {
      id: KIT,
      releases: [
        { channel: 'stable', version: '1.1.0', digests: [OLD_DIGEST] },
        { channel: 'beta', version: '1.2.0-beta.1', digests: [NEW_DIGEST] },
      ],
    },
  ];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ method: init?.method ?? 'GET', url: url.toString(), auth });
    const priv = { 'cache-control': 'private, no-store' };
    if (url.toString().startsWith(`${leaseApiResource(ISSUER)}/kits`)) {
      const status = options.listStatus?.();
      if (status) return Response.json({ code: 'x' }, { status });
      if (auth !== 'Bearer delegated-user-1') return Response.json({ audience: AUDIENCE, kits: [] });
      return Response.json({ audience: AUDIENCE, kits: (options.kits ?? defaultKits)() });
    }
    if (url.toString() === leaseApiResource(ISSUER)) {
      const body = JSON.parse(String(init?.body)) as { packages: [{ id: string; digest: string }] };
      // The issuer rejects extra package fields before it evaluates ownership.
      if (Object.keys(body.packages[0]).some((key) => key !== 'id' && key !== 'digest'))
        return Response.json({ code: 'invalid_request' }, { status: 400 });
      const status = options.leaseStatus?.(body.packages[0]);
      if (status) return Response.json({ code: 'not_licensed' }, { status });
      leaseNo++;
      const iat = Math.floor(clock.at / 1000);
      const lease = await new SignJWT({ packages: body.packages })
        .setProtectedHeader({ alg: 'ES256', typ: 'agentkit-lease+jwt', kid: 'k1' })
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setSubject('user-1')
        .setJti(`lease-${leaseNo}`)
        .setIssuedAt(iat)
        .setExpirationTime(iat + 900)
        .sign(leaseKey);
      return Response.json({ lease }, { status: 201 });
    }
    if (url.pathname === '/oauth/token') return Response.json({ access_token: 'client-token' });
    if (url.pathname === '/api/agentkit/leases/revoked') {
      return Response.json({
        audience: AUDIENCE,
        revoked: (options.revoked ?? []).map((leaseId) => ({ leaseId, expiresAt: '2026-12-17T00:00:00Z' })),
        nextCursor: 'cursor-1',
        hasMore: false,
      });
    }
    const bindingsPath = /^\/api\/v1\/agentkit\/kit-releases\/([^/]+)\/([^/]+)\/bindings$/.exec(url.pathname);
    if (bindingsPath) {
      await options.beforeBindings?.();
      const missing = options.bindingsStatus?.();
      if (missing) return Response.json({ code: 'not_found' }, { status: missing });
      const digest = decodeURIComponent(bindingsPath[2] ?? '');
      const kit = bindingsPath[1] ?? '';
      const skills = options.skillsByKit?.[kit] ?? options.manySkills;
      if (skills) {
        const bound = digest === NEW_DIGEST ? skills : [];
        return Response.json(
          {
            kit,
            kitReleaseDigest: digest,
            bindings: bound.map((s) => ({
              identity: s.identity,
              version: '1.2.0',
              releaseDigest: s.releaseDigest,
              state: s.state ?? 'published',
              binding: s.binding,
            })),
          },
          { headers: priv },
        );
      }
      const binding = bindings.get(digest);
      const m = JSON.parse(manifestDoc);
      return Response.json(
        {
          kit: KIT,
          kitReleaseDigest: digest,
          bindings: binding
            ? [
                {
                  identity: m.identity,
                  version: m.version,
                  releaseDigest: m.releaseDigest,
                  state: 'published',
                  binding,
                },
              ]
            : [],
        },
        { headers: priv },
      );
    }
    const failure = options.releaseFailure?.(url.pathname);
    if (failure) return failure;
    const all = options.manySkills ?? Object.values(options.skillsByKit ?? {}).flat();
    const synthetic = all.find((s) => url.pathname.startsWith(`/api/v1/releases/${s.releaseDigest}/`));
    if (synthetic && url.pathname.endsWith('/manifest')) return new Response(synthetic.document, { headers: priv });
    if (synthetic && url.pathname.endsWith('/files/SKILL.md')) {
      return new Response(synthetic.skillMd as Uint8Array<ArrayBuffer>, { headers: priv });
    }
    if (url.pathname.endsWith('/manifest')) return new Response(manifestDoc, { headers: priv });
    const file = /\/files\/(.+)$/.exec(url.pathname);
    if (file && options.fileError?.()) throw new TypeError('network down');
    if (file && options.fileMissing?.()) return Response.json({ code: 'not_found' }, { status: 404 });
    if (file) {
      const path = (file[1] ?? '').split('/').map(decodeURIComponent).join('/');
      const bytes = files[path];
      if (bytes) return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: priv });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const leases = new KitLeaseClient(
    {
      issuer: ISSUER,
      audience: AUDIENCE,
      skillxBaseUrl: SKILLX,
      gatewayClient: { clientId: 'agentkit-mcp-gateway', clientSecret: 's'.repeat(32) },
    },
    { exchanger, trust, fetch: fetchImpl, now: () => clock.at, jwks },
  );
  const warnings: string[] = [];
  const kits = createKitSkills({
    warn: (message) => warnings.push(message),
    db,
    leases,
    skillx: { trust, refreshKeys: async () => [] },
    channels: options.channels ?? ['stable', 'beta'],
    now: () => clock.at,
  });
  const count = (fragment: string) => calls.filter((c) => c.url.includes(fragment)).length;
  return { db, kits, calls, clock, count, fetchImpl, warnings };
}

describe('bearerTokenOf', () => {
  it('keeps the verified token beside the principal, never on it', () => {
    const principal = person();
    expect(bearerTokenOf(principal)).toBe('token-of-user-1');
    expect(JSON.stringify(principal)).not.toContain('token-of-user-1');
    expect(bearerTokenOf({ ...principal })).toBeUndefined();
  });
});

describe('kit skills', () => {
  it('serves one deterministic binding for a shared identity and rebinds when the preferred kit is removed', async () => {
    const releases = [{ channel: 'stable', version: '1.0.0', digests: [NEW_DIGEST] }];
    const { kits } = await setup({
      kits: () => [
        { id: 'second', releases },
        { id: 'first', releases },
      ],
      skillsByKit: { first: await syntheticSkills(1, 'first'), second: await syntheticSkills(1, 'second') },
    });
    const owner = person();
    const uri = 'skill://agentkit/synthetic-skill-00/SKILL.md';
    const read = async () => new TextDecoder().decode((await kits.provider.read(uri, owner))?.bytes);
    expect(await kits.provider.list(owner)).toHaveLength(1);
    expect(await read()).toContain('from first');
    expect((await kits.catalog(owner)).kits.map((k) => k.skills[0]?.ready)).toEqual([true, true]);
    const remaining = await kits.select(owner, { revision: 0, kit: 'first', enabled: false });
    expect(remaining.kits.find((k) => k.kit === 'second')?.skills[0]).toMatchObject({ selected: true, ready: true });
    expect(await read()).toContain('from second');
    const both = await kits.select(owner, { revision: 1, enabled: true });
    expect(both.kits.map((k) => k.skills[0]?.ready)).toEqual([true, true]);
    expect(await read()).toContain('from first');
    await kits.select(owner, { revision: 2, kit: 'first', enabled: false });
    expect(await kits.provider.list(owner)).toHaveLength(1);
    expect(await read()).toContain('from second');
  });

  it('starts a fresh sync when enabling while an earlier selection is still syncing', async () => {
    let release!: () => void;
    let paused!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let first = true;
    const { kits, db } = await setup({
      manySkills: await syntheticSkills(2),
      beforeBindings: async () => {
        if (!first) return;
        first = false;
        paused();
        await pending;
      },
    });
    const owner = person();
    await writeKitSelection(db, owner.subject, 0, new Set([`${KIT}/@agentkit/synthetic-skill-00`]));
    const old = kits.sync(owner);
    await started;
    const changed = await kits.select(owner, { revision: 1, enabled: true }, async (statements) => {
      const result = await db.batch(statements);
      release();
      return result;
    });
    await old;
    expect(changed.kits[0]?.skills.filter((s) => s.ready)).toHaveLength(2);
    expect(await kits.provider.list(owner)).toHaveLength(2);
  });

  it('ignores a stale sync finishing in another isolate after a newer choice was verified', async () => {
    const { kits, db } = await setup();
    const owner = person();
    await kits.select(owner, { revision: 0, enabled: true });
    const before = await kits.status(owner.subject);
    await saveKitSync(
      db,
      owner.subject,
      { kitId: KIT, channel: 'stable', kitDigest: OLD_DIGEST, version: '1.1.0', syncedAt: NOW },
      { keep: [], add: [] },
      0,
    );
    expect(await kits.status(owner.subject)).toEqual(before);
    expect(await kits.provider.read(URI, owner)).toBeDefined();
  });

  it('skips refused releases without suppressing eligible kits or misreporting an account refusal', async () => {
    const releases = [
      { channel: 'stable', version: '2.0.0', digests: [OLD_DIGEST] },
      { channel: 'stable', version: '1.0.0', digests: [NEW_DIGEST] },
    ];
    const { kits } = await setup({
      kits: () => [
        { id: 'expired', releases: [], refusal: 'renewal_required' },
        { id: 'refused', releases },
        { id: KIT, releases },
      ],
      leaseStatus: (pkg) => (pkg.id === 'refused' || pkg.digest === OLD_DIGEST ? 403 : undefined),
    });
    const dir = await kits.catalog(person());
    expect(dir.kits.find((k) => k.kit === 'expired')?.state).toBe('renewal_required');
    expect(dir.kits.find((k) => k.kit === 'refused')?.skills).toEqual([]);
    expect(dir.kits.find((k) => k.kit === KIT)?.skills).toHaveLength(1);
    const denied = await setup({ listStatus: () => 403 });
    await expect(denied.kits.catalog(person())).rejects.toMatchObject({ code: 'entitlement_required' });
  });

  it('lists leased names without installing, then limits every MCP access path to the saved choice', async () => {
    const manySkills = await syntheticSkills(3);
    const { kits, count, clock } = await setup({ manySkills });
    const owner = person();
    const first = '@agentkit/synthetic-skill-00';
    const uri = 'skill://agentkit/synthetic-skill-00/SKILL.md';
    const other = 'skill://agentkit/synthetic-skill-01/SKILL.md';
    const catalog = await kits.catalog(owner);
    expect(catalog.revision).toBe(0);
    expect(catalog.kits[0]?.skills.map((s) => s.identity)).toEqual(manySkills.map((s) => s.identity));
    expect(count('/files/')).toBe(0);
    expect(await kits.status(owner.subject)).toEqual([]);
    const installed = await kits.select(owner, { revision: 0, enabled: true, kit: KIT, identity: first });
    expect(installed.kits[0]?.skills[0]).toEqual({ identity: first, selected: true, ready: true });
    expect(count('/files/')).toBe(1);
    expect((await kits.provider.list(owner)).map((s) => s.uri)).toEqual([uri]);
    expect(await kits.provider.read(uri, owner)).toBeDefined();
    expect(await kits.provider.read(other, owner)).toBeUndefined();
    expect(await kits.provider.get(other, owner)).toBeUndefined();
    await expect(kits.select(owner, { revision: 0, enabled: true })).rejects.toMatchObject({ code: 'conflict' });
    await expect(kits.select(owner, { revision: 1, enabled: true, kit: 'another' })).rejects.toMatchObject({
      code: 'entitlement_required',
    });
    await expect(kits.select(person('user-2'), { revision: 0, enabled: true, kit: KIT })).rejects.toMatchObject({
      code: 'entitlement_required',
    });
    expect((await kits.select(owner, { revision: 1, enabled: true, kit: KIT })).revision).toBe(2);
    expect(await kits.provider.list(owner)).toHaveLength(3);
    await kits.select(owner, { revision: 2, enabled: false, kit: KIT, identity: first });
    expect(await kits.provider.get(uri, owner)).toBeUndefined();
    expect(await kits.provider.read(uri, owner)).toBeUndefined();
    expect(await kits.provider.list(owner)).toHaveLength(2);
    clock.at += KIT_SYNC_TTL_MS;
    expect(await kits.provider.list(owner)).toHaveLength(2);
    await kits.select(owner, { revision: 3, enabled: false, kit: KIT });
    expect(await kits.provider.list(owner)).toEqual([]);
    await kits.select(owner, { revision: 4, enabled: true });
    expect(await kits.provider.list(owner)).toHaveLength(3);
  });

  it('distinguishes an empty purchase list, renewal, unpublished skills and issuer errors', async () => {
    const { kits } = await setup({ kits: () => [] });
    expect((await kits.catalog(person())).kits).toEqual([]);
    await expect(kits.catalog(person('svc', 'service'))).rejects.toMatchObject({ code: 'entitlement_required' });
    const expired = await setup({ kits: () => [{ id: KIT, releases: [], refusal: 'renewal_required' }] });
    expect((await expired.kits.catalog(person())).kits).toEqual([{ kit: KIT, state: 'renewal_required', skills: [] }]);
    const pending = await setup({ bindingsStatus: () => 404 });
    expect((await pending.kits.catalog(person())).kits[0]?.state).toBe('unpublished');
    const down = await setup({ listStatus: () => 404 });
    await expect(down.kits.catalog(person())).rejects.toMatchObject({ code: 'kit_skills_unavailable' });
    const malformed = await setup({ kits: () => [{ id: 'invalid' }] });
    await expect(malformed.kits.catalog(person())).rejects.toMatchObject({ code: 'kit_skills_unavailable' });
  });

  it('preserves other active skills when switching from automatic sync and audits only the winning revision', async () => {
    const { kits, db } = await setup({ manySkills: await syntheticSkills(3) });
    const owner = person();
    expect(await kits.provider.list(owner)).toHaveLength(3);
    const commit = durableCommit(db, sqlAuditSink(db), owner, {
      action: 'gateway.skill.kits_remove',
      outcome: 'success',
    });
    const first = await kits.select(
      owner,
      { revision: 0, enabled: false, identity: '@agentkit/synthetic-skill-00' },
      commit,
    );
    expect(first.kits[0]?.skills.filter((s) => s.selected)).toHaveLength(2);
    expect(await writeKitSelection(db, owner.subject, 0, new Set(), commit)).toBe(false);
    expect(await kits.provider.list(owner)).toHaveLength(2);
    const audit = await db.prepare('SELECT action, outcome FROM audit_events').all();
    expect(audit.results).toEqual([{ action: 'gateway.skill.kits_remove', outcome: 'success' }]);
  });

  it.each(['stable', 'beta'] as const)(
    'keeps room for the fallback channel after several unbound %s versions',
    async (preferred) => {
      const fallback = preferred === 'stable' ? 'beta' : 'stable';
      const releases = ['b', 'c', 'd', 'e', 'f'].map((digit, i) => ({
        channel: preferred,
        version: `1.${5 - i}.0`,
        digests: [`sha256:${digit.repeat(64)}`],
      }));
      const { kits, calls } = await setup({
        channels: [preferred, fallback],
        kits: () => [
          { id: KIT, releases: [...releases, { channel: fallback, version: '2.0.0', digests: [NEW_DIGEST] }] },
        ],
      });
      const owner = person();
      const catalog = await kits.catalog(owner);
      expect(catalog.kits[0]).toMatchObject({ state: 'available', skills: [{ ready: false }] });
      const attempted = calls
        .filter((call) => call.url.endsWith('/bindings'))
        .map((call) => call.url.split('/').at(-2));
      expect(attempted).toEqual([OLD_DIGEST, `sha256:${'c'.repeat(64)}`, NEW_DIGEST]);
      expect(await kits.sync(owner)).toMatchObject([
        { channel: fallback, kitDigest: NEW_DIGEST, skills: [{ uri: URI }] },
      ]);
    },
  );

  it('uses all three attempts on the preferred channel when it is the only one enabled', async () => {
    const { kits, count } = await setup({
      channels: ['stable'],
      kits: () => [
        {
          id: KIT,
          releases: [
            { channel: 'beta', version: '2.0.0-beta.1', digests: [NEW_DIGEST] },
            { channel: 'stable', version: '1.2.0', digests: [OLD_DIGEST] },
            { channel: 'stable', version: '1.1.0', digests: [`sha256:${'c'.repeat(64)}`] },
            { channel: 'stable', version: '1.0.0', digests: [NEW_DIGEST] },
          ],
        },
      ],
    });
    expect(await kits.sync(person())).toMatchObject([{ channel: 'stable', version: '1.0.0' }]);
    expect(count('/bindings')).toBe(3);
  });

  it('syncs the owned kit from the newest bound release and serves it to its owner only', async () => {
    const { kits, count, calls } = await setup();
    const listed = await kits.provider.list(person());
    expect(listed.map((e) => e.uri)).toEqual([URI]);
    // Stable 1.1.0 is preferred but unbound, so beta 1.2.0-beta.1 serves.
    const leaseBodies = calls.filter((c) => c.method === 'POST' && c.url === leaseApiResource(ISSUER));
    expect(leaseBodies).toHaveLength(2);
    expect(await kits.status('user-1')).toMatchObject([
      { kit: KIT, channel: 'beta', version: '1.2.0-beta.1', kitDigest: NEW_DIGEST, skills: [{ uri: URI }] },
    ]);
    // Every SkillX read carried a lease, never the person's token.
    expect(calls.filter((c) => c.url.startsWith(SKILLX)).every((c) => c.auth?.startsWith('AgentKit-Lease '))).toBe(
      true,
    );
    expect(calls.some((c) => c.auth?.includes('token-of-user-1'))).toBe(false);
    // Another person, and a service principal, see nothing.
    expect(await kits.provider.list(person('user-2'))).toEqual([]);
    expect(await kits.provider.get(URI, person('user-2'))).toBeUndefined();
    expect(await kits.provider.read(URI, person('user-2'))).toBeUndefined();
    expect(await kits.provider.list(person('svc', 'service'))).toEqual([]);
    expect(count('/leases/kits')).toBe(2);
  });

  it('saves new skills on every sync when a kit has more new skills than one sync can read', async () => {
    const total = 30;
    const skills = await syntheticSkills(total);
    const { kits, calls, clock } = await setup({
      kits: () => [{ id: KIT, releases: [{ channel: 'beta', version: '1.2.0-beta.1', digests: [NEW_DIGEST] }] }],
      manySkills: skills,
    });
    const reads = () =>
      calls.filter((c) => c.url.startsWith(SKILLX) && (c.url.includes('/manifest?') || c.url.includes('/files/')))
        .length;
    const saved: number[] = [];
    for (let round = 0; round < 4 && saved.at(-1) !== total; round++) {
      const before = reads();
      await kits.sync(person());
      expect(reads() - before).toBeLessThanOrEqual(KIT_FETCHES_PER_SYNC);
      const [kit] = await kits.status('user-1');
      saved.push(kit?.skills.length ?? 0);
      clock.at += 1_000;
    }
    // Every sync makes progress, and the kit is complete after a few syncs.
    expect(saved[0]).toBeGreaterThan(0);
    for (let i = 1; i < saved.length; i++) expect(saved[i]).toBeGreaterThan(saved[i - 1] ?? 0);
    expect(saved.at(-1)).toBe(total);
    expect((await kits.provider.list(person())).length).toBe(total);
  });

  it('spends no reads on yanked bindings, so published skills listed after them still sync', async () => {
    const skills = (await syntheticSkills(30)).map((s, i) => (i < 24 ? { ...s, state: 'yanked' } : s));
    const { kits, calls } = await setup({
      kits: () => [{ id: KIT, releases: [{ channel: 'beta', version: '1.2.0-beta.1', digests: [NEW_DIGEST] }] }],
      manySkills: skills,
    });
    await kits.sync(person());
    const [kit] = await kits.status('user-1');
    expect(kit?.skills.map((s) => s.identity).sort()).toEqual(skills.slice(24).map((s) => s.identity));
    // Only the published releases were read: one manifest and one SKILL.md each.
    expect(calls.filter((c) => c.url.includes('/manifest?') || c.url.includes('/files/'))).toHaveLength(12);
  });

  it('serves workflow metadata as a string with matching resource size and digest after verification', async () => {
    const workflow = '  workflow:\n    follows: [one]\n    precedes: [two, three]';
    const body = `# Example\nmetadata:\n${workflow}\n`;
    const source = (slug: string) =>
      `---\nname: ak-${slug}\ndescription: Example\nmetadata:\n  author: Test\n${workflow}\n---\n${body}`;
    const manySkills = await syntheticSkills(1, KIT, source);
    const { kits } = await setup({ manySkills });
    const [entry] = await kits.provider.list(person());
    const uri = 'skill://agentkit/synthetic-skill-00/SKILL.md';
    expect(entry?.uri).toBe(uri);
    const document = await kits.provider.read(uri, person());
    if (!entry || entry.resources === 'dynamic' || !document) throw new Error('Missing projected skill');
    const original = source('synthetic-skill-00');
    expect(new TextDecoder().decode(document.bytes)).toBe(
      original.replace('name: ak-', 'name: ').replace('  workflow:', '  workflow: |-'),
    );
    expect(entry.resources[0]).toMatchObject({
      uri,
      digest: `sha256:${await sha256Hex(document.bytes)}`,
      size: document.bytes.length,
    });
    expect(new TextDecoder().decode(manySkills[0]?.skillMd)).toBe(original);
  });

  it('reads files under a lease, checked against the signed manifest, and never stores bytes', async () => {
    const { kits, db } = await setup();
    await kits.provider.list(person());
    const skill = await kits.provider.read(URI, person());
    expect(skill?.bytes).toEqual(files['SKILL.md']);
    expect(skill?.mimeType).toBe('text/markdown');
    const entry = await kits.provider.get(URI, person());
    const reference =
      entry && entry.resources !== 'dynamic' ? entry.resources.find((r) => r.uri.includes('references')) : undefined;
    expect(reference).toBeDefined();
    const ref = await kits.provider.read(reference?.uri ?? '', person());
    expect(ref?.bytes).toEqual(files['references/café & notes\u2028.md']);
    const stored = await db
      .prepare('SELECT manifest, entry FROM kit_skill_entries')
      .all<{ manifest: string; entry: string }>();
    const text = new TextDecoder().decode(files['references/café & notes\u2028.md']);
    expect(stored.results.some((r) => r.manifest.includes(text) || r.entry.includes(text))).toBe(false);
  });

  it('confirms the entitlement again after the sync TTL and drops a kit no longer owned', async () => {
    let owned = true;
    const { kits, clock, count } = await setup({
      kits: () =>
        owned ? [{ id: KIT, releases: [{ channel: 'beta', version: '1.2.0-beta.1', digests: [NEW_DIGEST] }] }] : [],
    });
    await kits.provider.list(person());
    await kits.provider.list(person());
    expect(count('/leases/kits')).toBe(1);
    owned = false;
    clock.at += KIT_SYNC_TTL_MS;
    expect(await kits.provider.list(person())).toEqual([]);
    expect(await kits.provider.get(URI, person())).toBeUndefined();
    expect(await kits.status('user-1')).toEqual([]);
  });

  it.each(['/manifest', '/files/SKILL.md'])(
    'isolates a quarantined %s without dropping the other skills',
    async (suffix) => {
      const skills = await syntheticSkills(3);
      const blocked = `/api/v1/releases/${skills[1]?.releaseDigest}${suffix}`;
      let quarantine = true;
      const { kits, clock } = await setup({
        manySkills: skills,
        releaseFailure: (path) =>
          quarantine && path === blocked
            ? Response.json({ error: { code: 'release_quarantined' } }, { status: 403 })
            : undefined,
      });
      const owner = person();
      const allowed = [skills[0]?.identity, skills[2]?.identity];
      expect((await kits.sync(owner))[0]?.skills.map((s) => s.identity)).toEqual(allowed);
      expect((await kits.catalog(owner)).kits[0]?.skills.map((s) => s.identity)).toEqual(allowed);
      expect(await kits.provider.read('skill://agentkit/synthetic-skill-01/SKILL.md', owner)).toBeUndefined();
      quarantine = false;
      clock.at += KIT_SYNC_TTL_MS;
      expect(await kits.provider.list(owner)).toHaveLength(3);
    },
  );

  it('omits releases quarantined during selection without an extra catalog request', async () => {
    const skills = await syntheticSkills(2);
    const { kits, count } = await setup({
      manySkills: skills,
      releaseFailure: (path) =>
        path === `/api/v1/releases/${skills[0]?.releaseDigest}/manifest`
          ? Response.json({ error: { code: 'release_quarantined' } }, { status: 403 })
          : undefined,
    });
    const result = await kits.select(person(), { revision: 0, enabled: true });
    expect(result.kits[0]?.skills).toEqual([{ identity: skills[1]?.identity, selected: true, ready: true }]);
    expect(count('/leases/kits')).toBe(2);
  });

  it('removes only the denied entry when SkillX quarantines an already synced release', async () => {
    const skills = await syntheticSkills(2);
    let blocked = false;
    const { kits, db } = await setup({
      manySkills: skills,
      releaseFailure: (path) =>
        blocked && path.endsWith('/files/SKILL.md')
          ? Response.json({ error: { code: 'release_quarantined' } }, { status: 403 })
          : undefined,
    });
    const owner = person();
    expect(await kits.provider.list(owner)).toHaveLength(2);
    const old = await listKitEntries(db, owner.subject);
    const [sync] = await listKitSyncs(db, owner.subject);
    if (!sync) throw new Error('Expected an existing kit sync');
    blocked = true;
    expect(await kits.provider.read('skill://agentkit/synthetic-skill-00/SKILL.md', owner)).toBeUndefined();
    expect(await listKitEntries(db, owner.subject)).toHaveLength(1);
    // A concurrent sync in another Worker can finish with the old manifest after the refusal.
    await saveKitSync(db, owner.subject, sync, { keep: [], add: old }, 0);
    expect((await kits.provider.list(owner)).map((e) => e.uri)).toEqual([
      'skill://agentkit/synthetic-skill-01/SKILL.md',
    ]);
    expect(await kits.provider.get('skill://agentkit/synthetic-skill-00/SKILL.md', owner)).toBeUndefined();
    expect((await kits.status(owner.subject))[0]?.skills).toHaveLength(1);
  });

  it.each(['entitlement_required', 'unknown', 'invalid-json'])(
    'still drops the kit on a %s file refusal',
    async (code) => {
      let refuse = false;
      const { kits } = await setup({
        releaseFailure: (path) =>
          refuse && path.endsWith('/files/SKILL.md')
            ? new Response(code === 'invalid-json' ? '{' : JSON.stringify({ error: { code } }), { status: 403 })
            : undefined,
      });
      const owner = person();
      expect(await kits.provider.list(owner)).toHaveLength(1);
      refuse = true;
      expect(await kits.provider.read(URI, owner)).toBeUndefined();
      expect(await kits.status('user-1')).toEqual([]);
    },
  );

  it('drops the kit when a read is refused for lack of entitlement', async () => {
    let refuse = false;
    const { kits, clock } = await setup({ leaseStatus: () => (refuse ? 403 : undefined) });
    await kits.provider.list(person());
    refuse = true;
    clock.at += 16 * 60_000; // the held lease aged out of the SkillX window
    expect(await kits.provider.read(URI, person())).toBeUndefined();
    expect(await kits.status('user-1')).toEqual([]);
  });

  it('drops the sync of a revoked lease at the scheduled sweep', async () => {
    const { kits, db, fetchImpl } = await setup({ revoked: ['lease-2'] });
    await kits.provider.list(person());
    expect(await kits.status('user-1')).toHaveLength(1);
    const config = {
      issuer: ISSUER,
      audience: AUDIENCE,
      skillxBaseUrl: SKILLX,
      gatewayClient: { clientId: 'agentkit-mcp-gateway', clientSecret: 's'.repeat(32) },
    };
    expect(await sweepKitLeaseRevocations(db, config, fetchImpl, NOW)).toBe(1);
    expect(await kits.status('user-1')).toEqual([]);
    const cursor = await db.prepare('SELECT cursor FROM kit_lease_revocation_cursor').first<{ cursor: string }>();
    expect(cursor?.cursor).toBe('cursor-1');
  });

  it('syncs on demand through the management call and records nothing for a person without kits', async () => {
    const { kits } = await setup({ kits: () => [] });
    expect(await kits.sync(person())).toEqual([]);
    await expect(kits.sync(person('svc', 'service'))).rejects.toMatchObject({ code: 'entitlement_required' });
  });
});

describe('kit skills, failure handling', () => {
  it('replaces a held lease once the sweep recorded it revoked', async () => {
    const { kits, db, fetchImpl, calls, clock } = await setup({ revoked: ['lease-2'] });
    await kits.provider.list(person());
    const config = {
      issuer: ISSUER,
      audience: AUDIENCE,
      skillxBaseUrl: SKILLX,
      gatewayClient: { clientId: 'agentkit-mcp-gateway', clientSecret: 's'.repeat(32) },
    };
    await sweepKitLeaseRevocations(db, config, fetchImpl, clock.at);
    const before = calls.length;
    expect((await kits.provider.list(person())).map((e) => e.uri)).toEqual([URI]);
    expect(await kits.provider.read(URI, person())).toBeDefined();
    const presented = calls
      .slice(before)
      .filter((c) => c.url.startsWith(SKILLX))
      .map((c) => decodeJwt((c.auth ?? '').replace('AgentKit-Lease ', '')).jti);
    expect(presented.length).toBeGreaterThan(0);
    // The revoked lease (the second one issued, bound to the synced kit release) is never presented again.
    expect(presented).not.toContain('lease-2');
  });

  it('keeps the revocation sweep within the cost the scheduled run charges for it', async () => {
    const { kits, db, fetchImpl, calls, clock } = await setup({ revoked: ['lease-1', 'lease-2'] });
    await kits.provider.list(person());
    const config = {
      issuer: ISSUER,
      audience: AUDIENCE,
      skillxBaseUrl: SKILLX,
      gatewayClient: { clientId: 'agentkit-mcp-gateway', clientSecret: 's'.repeat(32) },
    };
    const counted = countingDatabase(db);
    const before = calls.length;
    expect(await sweepKitLeaseRevocations(counted.db, config, fetchImpl, clock.at)).toBeGreaterThan(0);
    // A sweep that drops a revoked sync is the worst case: every statement of the cost runs.
    expect(counted.counter.executed).toBe(KIT_LEASE_SWEEP_COST.queries);
    expect(calls.length - before).toBeLessThanOrEqual(KIT_LEASE_SWEEP_COST.fetches);
  });

  it('records a kit with no published skills and does not ask again before the sync is due', async () => {
    const { kits, count } = await setup({
      kits: () => [{ id: KIT, releases: [{ channel: 'stable', version: '1.1.0', digests: [OLD_DIGEST] }] }],
    });
    expect(await kits.provider.list(person())).toEqual([]);
    expect(await kits.provider.list(person())).toEqual([]);
    expect(count('/leases/kits')).toBe(1);
    expect(await kits.status('user-1')).toEqual([]);
  });

  it('keeps a sync failing on a network error due again instead of saving it complete', async () => {
    let down = true;
    const { kits, clock, count } = await setup({ fileError: () => down });
    expect(await kits.provider.list(person())).toEqual([]);
    down = false;
    clock.at += 61_000;
    expect((await kits.provider.list(person())).map((e) => e.uri)).toEqual([URI]);
    expect(count('/leases/kits')).toBe(2);
  });

  it('records a kit whose bindings route answers 404 as unbound, not as a lost entitlement', async () => {
    const { kits, db, count } = await setup({ bindingsStatus: () => 404 });
    expect(await kits.provider.list(person())).toEqual([]);
    expect(await kits.provider.list(person())).toEqual([]);
    // One sync, saved as an empty row: SkillX serving no lease routes must not re-sync on every listing.
    expect(count('/leases/kits')).toBe(1);
    expect(await listKitSyncs(db, 'user-1')).toEqual([expect.objectContaining({ kitId: KIT, kitDigest: '' })]);
  });

  it('keeps the kit listed when SkillX no longer serves one of its files', async () => {
    let gone = false;
    const { kits } = await setup({ fileMissing: () => gone });
    expect((await kits.provider.list(person())).map((e) => e.uri)).toEqual([URI]);
    gone = true;
    expect(await kits.provider.read(URI, person())).toBeUndefined();
    expect((await kits.provider.list(person())).map((e) => e.uri)).toEqual([URI]);
  });

  it('serves no kit when the listing is missing (404) or refused, and records the check', async () => {
    for (const status of [404, 401]) {
      const { kits, count } = await setup({ listStatus: () => status });
      expect(await kits.provider.list(person())).toEqual([]);
      expect(await kits.provider.list(person())).toEqual([]);
      expect(count('/leases/kits')).toBe(1);
    }
  });

  it('stops listing a kit not confirmed for two sync periods while re-confirmation keeps failing', async () => {
    let fail = false;
    const { kits, clock } = await setup({ listStatus: () => (fail ? 503 : undefined) });
    expect(await kits.provider.list(person())).toHaveLength(1);
    fail = true;
    clock.at += KIT_SYNC_TTL_MS + 1;
    expect(await kits.provider.list(person())).toHaveLength(1);
    clock.at += KIT_SYNC_TTL_MS;
    expect(await kits.provider.list(person())).toEqual([]);
    expect(await kits.provider.get(URI, person())).toBeUndefined();
  });
});

describe('kit skills, why a kit is empty', () => {
  it.each<[string, string, Options]>([
    ['lease', 'unreachable', { leaseStatus: () => 500 }],
    ['release', 'unreachable', { bindingsStatus: () => 500 }],
    ['release', 'not_found', { bindingsStatus: () => 404 }],
    ['skills', 'unreachable', { fileError: () => true }],
    ['skills', 'unavailable', { fileMissing: () => true }],
    ['lease', 'refused', { leaseStatus: () => 403 }],
  ])('names the %s step (%s) instead of an empty list', async (step, reason, options) => {
    const { kits, warnings } = await setup(options);
    expect(await kits.provider.list(person())).toEqual([]);
    const problems = await kits.problems(person());
    expect(problems).toEqual([expect.objectContaining({ kit: KIT, step, reason })]);
    expect(problems[0]?.message).toContain('Synthetic Kit Kit skills are missing');
    expect(warnings.join()).toContain(`"step":"${step}","reason":"${reason}"`);
    expect(warnings.join()).not.toContain('token-of-');
  });

  it('names the entitlement check when the kit listing fails, and clears it once a sync works', async () => {
    let fail = true;
    const { kits, clock } = await setup({ listStatus: () => (fail ? 503 : undefined) });
    expect(await kits.provider.list(person())).toEqual([]);
    expect(await kits.problems(person())).toEqual([
      expect.objectContaining({ step: 'entitlement', reason: 'unreachable' }),
    ]);
    await expect(kits.sync(person())).rejects.toMatchObject({
      code: 'kit_skills_unavailable',
      message: expect.stringContaining('checking your AgentKit purchases'),
    });
    fail = false;
    clock.at += 61_000;
    expect(await kits.provider.list(person())).toHaveLength(1);
    expect(await kits.problems(person())).toEqual([]);
  });

  it('keeps saying a kit has no published skills in another isolate', async () => {
    const { kits, db } = await setup({
      kits: () => [{ id: KIT, releases: [{ channel: 'stable', version: '1.1.0', digests: [OLD_DIGEST] }] }],
    });
    await kits.provider.list(person());
    const fresh = createKitSkills({
      db,
      leases: {} as KitLeaseClient,
      skillx: { trust, refreshKeys: async () => [] },
      channels: ['stable'],
      now: () => NOW,
    });
    expect(await fresh.problems(person())).toEqual([
      expect.objectContaining({ kit: KIT, step: 'release', reason: 'unpublished' }),
    ]);
  });

  it('reports nothing for a kit its owner switched off', async () => {
    const { kits, clock } = await setup();
    await kits.provider.list(person());
    await kits.select(person(), { revision: 0, kit: KIT, enabled: false });
    expect(await kits.problems(person())).toEqual([]);
    clock.at += KIT_SYNC_TTL_MS + 1;
    expect(await kits.provider.list(person())).toEqual([]);
    expect(await kits.problems(person())).toEqual([]);
  });

  it('reports nothing for a kit whose only skill another kit serves', async () => {
    const releases = [{ channel: 'stable', version: '1.0.0', digests: [NEW_DIGEST] }];
    const { kits } = await setup({
      kits: () => [
        { id: 'first', releases },
        { id: 'second', releases },
      ],
      skillsByKit: { first: await syntheticSkills(1, 'first'), second: await syntheticSkills(1, 'second') },
    });
    expect(await kits.provider.list(person())).toHaveLength(1);
    expect(await kits.problems(person())).toEqual([]);
  });

  it('does not call a sync that is only old a failure, and says loading while it is checked again', async () => {
    let release = () => {};
    let hold: Promise<void> | undefined;
    const { kits, clock } = await setup({ beforeBindings: async () => hold });
    await kits.provider.list(person());
    clock.at += 31 * 60_000;
    expect(await kits.problems(person())).toEqual([]);
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resync = kits.sync(person());
    expect(await kits.problems(person())).toEqual([
      expect.objectContaining({ step: 'entitlement', reason: 'loading' }),
    ]);
    release();
    await resync;
    expect(await kits.problems(person())).toEqual([]);
  });

  it('reports a refused purchase check only to someone who may own a kit', async () => {
    const denied = () => new TokenExchangeError('access_denied', 'refused', 'none');
    const never = await setup({ exchangeError: denied });
    await never.kits.provider.list(person());
    expect(await never.kits.problems(person())).toEqual([]);

    let refuse = false;
    const owner = await setup({ exchangeError: () => (refuse ? denied() : undefined) });
    await owner.kits.provider.list(person());
    refuse = true;
    owner.clock.at += KIT_SYNC_TTL_MS + 1;
    await owner.kits.provider.list(person());
    const [problem] = await owner.kits.problems(person());
    expect(problem).toMatchObject({ step: 'entitlement', reason: 'refused' });
    expect(problem?.message).toContain('If you own a kit');
  });

  it('says nothing to a person who owns no kit', async () => {
    const { kits } = await setup({ kits: () => [] });
    await kits.provider.list(person());
    expect(await kits.problems(person())).toEqual([]);
  });
});

describe('libraryDocument', () => {
  it('leaves other metadata, public packages and workflow examples in Markdown alone', () => {
    const workflow = '  workflow:\n    follows: []\n    precedes: []';
    for (const [provider, publisher, prefix, key] of [
      ['kit', 'agentkit', 'ak-', 'other'],
      ['skillx', 'bestagentkits', 'ak:', 'metadata'],
    ] as const) {
      const release = { identity: `@${publisher}/review`, provider } as VerifiedRelease;
      const source = `---\nname: ${prefix}review\n${key}:\n${workflow}\n---\nmetadata:\n${workflow}\n`;
      const out = libraryDocument(release, new TextEncoder().encode(source));
      expect(new TextDecoder().decode(out)).toBe(source.replace(prefix, ''));
    }
  });

  it('projects an @agentkit kit skill named ak-<slug> to the served <slug>', () => {
    const release = { identity: '@agentkit/review', provider: 'kit' } as VerifiedRelease;
    const out = libraryDocument(release, new TextEncoder().encode('---\nname: ak-review\ndescription: d\n---\n'));
    expect(new TextDecoder().decode(out)).toBe('---\nname: review\ndescription: d\n---\n');
    const other = libraryDocument(release, new TextEncoder().encode('---\nname: ak-other\n---\n'));
    expect(new TextDecoder().decode(other)).toBe('---\nname: ak-other\n---\n');
  });
});

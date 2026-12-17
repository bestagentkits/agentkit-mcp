import { bodyOf } from '../../src/apivault/cloud-rest-adapter.js';
import type { DeviceGrant } from '../../src/apivault/device/device-grant.js';
import { credentialSecrets } from '../../src/upstream/credential.js';
import { revealsSecret, scrubDecodedContent } from '../../src/upstream/upstream-error.js';

/**
 * The reference device of the API Vault device route (ADR 0041 §6): an executable statement of
 * what the `ak` device runner does, used by the tests and pinned by the conformance fixture
 * `docs/conformance/api-vault-device-protocol.json`. It holds its own Ed25519 key, verifies every
 * grant itself before resolving any secret, resolves the secret from its own in-memory "AK Vault"
 * (personal entries and shared vaults apart), confirms the grant, sends the one request with no
 * redirect followed, scrubs every form of the secret from the answer and returns it. Only Web Crypto
 * and the gateway's HTTP API are used; nothing of the gateway's state is read.
 */

const enc = new TextEncoder();
const PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export async function sha256(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === 'string' ? enc.encode(input) : input;
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)));
}

/** Sorted-key JSON with no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export interface Ed25519Key {
  publicKey: Uint8Array;
  keyId: string;
  sign(message: string | Uint8Array): Promise<string>;
}

/** An Ed25519 key from a 32-byte seed (random when absent). */
export async function ed25519Key(seed = crypto.getRandomValues(new Uint8Array(32))): Promise<Ed25519Key> {
  const pkcs8 = new Uint8Array(48);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(seed, 16);
  const exportable = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  const publicKey = unb64url((await crypto.subtle.exportKey('jwk', exportable)).x ?? '');
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
  return {
    publicKey,
    keyId: await sha256(publicKey),
    sign: async (message) =>
      b64url(
        new Uint8Array(
          await crypto.subtle.sign(
            { name: 'Ed25519' },
            key,
            (typeof message === 'string' ? enc.encode(message) : message) as Uint8Array<ArrayBuffer>,
          ),
        ),
      ),
  };
}

export async function ed25519Verify(publicKey: Uint8Array, message: string, signature: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', publicKey as Uint8Array<ArrayBuffer>, { name: 'Ed25519' }, false, [
      'verify',
    ]);
    const sig = unb64url(signature);
    return (
      sig.byteLength === 64 &&
      (await crypto.subtle.verify({ name: 'Ed25519' }, key, sig as Uint8Array<ArrayBuffer>, enc.encode(message)))
    );
  } catch {
    return false;
  }
}

/** The proof header value for one request (ADR 0041 §5). */
export async function proofHeader(
  key: Ed25519Key,
  parts: { method: string; path: string; deviceId: string; ts: number; nonce: string; body: Uint8Array | string },
): Promise<string> {
  const signed = [
    'akdp-v1',
    parts.method.toUpperCase(),
    parts.path,
    parts.deviceId,
    key.keyId,
    String(parts.ts),
    parts.nonce,
    await sha256(parts.body),
  ].join('\n');
  return `v1 kid=${key.keyId} ts=${parts.ts} nonce=${parts.nonce} sig=${await key.sign(signed)}`;
}

/**
 * Whether `pathname` is `basePath` followed by `template` with every `{name}` and `{{name}}` filled
 * by exactly one non-empty segment (no `/`), and nothing else: the device's own check that a grant
 * cannot point the credential at another path of the origin.
 */
export function pathMatchesTemplate(pathname: string, basePath: string, template: string): boolean {
  const quote = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let pattern = '';
  let rest = template;
  for (;;) {
    const match = /\{\{[^{}]*\}\}|\{[^{}]*\}/.exec(rest);
    if (!match) {
      pattern += quote(rest);
      break;
    }
    pattern += `${quote(rest.slice(0, match.index))}[^/]+`;
    rest = rest.slice(match.index + match[0].length);
  }
  return new RegExp(`^${quote(basePath)}${pattern}$`).test(pathname);
}

export type GrantRefusal =
  | 'malformed'
  | 'bad_signature'
  | 'unknown_key'
  | 'wrong_type'
  | 'wrong_device'
  | 'wrong_owner'
  | 'expired'
  | 'not_yet_valid'
  | 'replayed'
  | 'job_mismatch'
  | 'destination_mismatch'
  | 'request_mismatch'
  | 'scope_mismatch';

export interface GrantCheck {
  /** The gateway keys the device pinned, by key id (raw Ed25519 public keys). */
  gatewayKeys: ReadonlyMap<string, Uint8Array>;
  deviceId: string;
  deviceKeyId: string;
  owner: string;
  now: number;
  /** Grant ids already used on this device (until they expire). */
  seen: ReadonlySet<string>;
  /** The id of the job the grant came with: the grant's `jti` must be it. */
  jobId: string;
  /** The body the job carries, checked against the grant's digest. */
  body: string | null;
  /** The device's own skew allowance for `iat`. */
  skewMs?: number;
}

/**
 * Verify a grant exactly as a device must before resolving any secret (ADR 0041 §6, steps 1-6).
 * The reference the `ak` device runner and the conformance fixture follow; returns the grant or the
 * first refusal, in the order the steps are listed.
 */
export async function verifyGrant(token: string, check: GrantCheck): Promise<DeviceGrant | { refused: GrantRefusal }> {
  const parts = token.split('.');
  if (parts.length !== 2) return { refused: 'malformed' };
  const [payload = '', signature = ''] = parts;
  let grant: DeviceGrant;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(unb64url(payload));
    grant = JSON.parse(text) as DeviceGrant;
  } catch {
    return { refused: 'malformed' };
  }
  if (!grant || typeof grant !== 'object' || canonicalJson(grant) !== text) return { refused: 'malformed' };
  const key = check.gatewayKeys.get(grant.kid);
  if (!key) return { refused: 'unknown_key' };
  if (!(await ed25519Verify(key, `akgw-grant-v1.${payload}`, signature))) return { refused: 'bad_signature' };
  if (grant.v !== 1 || grant.typ !== 'akgw.http-grant' || grant.cap !== 'http.request')
    return { refused: 'wrong_type' };
  if (grant.device?.id !== check.deviceId || grant.device?.keyId !== check.deviceKeyId) {
    return { refused: 'wrong_device' };
  }
  if (grant.owner !== check.owner) return { refused: 'wrong_owner' };
  const skew = check.skewMs ?? 60_000;
  if (!(grant.exp > check.now)) return { refused: 'expired' };
  if (grant.iat > check.now + skew) return { refused: 'not_yet_valid' };
  if (check.seen.has(grant.jti)) return { refused: 'replayed' };
  if (grant.jti !== check.jobId) return { refused: 'job_mismatch' };
  let url: URL;
  try {
    url = new URL(grant.request.url);
  } catch {
    return { refused: 'malformed' };
  }
  const { destination, credential } = grant;
  if (
    url.protocol !== 'https:' ||
    url.origin !== destination.origin ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(destination.method) ||
    !pathMatchesTemplate(url.pathname, destination.basePath, destination.pathTemplate)
  ) {
    return { refused: 'destination_mismatch' };
  }
  if ((check.body === null ? null : await sha256(check.body)) !== grant.request.bodySha256) {
    return { refused: 'request_mismatch' };
  }
  // The credential's own header or query parameter may not be set by anything else in the request.
  const placement = credential.placement;
  if (placement.in === 'header') {
    const name = placement.name.toLowerCase();
    if (grant.request.headers.some(([header]) => header === name)) return { refused: 'request_mismatch' };
  }
  if (placement.in === 'query' && url.searchParams.has(placement.name)) return { refused: 'request_mismatch' };
  if (credential.scope === 'personal' && (grant.subject !== grant.owner || credential.vault !== null)) {
    return { refused: 'scope_mismatch' };
  }
  if (credential.scope === 'organization' && (credential.vault === null || credential.workspace === null)) {
    return { refused: 'scope_mismatch' };
  }
  if (placement.in !== 'none' && credential.ref === null) return { refused: 'scope_mismatch' };
  return grant;
}

/** The device's own AK Vault: personal entries, and shared vaults by id, never mixed. */
export interface LocalVault {
  personal: Map<string, string>;
  shared: Map<string, Map<string, string>>;
  /** Which shared vault the device may use for which workspace (the runner's local policy). */
  workspaceVaults: Map<string, string>;
}

export type JobOutcome =
  | { action: 'none' }
  | { action: 'refused'; jobId: string; reason: GrantRefusal | 'secret_unavailable' }
  | { action: 'not_started'; jobId: string; status: number }
  | { action: 'sent'; jobId: string; resultStatus: number; upstreamStatus?: number };

export interface ReferenceDeviceOptions {
  /** The gateway app (`fetchApp`) and the person's device token (`api-vault:device`). */
  fetchApp: (input: string, init?: RequestInit) => Promise<Response>;
  token: string;
  origin?: string;
  name?: string;
  vault: LocalVault;
  /** Sends the upstream request (the device's own network). */
  sendHttp: (request: Request) => Promise<Response>;
  now?: () => number;
  /** Called after the grant was confirmed and before the request is sent (tests revoke here). */
  afterStart?: (jobId: string) => Promise<void>;
}

/** Resolve the grant's reference from the vault its scope names, and only from there. */
function resolveSecret(grant: DeviceGrant, vault: LocalVault): string | null {
  const ref = grant.credential.ref;
  if (ref === null) return null;
  const name = ref.slice('akvault://'.length);
  if (grant.credential.scope === 'personal') return vault.personal.get(name) ?? null;
  const workspace = grant.credential.workspace;
  const allowed = workspace === null ? undefined : vault.workspaceVaults.get(workspace);
  if (allowed === undefined || allowed !== grant.credential.vault) return null;
  return vault.shared.get(allowed)?.get(name) ?? null;
}

export function createReferenceDevice(options: ReferenceDeviceOptions) {
  const origin = options.origin ?? 'https://gw.test';
  const now = options.now ?? (() => Date.now());
  const seen = new Set<string>();
  const gatewayKeys = new Map<string, Uint8Array>();
  let key: Ed25519Key | undefined;
  let deviceId = '';
  let owner = '';
  /** A poll proof's time only moves forward (the gateway refuses one not newer than the last). */
  let lastPollTs = 0;

  /** A signed request to the device runtime API, with a fresh nonce (or the given one). */
  async function call(
    method: string,
    path: string,
    body?: unknown,
    overrides: { key?: Ed25519Key; nonce?: string; ts?: number; deviceId?: string; header?: string } = {},
  ) {
    const text = body === undefined ? '' : JSON.stringify(body);
    const signer = overrides.key ?? key;
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
      'content-type': 'application/json',
    };
    if (signer) {
      headers['ak-device-proof'] =
        overrides.header ??
        (await proofHeader(signer, {
          method,
          path: `/api/v1/api-vault-device${path}`,
          deviceId: overrides.deviceId ?? (deviceId || '-'),
          ts: overrides.ts ?? now(),
          nonce: overrides.nonce ?? b64url(crypto.getRandomValues(new Uint8Array(16))),
          body: text,
        }));
    }
    const response = await options.fetchApp(`${origin}/api/v1/api-vault-device${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: text }),
    });
    const raw = await response.text();
    // biome-ignore lint/suspicious/noExplicitAny: test client reading arbitrary answers.
    return { status: response.status, json: (raw ? JSON.parse(raw) : null) as any, headers };
  }

  async function pinKeys() {
    const answer = await call('GET', '/keys');
    for (const entry of answer.json.keys as { kid: string; x: string }[]) {
      const raw = unb64url(entry.x);
      // Pin only a key whose id is its own digest.
      if ((await sha256(raw)) === entry.kid) gatewayKeys.set(entry.kid, raw);
    }
  }

  async function processJob(job: { jobId: string; grant: string; body: string | null }): Promise<JobOutcome> {
    if (!key) throw new Error('not enrolled');
    const verified = await verifyGrant(job.grant, {
      gatewayKeys,
      deviceId,
      deviceKeyId: key.keyId,
      owner,
      now: now(),
      seen,
      jobId: job.jobId,
      body: job.body,
    });
    if ('refused' in verified) {
      await call('POST', `/devices/${deviceId}/jobs/${job.jobId}/refuse`, { reason: verified.refused });
      return { action: 'refused', jobId: job.jobId, reason: verified.refused };
    }
    const grant = verified;
    const secret = resolveSecret(grant, options.vault);
    if (grant.credential.placement.in !== 'none' && secret === null) {
      await call('POST', `/devices/${deviceId}/jobs/${job.jobId}/refuse`, { reason: 'secret_unavailable' });
      return { action: 'refused', jobId: job.jobId, reason: 'secret_unavailable' };
    }
    seen.add(grant.jti);
    const started = await call('POST', `/devices/${deviceId}/jobs/${job.jobId}/start`, {});
    if (started.status !== 200) return { action: 'not_started', jobId: job.jobId, status: started.status };
    await options.afterStart?.(job.jobId);
    const url = new URL(grant.request.url);
    const headers = new Headers(grant.request.headers);
    const placement = grant.credential.placement;
    let headerValue: string | undefined;
    if (placement.in === 'header' && secret !== null) {
      headerValue =
        placement.scheme === 'bearer'
          ? `Bearer ${secret}`
          : placement.scheme === 'basic'
            ? `Basic ${btoa(secret)}`
            : secret;
      headers.set(placement.name, headerValue);
    }
    if (placement.in === 'query' && secret !== null) url.searchParams.set(placement.name, secret);
    const secrets =
      secret === null
        ? []
        : credentialSecrets({ type: 'api_key', headers: { 'x-secret': headerValue ?? secret } }).concat(secret);
    let result: Record<string, unknown>;
    try {
      const response = await options.sendHttp(
        new Request(url, {
          method: grant.destination.method,
          headers,
          redirect: 'manual',
          ...(job.body === null ? {} : { body: job.body }),
          signal: AbortSignal.timeout(grant.limits.timeoutMs),
        }),
      );
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        result = { outcome: 'failed', code: 'redirect_refused', sent: true };
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > grant.limits.maxResponseBytes) {
          result = { outcome: 'failed', code: 'too_large', sent: true };
        } else {
          result = scrubbedAnswer(response, bytes, secrets);
        }
      }
    } catch {
      result = { outcome: 'failed', code: 'transport_error', sent: true };
    }
    // The last check before anything leaves the device: no form of the secret, decoded too.
    if (revealsSecret(JSON.stringify(result), secrets)) {
      result = { outcome: 'sent', status: Number(result.status ?? 502), headers: {}, contentType: '', body: null };
    }
    const answered = await call('POST', `/devices/${deviceId}/jobs/${job.jobId}/result`, { result });
    return {
      action: 'sent',
      jobId: job.jobId,
      resultStatus: answered.status,
      ...(typeof result.status === 'number' ? { upstreamStatus: result.status } : {}),
    };
  }

  return {
    get id() {
      return deviceId;
    },
    get key() {
      return key;
    },
    seen,
    call,
    pinKeys,
    async enroll(seed?: Uint8Array<ArrayBuffer>) {
      key = await ed25519Key(seed);
      const answer = await call('POST', '/enrollments', {
        name: options.name ?? 'laptop',
        publicKey: b64url(key.publicKey),
      });
      if (answer.status !== 201) throw new Error(`enroll failed: ${answer.status} ${JSON.stringify(answer.json)}`);
      deviceId = answer.json.device.id;
      await pinKeys();
      return answer.json as { device: { id: string; keyId: string }; enrollmentCode: string };
    },
    /** Who the device acts for (the token's subject); the grant must name the same owner. */
    setOwner(subject: string) {
      owner = subject;
    },
    async poll(waitMs = 0): Promise<{ status: number; jobs: { jobId: string; grant: string; body: string | null }[] }> {
      lastPollTs = Math.max(now(), lastPollTs + 1);
      let answer = await call('POST', `/devices/${deviceId}/poll?waitMs=${waitMs}`, {}, { ts: lastPollTs });
      // The device's previous poll still holds the lease: wait what the gateway says, once.
      if (answer.status === 429 && answer.json?.error === 'poll_in_progress') {
        await new Promise((resolve) => setTimeout(resolve, Number(answer.json.pollAfterMs) || 0));
        lastPollTs = Math.max(now(), lastPollTs + 1);
        answer = await call('POST', `/devices/${deviceId}/poll?waitMs=${waitMs}`, {}, { ts: lastPollTs });
      }
      return { status: answer.status, jobs: answer.status === 200 ? answer.json.jobs : [] };
    },
    /** Poll once and process what came. */
    async pollOnce(waitMs = 0): Promise<JobOutcome> {
      const { jobs } = await this.poll(waitMs);
      const [job] = jobs;
      return job ? processJob(job) : { action: 'none' };
    },
    processJob,
    async rotate(seed?: Uint8Array<ArrayBuffer>) {
      if (!key) throw new Error('not enrolled');
      const next = await ed25519Key(seed);
      const statement = ['akdr-v1', deviceId, key.keyId, next.keyId].join('\n');
      const answer = await call('POST', `/devices/${deviceId}/key`, {
        publicKey: b64url(next.publicKey),
        newKeySignature: await next.sign(statement),
      });
      const previous = key;
      if (answer.status === 200) key = next;
      return { status: answer.status, previous, next };
    },
  };
}

/** A sent answer, scrubbed of every form of the secret: headers and body, decoded forms too. */
function scrubbedAnswer(response: Response, bytes: Uint8Array, secrets: string[]): Record<string, unknown> {
  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    const scrubbed = scrubDecodedContent(value, secrets);
    if (scrubbed !== null) headers[name] = scrubbed;
  }
  const contentType = response.headers.get('content-type') ?? '';
  const shaped = bodyOf(bytes, contentType, secrets);
  let out: Uint8Array | null;
  if (shaped.bodyOmitted === 'binary') {
    out = revealsSecret(new TextDecoder('latin1').decode(bytes), secrets) ? null : bytes;
  } else if (shaped.bodyOmitted !== undefined) {
    out = null;
  } else {
    out = enc.encode(typeof shaped.body === 'string' ? shaped.body : JSON.stringify(shaped.body));
  }
  return { outcome: 'sent', status: response.status, headers, contentType, body: out === null ? null : b64url(out) };
}

import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { sealedAuditCursorCodecs, sealedCursorCodec } from '../../src/observability/cursor.js';
import { neutralizeText } from '../../src/observability/envelope.js';
import {
  createObservabilityService,
  ObservabilityQueryError,
  type ObservabilityServiceOptions,
} from '../../src/observability/query-service.js';
import { AUDIT_POLL_SETTLE_MS } from '../../src/observability/views.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

interface Row {
  id: string;
  at: number;
  subject?: string;
  clientId?: string;
  actors?: string[];
  action?: string;
  outcome?: string;
  target?: string | null;
  detail?: Record<string, unknown> | null;
}

async function insert(db: SqlDatabase, rows: readonly Row[]) {
  await db.batch(
    rows.map((row) =>
      db
        .prepare(
          `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, actor_chain, action, target, outcome, detail)
           VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.at,
          row.subject ?? 'alice',
          row.clientId ?? 'client-1',
          row.actors ? JSON.stringify(row.actors) : null,
          row.action ?? 'gateway.tool.invoke',
          row.target ?? null,
          row.outcome ?? 'success',
          row.detail === undefined || row.detail === null ? null : JSON.stringify(row.detail),
        ),
    ),
  );
}

async function setup(overrides: Partial<ObservabilityServiceOptions> = {}, keyring = KEYRING) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring(keyring));
  let now = NOW;
  const service = createObservabilityService({
    db,
    now: () => now,
    cursors: sealedCursorCodec(vault),
    auditCursors: sealedAuditCursorCodecs(vault),
    retentionDays: 90,
    telemetry: undefined,
    eventsEnabled: false,
    ...overrides,
  });
  return { db, service, setNow: (value: number) => (now = value) };
}

const errorOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ObservabilityQueryError) return error.code;
    throw error;
  }
  return null;
};

const ids = (page: { items: { id: string }[] }) => page.items.map((item) => item.id);

describe('audit explorer: filters', () => {
  it('filters by client, actor, connection, tool, severity, outcome and error code, owner first', async () => {
    const { db, service } = await setup();
    await insert(db, [
      { id: 'a', at: NOW - 6 * MINUTE, clientId: 'cli-a', detail: { connectionId: 'c1', tool: 'echo' } },
      { id: 'b', at: NOW - 5 * MINUTE, clientId: 'cli-b', outcome: 'error', detail: { code: 'timeout', tool: 'echo' } },
      { id: 'c', at: NOW - 4 * MINUTE, actors: ['bot-1'], outcome: 'denied', detail: { reason: 'policy_denied' } },
      { id: 'd', at: NOW - 3 * MINUTE, action: 'gateway.policy.add', target: 'p1' },
      { id: 'e', at: NOW - 2 * MINUTE, action: 'gateway.connection.remove', target: 'c1' },
      // Another owner's rows match the same filters and are never returned.
      {
        id: 'x',
        at: NOW - MINUTE,
        subject: 'mallory',
        clientId: 'cli-a',
        detail: { connectionId: 'c1', tool: 'echo' },
      },
    ]);
    const search = async (input: Record<string, unknown>) => ids(await service.searchAudit('alice', input));
    expect(await search({})).toEqual(['e', 'd', 'c', 'b', 'a']);
    expect(await search({ clientId: 'cli-a' })).toEqual(['a']);
    expect(await search({ actor: 'bot-1' })).toEqual(['c']);
    expect(await search({ connectionId: 'c1' })).toEqual(['e', 'a']);
    expect(await search({ tool: 'echo' })).toEqual(['b', 'a']);
    expect(await search({ severity: 'error' })).toEqual(['b']);
    expect(await search({ severity: 'warning' })).toEqual(['c']);
    expect(await search({ severity: 'info' })).toEqual(['e', 'd', 'a']);
    expect(await search({ outcome: 'denied' })).toEqual(['c']);
    expect(await search({ errorCode: 'timeout' })).toEqual(['b']);
    expect(await search({ errorCode: 'policy_denied' })).toEqual(['c']);
    expect(await search({ action: 'gateway.policy.*' })).toEqual(['d']);
    expect(await search({ action: 'gateway.tool.invoke', tool: 'echo', severity: 'error' })).toEqual(['b']);
    expect(await service.searchAudit('mallory', {})).toMatchObject({ items: [expect.objectContaining({ id: 'x' })] });
    expect(ids(await service.searchAudit('nobody', {}))).toEqual([]);
  });

  it('caps the window like the other views and reports both retentions', async () => {
    const { service } = await setup({ diagnosticRetentionDays: 3 });
    const wide = { since: new Date(NOW - 8 * DAY).toISOString(), until: new Date(NOW).toISOString() };
    expect(await errorOf(service.searchAudit('alice', wide))).toBe('invalid_request');
    const page = await service.searchAudit('alice', {});
    expect(page).toMatchObject({
      schema: 'diagnostics/v1',
      mode: 'page',
      retentionDays: 90,
      diagnosticRetentionDays: 3,
      nextCursor: null,
      more: false,
      pollIntervalSeconds: 15,
    });
  });
});

describe('audit explorer: pagination', () => {
  it('pages deterministically through ties in time, newest first', async () => {
    const { db, service } = await setup();
    await insert(
      db,
      ['r1', 'r2', 'r3', 'r4', 'r5'].map((id, i) => ({ id, at: NOW - (i < 3 ? MINUTE : 2 * MINUTE) })),
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.searchAudit('alice', { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...ids(page));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(['r3', 'r2', 'r1', 'r5', 'r4']);
  });

  it('refuses a tampered, foreign, cross-kind or re-filtered cursor like an invalid one', async () => {
    const { db, service } = await setup();
    await insert(db, [
      { id: 'a1', at: NOW - 3 * MINUTE },
      { id: 'a2', at: NOW - 2 * MINUTE },
      { id: 'a3', at: NOW - MINUTE },
    ]);
    const first = await service.searchAudit('alice', { limit: 1, tool: 'echo' });
    expect(first.nextCursor).toBeNull();
    const page = await service.searchAudit('alice', { limit: 1 });
    const cursor = page.nextCursor ?? '';
    expect(cursor).not.toBe('');
    // Changing any character of the sealed token fails authentication.
    const flipped = `${cursor.slice(0, 10)}${cursor[10] === 'A' ? 'B' : 'A'}${cursor.slice(11)}`;
    expect(await errorOf(service.searchAudit('alice', { cursor: flipped }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchAudit('alice', { cursor: 'forged' }))).toBe('invalid_cursor');
    // A cursor sealed for alice does not open for mallory, even with the same keyring.
    expect(await errorOf(service.searchAudit('mallory', { cursor }))).toBe('invalid_cursor');
    // A log search cursor is not an audit cursor, and a poll cursor is not a page cursor.
    const logCursor = (await service.searchLogs('alice', { limit: 1 })).nextCursor ?? '';
    expect(await errorOf(service.searchAudit('alice', { cursor: logCursor }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchAudit('alice', { cursor: page.pollCursor }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchAudit('alice', { after: cursor }))).toBe('invalid_cursor');
    expect(await errorOf(service.searchLogs('alice', { cursor }))).toBe('invalid_cursor');
    // A later page may repeat the filters, never change them.
    expect(await errorOf(service.searchAudit('alice', { cursor, severity: 'error' }))).toBe('invalid_cursor');
    expect(ids(await service.searchAudit('alice', { cursor, limit: 1 }))).toEqual(['a2']);
  });

  it('refuses a cursor sealed by another keyring', async () => {
    const one = await setup();
    await insert(one.db, [
      { id: 'a1', at: NOW - 2 * MINUTE },
      { id: 'a2', at: NOW - MINUTE },
    ]);
    const { nextCursor } = await one.service.searchAudit('alice', { limit: 1 });
    const otherKeyring = JSON.stringify({ k9: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) });
    const other = await setup({}, otherKeyring);
    expect(await errorOf(other.service.searchAudit('alice', { cursor: nextCursor ?? '' }))).toBe('invalid_cursor');
  });
});

describe('audit explorer: bounded polling', () => {
  it('returns only newer records, oldest first, in capped batches, and leaves the settle window for later', async () => {
    const { db, service, setNow } = await setup();
    await insert(db, [{ id: 'old', at: NOW - HOUR }]);
    const first = await service.searchAudit('alice', {});
    expect(ids(first)).toEqual(['old']);

    // Three records arrive after the first answer, one of them inside the settle window.
    await insert(db, [
      { id: 'n1', at: NOW + MINUTE },
      { id: 'n2', at: NOW + 2 * MINUTE },
      { id: 'n3', at: NOW + 3 * MINUTE },
    ]);
    setNow(NOW + 3 * MINUTE + AUDIT_POLL_SETTLE_MS / 2);
    const batch = await service.searchAudit('alice', { after: first.pollCursor, limit: 1 });
    expect(batch).toMatchObject({ mode: 'poll', nextCursor: null, more: true, pollIntervalSeconds: 1 });
    expect(ids(batch)).toEqual(['n1']);
    const rest = await service.searchAudit('alice', { after: batch.pollCursor, limit: 5 });
    // n3 is younger than the settle window and waits for the next poll.
    expect(ids(rest)).toEqual(['n2']);
    expect(rest).toMatchObject({ more: false, pollIntervalSeconds: 15 });

    setNow(NOW + 10 * MINUTE);
    const later = await service.searchAudit('alice', { after: rest.pollCursor });
    expect(ids(later)).toEqual(['n3']);
    const quiet = await service.searchAudit('alice', { after: later.pollCursor });
    expect(ids(quiet)).toEqual([]);
    // An empty poll still moves the cursor up to the horizon.
    setNow(NOW + 6 * DAY);
    expect(ids(await service.searchAudit('alice', { after: quiet.pollCursor }))).toEqual([]);
  });

  it('keeps the filters a poll cursor carries and refuses mixing it with a window or page cursor', async () => {
    const { db, service, setNow } = await setup();
    const first = await service.searchAudit('alice', { severity: 'error' });
    await insert(db, [
      { id: 'ok', at: NOW + MINUTE },
      { id: 'bad', at: NOW + 2 * MINUTE, outcome: 'error', detail: { code: 'timeout' } },
      { id: 'theirs', at: NOW + 2 * MINUTE, subject: 'mallory', outcome: 'error' },
    ]);
    setNow(NOW + HOUR);
    expect(ids(await service.searchAudit('alice', { after: first.pollCursor }))).toEqual(['bad']);
    expect(ids(await service.searchAudit('alice', { after: first.pollCursor, severity: 'error' }))).toEqual(['bad']);
    expect(await errorOf(service.searchAudit('alice', { after: first.pollCursor, severity: 'info' }))).toBe(
      'invalid_cursor',
    );
    expect(await errorOf(service.searchAudit('mallory', { after: first.pollCursor }))).toBe('invalid_cursor');
    for (const extra of [{ since: new Date(NOW).toISOString() }, { until: new Date(NOW).toISOString() }]) {
      expect(await errorOf(service.searchAudit('alice', { after: first.pollCursor, ...extra }))).toBe(
        'invalid_request',
      );
    }
  });

  it('expires a poll cursor older than the longest window', async () => {
    const { service, setNow } = await setup();
    const first = await service.searchAudit('alice', {});
    setNow(NOW + 8 * DAY);
    expect(await errorOf(service.searchAudit('alice', { after: first.pollCursor }))).toBe('invalid_cursor');
  });
});

describe('audit explorer: safe rendering', () => {
  const MALICIOUS = 'x<script>alert(1)</script>&"\'`\u0000\u001b[31m\u202Egnp.exe\u2066\u2028';
  // SQLite cuts bound column text at a NUL, so columns carry the rest; detail (JSON) keeps the NUL.
  const COLUMN = MALICIOUS.replace('\u0000', '');

  it('neutralizes markup, controls and bidirectional overrides in every rendered text field', async () => {
    const { db, service } = await setup();
    await insert(db, [
      {
        id: 'm1',
        at: NOW - MINUTE,
        clientId: `client${COLUMN}`,
        actors: [`actor${COLUMN}`],
        outcome: 'error',
        target: `target${COLUMN}`,
        detail: { code: `code${COLUMN}`, note: MALICIOUS },
      },
    ]);
    const [record] = (await service.searchAudit('alice', {})).items;
    const rendered = JSON.stringify(record);
    for (const forbidden of ['<', '>', '&', '`', '\u202e', '\u2066', '\u2028', '\u001b', '\\u0000', '\\u001b']) {
      expect(rendered, forbidden).not.toContain(forbidden);
    }
    expect(record?.detail.note).toBe(neutralizeText(MALICIOUS));
    expect(record?.target).toBe(neutralizeText(`target${COLUMN}`));
    expect(record?.principal.clientId).toBe(neutralizeText(`client${COLUMN}`));
    expect(record?.principal.actorChain).toEqual([neutralizeText(`actor${COLUMN}`)]);
    // The error group names the same rendered code as its sample record.
    const [group] = (await service.errors('alice', {})).groups;
    expect(group?.errorCode).toBe(record?.errorCode);
    expect(group?.errorCode).not.toContain('<');
    // One character in, one out: lengths are preserved.
    expect(neutralizeText(MALICIOUS)).toHaveLength(MALICIOUS.length);
    expect(neutralizeText('gateway.tool.invoke conn-1/echo_2:x')).toBe('gateway.tool.invoke conn-1/echo_2:x');
  });
});

describe('audit explorer: seeded secrets', () => {
  // Built at runtime so the source never holds a JWT-shaped literal for secret scanners to flag.
  const segment = (value: object) =>
    btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const JWT = [
    segment({ alg: 'HS256', typ: 'JWT' }),
    segment({ sub: 'synthetic-test-subject' }),
    'c3ludGhldGljLXNpZ25hdHVyZQ',
  ].join('.');
  const SEEDED = {
    bearer: 'Authorization: Bearer abcdefghijklmnop1234',
    jwt: `token ${JWT}`,
    gateway: 'akgw_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ema: 'akemacs_BBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    vendor: 'sk-live0123456789abcdefghij',
    github: 'ghp_0123456789abcdefghijABCDEFGHIJ',
    signed: 'https://bucket.example/obj?X-Amz-Signature=deadbeefcafe&X-Amz-Credential=AKIDEXAMPLE&size=1',
    email: 'reach person@example.com now',
  };
  const SECRETS = [
    'abcdefghijklmnop1234',
    JWT,
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'BBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    'live0123456789abcdefghij',
    '0123456789abcdefghijABCDEFGHIJ',
    'deadbeefcafe',
    'AKIDEXAMPLE',
    'person@example.com',
  ];

  it('scrubs them before the sink stores a row', async () => {
    const { db } = await setup();
    const principal: Principal = { subject: 'alice', clientId: 'client-1', scopes: [], expiresAt: 0, kind: 'user' };
    await sqlAuditSink(db).record(principal, {
      action: 'gateway.tool.invoke',
      outcome: 'error',
      target: SEEDED.signed,
      detail: { ...SEEDED, code: 'tool_error' },
    });
    const stored = JSON.stringify((await db.prepare('SELECT target, detail FROM audit_events').all()).results);
    for (const secret of SECRETS) expect(stored, secret).not.toContain(secret);
    // What is not a secret survives, so the record stays useful.
    expect(stored).toContain('size=1');
    expect(stored).toContain('tool_error');
  });

  it('scrubs them again in query output, covering rows stored before a rule existed', async () => {
    const { db, service } = await setup();
    await insert(db, [{ id: 's1', at: NOW - MINUTE, target: SEEDED.signed, detail: SEEDED }]);
    const answers = JSON.stringify([
      await service.searchAudit('alice', {}),
      await service.searchLogs('alice', {}),
      await service.getLog('alice', 's1'),
    ]);
    for (const secret of SECRETS) expect(answers, secret).not.toContain(secret);
  });
});

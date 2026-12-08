import { CONSOLE_SIGNIN_ERRORS } from '@agentkit-mcp/core';
import { describe, expect, it } from 'vitest';
import { classifyFailure } from '../src/app/api.js';
import { NAV, navLock } from '../src/app/app.js';
import { readIncidents, readSnapshot } from '../src/app/optional-views.js';
import { auditQuery, readAuditFilters } from '../src/app/pages/audit.js';
import { readTraceFilters, traceQuery } from '../src/app/pages/traces.js';
import { signInErrorMessage, signInMessage } from '../src/app/sign-in.js';

const NOW = Date.parse('2026-12-06T10:00:00Z');

describe('explorer filters', () => {
  it('reads audit filters from the URL and drops unknown values', () => {
    const filters = readAuditFilters(new URLSearchParams('hours=5&outcome=bogus&severity=error&action=gateway.tool.*'));
    expect(filters).toMatchObject({ hours: 24, outcome: '', severity: 'error', action: 'gateway.tool.*' });
    expect(auditQuery(filters, NOW)).toMatchObject({ since: '2026-12-05T10:00:00Z', severity: 'error', limit: 50 });
  });

  it('reads trace filters and keeps the duration numeric', () => {
    const filters = readTraceFilters(new URLSearchParams('hours=1&error=true&minDurationMs=12x'));
    expect(filters).toMatchObject({ hours: 1, errorOnly: true, minDurationMs: '' });
    const query = traceQuery({ ...filters, minDurationMs: '250' }, NOW);
    expect(query).toMatchObject({ since: '2026-12-06T09:00:00Z', error: true, minDurationMs: 250 });
  });
});

describe('optional views', () => {
  it('reads a snapshot defensively', () => {
    const view = readSnapshot({
      checkedAt: '2026-12-06T10:00:00Z',
      liveness: { status: 'healthy' },
      readiness: { status: 'invented' },
      functional: { status: 'degraded', signals: { audit: { status: 'failing', count: 2, reason: 'disk' } } },
    });
    expect(view?.readiness?.status).toBe('unknown');
    expect(view?.functionalStatus).toBe('degraded');
    expect(view?.functional).toEqual([
      { name: 'audit', status: 'failing', count: 2, reason: 'disk', observedAt: null },
    ]);
    expect(readSnapshot('nope')).toBeNull();
  });

  it('drops and counts malformed incidents', () => {
    const { items, dropped } = readIncidents({
      items: [{ id: 'i1', title: 'T', severity: 'error', status: 'open' }, 7],
    });
    expect(items.map((item) => item.id)).toEqual(['i1']);
    expect(dropped).toBe(1);
    expect(readIncidents(null).items).toEqual([]);
  });
});

describe('navigation', () => {
  const connections = NAV.flatMap((section) => section.items).find((item) => item.path === '/connections');
  const audit = NAV.flatMap((section) => section.items).find((item) => item.path === '/observability/audit');

  it('locks entries the session may not open, naming the scope', () => {
    if (!connections || !audit) throw new Error('navigation entries missing');
    expect(navLock(connections, ['observability:read'], undefined)).toBe('needs mcp:manage');
    expect(navLock(connections, ['mcp:manage'], undefined)).toBeNull();
    expect(navLock(audit, ['observability:read'], ['mcp:manage'])).toBe('off on this instance');
  });
});

describe('sign-in messages', () => {
  it('explains each refusal without echoing the token', () => {
    expect(signInMessage(classifyFailure(403, { error: 'separation_of_duties' }, 1))).toMatch(/mcp:invoke/);
    expect(signInMessage(classifyFailure(403, { error: 'principal_not_allowed' }, 1))).toMatch(/person/);
    expect(signInMessage(classifyFailure(401, { error: 'invalid_token' }, 1))).toMatch(/expired/);
  });

  it('words every error the sign-in callback can report, and nothing else', () => {
    for (const code of CONSOLE_SIGNIN_ERRORS) expect(signInErrorMessage(code)).toEqual(expect.any(String));
    expect(signInErrorMessage('<script>')).toBeUndefined();
  });
});

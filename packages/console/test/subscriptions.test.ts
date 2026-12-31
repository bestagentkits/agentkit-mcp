import type { SubscriptionAccountUsage } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import type { ConsoleClient } from '../src/app/api.js';
import { NAV, navLock, renewLink, TITLES } from '../src/app/app.js';
import { refreshMessage } from '../src/app/pages/subscription-account.js';
import { allAccounts, approveDevicePairings } from '../src/app/pages/subscription-decision.js';
import {
  apiKeyProblem,
  bindingMessage,
  readResultMessage,
  readResultTone,
} from '../src/app/pages/subscription-gateway-source.js';
import { RETENTION_CHOICES } from '../src/app/pages/subscription-history.js';
import { parseRoute } from '../src/app/router.js';
import { loginHref } from '../src/app/sign-in.js';
import {
  ALERT_RULE_LABELS,
  accountTitle,
  alertText,
  alertTone,
  confirmationMatches,
  continueTarget,
  costLabel,
  deciderBlock,
  freshnessTone,
  groupsOf,
  initialChoice,
  intentEffect,
  intentStatus,
  intentTone,
  listedIntentStatus,
  localTime,
  lowestRemaining,
  meterValue,
  newestObservation,
  percentLabel,
  pointRemaining,
  remainingTone,
  sparklinePoints,
  stepLabel,
  windowLabel,
} from '../src/app/subscriptions.js';

const NOW = Date.parse('2026-12-11T10:00:00Z');

function window(remainingPercent: number | null, freshness: string, observedAt: string) {
  return {
    kind: 'five_hour',
    durationSeconds: 18_000,
    remainingPercent,
    usedPercent: remainingPercent === null ? null : 100 - remainingPercent,
    resetAt: '2026-12-11T15:00:00Z',
    freshness,
    provenance: { observedAt, sourceKind: 'cli', integration: 'codex-cli' },
  };
}

const usage = {
  account: { id: 'sa_1', provider: 'codex', alias: 'work', plan: 'pro', identity: 'provider' },
  pools: [
    {
      group: 'default',
      workspace: null,
      reporters: 2,
      windows: [window(70, 'fresh', '2026-12-11T09:00:00Z'), window(5, 'expired', '2026-12-10T09:00:00Z')],
    },
    { group: 'gpt-5', workspace: null, reporters: 1, windows: [window(40, 'stale', '2026-12-11T09:30:00Z')] },
  ],
  truncated: false,
} as unknown as SubscriptionAccountUsage;

describe('subscription routes', () => {
  it('maps the subscription pages, including the consent link the gateway hands out', () => {
    expect(parseRoute('/console/subscriptions')).toEqual({ page: 'subscriptions' });
    expect(parseRoute('/console/subscriptions/accounts/sa_1')).toEqual({ page: 'subscription_account', id: 'sa_1' });
    expect(parseRoute('/console/subscriptions/intents/si_abc')).toEqual({ page: 'subscription_intent', id: 'si_abc' });
    expect(parseRoute('/console/subscriptions/pairings/sd_1')).toEqual({ page: 'subscription_pairing', id: 'sd_1' });
    for (const path of [
      '/console/subscriptions/intents',
      '/console/subscriptions/intents/a/b',
      '/console/subscriptions/other/x',
      '/console/subscriptions/intents/..',
    ]) {
      expect(parseRoute(path)).toEqual({ page: 'not_found' });
    }
  });

  it('puts every subscription page under one navigation entry locked behind subscriptions:manage', () => {
    const item = NAV.flatMap((section) => section.items).find((entry) => entry.path === '/subscriptions');
    expect(item?.pages).toEqual([
      'subscriptions',
      'subscription_account',
      'subscription_intent',
      'subscription_pairing',
    ]);
    if (!item) throw new Error('missing');
    expect(navLock(item, ['subscriptions:manage'], ['subscriptions:manage'])).toBeNull();
    expect(navLock(item, ['mcp:manage'], ['subscriptions:manage'])).toBe('needs subscriptions:manage');
    expect(navLock(item, ['subscriptions:manage'], ['mcp:manage'])).toBe('off on this instance');
    for (const page of item.pages) expect(TITLES[page]).toBeTruthy();
  });

  it('offers reauthorization only for a missing console grant that the issuer offers', () => {
    for (const item of NAV.flatMap((section) => section.items).filter(
      (item) => item.scope === 'subscriptions:manage' || item.scope === 'swarm:manage',
    )) {
      const scope = String(item.scope);
      expect(renewLink(item, 'needs ' + scope, [scope])).toBe(
        '/console/login?return_to=' + encodeURIComponent('/console' + item.path),
      );
      expect(renewLink(item, 'off on this instance', [scope])).toBeNull();
      expect(renewLink(item, null, [scope])).toBeNull();
      expect(renewLink(item, 'needs ' + scope, [])).toBeNull();
    }
  });

  it('carries the opened console page through sign-in, and nothing else', () => {
    expect(loginHref('/console/subscriptions/intents/si_1')).toBe(
      '/console/login?return_to=%2Fconsole%2Fsubscriptions%2Fintents%2Fsi_1',
    );
    expect(loginHref('/elsewhere')).toBe('/console/login');
    // A page a link filled in keeps its query through sign-in; other pages do not (ADR 0088).
    for (const page of ['/console/connections/new', '/console/databases/new', '/console/ssh']) {
      expect(loginHref(page, '?name=shop')).toBe(`/console/login?return_to=${encodeURIComponent(`${page}?name=shop`)}`);
    }
    expect(loginHref('/console/connections', '?name=shop')).toBe('/console/login?return_to=%2Fconsole%2Fconnections');
    expect(loginHref('/console/swarm/github')).toBe('/console/login?return_to=%2Fconsole%2Fswarm%2Fgithub');
    expect(loginHref('/console')).toBe('/console/login');
    expect(loginHref(`/console/${'a'.repeat(600)}`)).toBe('/console/login');
  });
});

describe('a GitHub connection interrupted by the console sign-in', () => {
  it('comes back to a page that says so, without what GitHub sent', () => {
    const href = loginHref('/console/swarm/github', '?code=from-github&state=from-gateway');
    expect(href).toBe('/console/login?return_to=%2Fconsole%2Fswarm%2Fgithub%2Finterrupted');
    expect(loginHref('/console/swarm/github/interrupted', '')).toBe(href);
    expect(loginHref('/console/swarm', '?code=x&state=y')).toBe('/console/login?return_to=%2Fconsole%2Fswarm');
    expect(parseRoute('/console/swarm/github/interrupted')).toEqual({ page: 'swarm_github' });
  });
});

describe('subscription wording', () => {
  it('refuses a session that cannot decide, saying why', () => {
    expect(deciderBlock(['subscriptions:manage', 'mcp:manage'])).toBeNull();
    expect(deciderBlock(['mcp:manage'])).toContain('does not hold subscriptions:manage');
    expect(deciderBlock(['subscriptions:manage', 'subscriptions:read', 'mcp:invoke'])).toContain(
      'subscriptions:read, mcp:invoke',
    );
  });

  it('never shows unknown quota as zero or full', () => {
    expect(percentLabel(null)).toBe('unknown');
    expect(percentLabel(Number.NaN)).toBe('unknown');
    expect(percentLabel(12.345)).toBe('12.3%');
    expect(meterValue(null)).toBeNull();
    expect(meterValue(140)).toBe(100);
    expect(meterValue(-3)).toBe(0);
    expect(remainingTone(null, 'fresh')).toBe('unknown');
    expect(remainingTone(80, 'expired')).toBe('unknown');
    expect(remainingTone(5, 'fresh')).toBe('error');
    expect(remainingTone(80, 'stale')).toBe('warn');
    expect(remainingTone(80, 'fresh')).toBe('ok');
    expect(freshnessTone('fresh')).toBe('ok');
    expect(freshnessTone('stale')).toBe('warn');
    expect(freshnessTone('expired')).toBe('unknown');
  });

  it('names windows, accounts, groups and the lowest current remaining', () => {
    expect(windowLabel('five_hour', 18_000)).toBe('5-hour window');
    expect(windowLabel('custom', 7200)).toBe('2-hour window');
    expect(windowLabel('other', null)).toBe('Other window');
    expect(accountTitle({ alias: 'work', provider: 'codex' })).toBe('work (codex)');
    expect(accountTitle({ alias: null, provider: 'codex' })).toBe('codex');
    expect(groupsOf(usage)).toEqual(['default', 'gpt-5']);
    // The expired 5% window no longer counts.
    expect(lowestRemaining(usage)).toEqual({ percent: 40, freshness: 'stale' });
    expect(newestObservation(usage)).toBe('2026-12-11T09:30:00Z');
  });

  it('writes reset times in the reader own time zone with the zone named', () => {
    const text = localTime('2026-12-11T15:00:00Z', { timeZone: 'Asia/Ho_Chi_Minh', locale: 'en-US' });
    expect(text).toContain('10:00');
    expect(text).toMatch(/GMT\+7/);
    expect(localTime('2026-12-11T15:00:00Z', { timeZone: 'UTC', locale: 'en-US' })).toContain('03:00');
    expect(localTime(null)).toBe('unknown');
    expect(localTime('not a time')).toBe('unknown');
  });

  it('says what an approval does for each intent kind, and when a pending intent has expired', () => {
    expect(intentEffect({ kind: 'grant', clientId: 'cli', provider: 'codex' })).toContain('no inference');
    expect(intentEffect({ kind: 'connect', clientId: 'cli', provider: 'codex' })).toContain('you connect now');
    expect(intentEffect({ kind: 'disconnect', clientId: 'cli', provider: 'codex' })).toContain('unlinked');
    expect(intentStatus({ status: 'pending', expiresAt: '2026-12-11T09:59:59Z' }, NOW)).toBe('expired');
    expect(intentStatus({ status: 'pending', expiresAt: '2026-12-11T10:05:00Z' }, NOW)).toBe('pending');
    expect(intentStatus({ status: 'denied', expiresAt: '2026-12-11T09:00:00Z' }, NOW)).toBe('denied');
  });

  it('explains each refresh answer', () => {
    expect(refreshMessage({ status: 'requested' } as never)).toContain('reload in a minute');
    expect(refreshMessage({ status: 'offline', retryAfterSeconds: 30 } as never)).toContain('30 seconds');
    expect(refreshMessage({ status: 'unsupported' } as never)).toContain('No device of this account can be asked');
  });
});

describe('destructive confirmation and the continue link', () => {
  it('enables a deletion only after the confirmation word', () => {
    expect(confirmationMatches('delete')).toBe(true);
    expect(confirmationMatches('  Delete ')).toBe(true);
    expect(confirmationMatches('')).toBe(false);
    expect(confirmationMatches('yes')).toBe(false);
  });

  it('follows a continue link only to loopback or this console origin', () => {
    const origin = 'https://gw.example.test';
    expect(continueTarget('http://127.0.0.1:8765/cb?code=1', origin)).toBe('http://127.0.0.1:8765/cb?code=1');
    expect(continueTarget('http://localhost:9/cb', origin)).toBe('http://localhost:9/cb');
    expect(continueTarget('https://gw.example.test/done', origin)).toBe('https://gw.example.test/done');
    for (const value of [
      null,
      '',
      'not a url',
      'http://gw.example.test/done',
      'https://evil.example.test/cb',
      'javascript:alert(1)',
      'http://user:pw@127.0.0.1/cb',
      'http://127.0.0.1/cb#frag',
    ]) {
      expect(continueTarget(value, origin)).toBeNull();
    }
  });
});

describe('account choices and open intents', () => {
  it('pre-selects an account only when it is the only candidate', () => {
    expect(initialChoice([])).toBe('');
    expect(initialChoice(['sa_1'])).toBe('sa_1');
    expect(initialChoice(['sa_1', 'sa_2'])).toBe('');
  });

  it('lists an approved disconnect as unfinished, so the overview offers to finish it', () => {
    const base = { kind: 'disconnect' as const, expiresAt: '2026-12-11T09:00:00Z' };
    expect(listedIntentStatus({ ...base, status: 'approved' }, NOW)).toBe('unfinished');
    expect(intentTone('unfinished')).toBe('warn');
    expect(listedIntentStatus({ ...base, kind: 'grant', status: 'approved' }, NOW)).toBe('approved');
    expect(listedIntentStatus({ ...base, status: 'pending' }, NOW)).toBe('expired');
  });

  it("reads every page of the owner's accounts for a picker, and stops at the first failure", async () => {
    const account = (n: number) => ({
      id: `sa_${n}`,
      provider: 'codex',
      alias: null,
      plan: null,
      identity: 'manual' as const,
      createdAt: '2026-12-11T09:00:00Z',
      updatedAt: '2026-12-11T09:00:00Z',
    });
    const calls: unknown[] = [];
    const pages = (fail: boolean) =>
      ({
        get: async (_key: string, _params: unknown, query: { offset: number; provider: string; limit: number }) => {
          calls.push(query);
          if (fail && query.offset > 0) {
            return { ok: false, kind: 'error', status: 500, code: 'internal_error', message: 'x', receivedAt: 0 };
          }
          const start = query.offset;
          const count = Math.min(100, 230 - start);
          return {
            ok: true,
            status: 200,
            receivedAt: 0,
            data: {
              accounts: Array.from({ length: count }, (_, i) => account(start + i)),
              nextOffset: start + count < 230 ? start + count : null,
            },
          };
        },
      }) as unknown as ConsoleClient;
    const all = await allAccounts(pages(false), 'codex');
    expect(all.ok && all.data.accounts.length).toBe(230);
    expect(all.ok && all.data.nextOffset).toBeNull();
    expect(calls).toEqual([
      { provider: 'codex', limit: 100, offset: 0 },
      { provider: 'codex', limit: 100, offset: 100 },
      { provider: 'codex', limit: 100, offset: 200 },
    ]);
    const failed = await allAccounts(pages(true), 'codex');
    expect(failed.ok).toBe(false);
  });
});

describe('gateway-managed OpenCode Go panel helpers', () => {
  it('checks only the shape of a pasted key', () => {
    expect(apiKeyProblem('')).toMatch(/Paste/);
    expect(apiKeyProblem('short')).toMatch(/16 to 512/);
    expect(apiKeyProblem(`${'a'.repeat(20)} b`)).toMatch(/without spaces/);
    expect(apiKeyProblem('a'.repeat(20))).toBeNull();
  });

  it('explains every read result, and tones only ok as ok', () => {
    for (const result of [
      null,
      'ok',
      'credential_rejected',
      'no_subscription',
      'redirect_refused',
      'provider_rate_limited',
      'provider_unavailable',
      'not_linked',
      'conflict',
    ]) {
      expect(readResultMessage(result).length, String(result)).toBeGreaterThan(10);
    }
    expect(readResultTone('ok')).toBe('ok');
    expect(readResultTone('credential_rejected')).toBe('warn');
    expect(readResultTone(null)).toBe('unknown');
  });

  it('says when an unlinked source stores no readings and how to fix or delete it', () => {
    expect(bindingMessage('linked')).toMatch(/recorded for this account/);
    for (const status of ['unlinked', 'pending', null] as const) {
      expect(bindingMessage(status), String(status)).toMatch(/not stored.*delete the stored key/);
    }
  });
});

describe('quota history and alerts', () => {
  const point = (at: string, remainingPercent: number | null) => ({
    at,
    periodResetAt: null,
    usedPercent: remainingPercent === null ? null : 100 - remainingPercent,
    remainingPercent,
    status: remainingPercent === null ? ('unknown' as const) : ('ok' as const),
    sourceKind: 'device' as const,
  });

  it('draws known readings only, never an unknown one as zero', () => {
    const end = Date.parse('2026-12-11T11:00:00Z');
    expect(sparklinePoints([], end)).toBeNull();
    expect(sparklinePoints([point('2026-12-11T10:00:00Z', null)], end)).toBeNull();
    expect(
      sparklinePoints(
        [point('2026-12-11T10:00:00Z', 100), point('2026-12-11T10:30:00Z', null), point('2026-12-11T11:00:00Z', 50)],
        end,
      ),
    ).toEqual([
      { x: 0, y: 0 },
      { x: 160, y: 16 },
    ]);
  });

  it('reads a point that reports only the used share as 100 minus it, and keeps a single point', () => {
    const end = Date.parse('2026-12-11T11:00:00Z');
    const usedOnly = { ...point('2026-12-11T10:00:00Z', null), usedPercent: 25 };
    expect(pointRemaining(usedOnly)).toBe(75);
    expect(sparklinePoints([usedOnly], end)).toEqual([{ x: 0, y: 8 }]);
    expect(stepLabel(900)).toBe('15 minutes');
    expect(stepLabel(3600)).toBe('1 hour');
    expect(stepLabel(11_700)).toBe('3.3 hours');
    expect(stepLabel(10_800)).toBe('3 hours');
  });

  it('words every alert rule with what to do, and tones by severity and status', () => {
    for (const rule of ['low_quota', 'window_reset', 'stale_device', 'reconnect_needed'] as const) {
      expect(ALERT_RULE_LABELS[rule]).toBeTruthy();
      const text = alertText({
        rule,
        detail: { group: 'default', kind: 'weekly', durationSeconds: 604_800, remainingPercent: 5, deviceId: 'dev-a' },
      });
      expect(text.length).toBeGreaterThan(20);
    }
    expect(alertText({ rule: 'low_quota', detail: { kind: 'weekly', group: 'g', remainingPercent: null } })).toContain(
      'unknown',
    );
    expect(alertTone({ severity: 'error', status: 'open' })).toBe('error');
    expect(alertTone({ severity: 'warning', status: 'open' })).toBe('warn');
    expect(alertTone({ severity: 'info', status: 'open' })).toBe('unknown');
    expect(alertTone({ severity: 'error', status: 'resolved' })).toBe('ok');
  });

  it('labels the owner-entered cost apart from any usage figure', () => {
    expect(costLabel(null)).toBe('not set');
    expect(costLabel({ amount: 20, currency: 'USD', period: 'monthly', updatedAt: '2026-12-11T10:00:00Z' })).toMatch(
      /^20 USD per month$/,
    );
    expect(costLabel({ amount: 200, currency: 'EUR', period: 'yearly', updatedAt: '2026-12-11T10:00:00Z' })).toMatch(
      /per year$/,
    );
    expect(RETENTION_CHOICES).toContain(30);
    expect(Math.max(...RETENTION_CHOICES)).toBe(90);
  });
});

describe('approveDevicePairings', () => {
  const pairing = (id: string, provider: string) =>
    ({ id, provider, deviceId: 'dev-a' }) as unknown as Parameters<typeof approveDevicePairings>[1][number]['item'];
  const fail = (kind: string, code: string) => ({ ok: false, kind, status: 400, code, message: 'x', receivedAt: 0 });

  it('approves each pairing, leaves the ones that need an account choice and counts failures', async () => {
    const sent: unknown[] = [];
    const answers: Record<string, unknown> = {
      sd_1: { ok: true, status: 200, receivedAt: 0, data: {} },
      sd_2: fail('error', 'account_required'),
      sd_3: fail('error', 'expired'),
    };
    const client = {
      post: async (_key: string, params: { id: string }, body: unknown) => {
        sent.push({ id: params.id, body });
        return answers[params.id];
      },
    } as unknown as ConsoleClient;
    const outcome = await approveDevicePairings(client, [
      { item: pairing('sd_1', 'codex'), body: { approve: true, accountId: 'sa_1' } },
      { item: pairing('sd_2', 'agy') },
      { item: pairing('sd_3', 'claude') },
    ]);
    expect(outcome.approved).toEqual(['codex']);
    expect(outcome.left.map((item) => item.id)).toEqual(['sd_2']);
    expect(outcome.failed.map((failure) => [failure.item.id, failure.message])).toEqual([['sd_3', 'x']]);
    expect(sent).toEqual([
      { id: 'sd_1', body: { approve: true, accountId: 'sa_1' } },
      { id: 'sd_2', body: { approve: true } },
      { id: 'sd_3', body: { approve: true } },
    ]);
  });

  it('stops at a sign-out', async () => {
    let calls = 0;
    const client = {
      post: async () => {
        calls += 1;
        return fail('signed_out', 'unauthorized');
      },
    } as unknown as ConsoleClient;
    const outcome = await approveDevicePairings(client, [
      { item: pairing('sd_1', 'codex') },
      { item: pairing('sd_2', 'agy') },
    ]);
    expect(calls).toBe(1);
    expect(outcome).toEqual({ approved: [], left: [], failed: [] });
  });
});

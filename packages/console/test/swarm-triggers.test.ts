import { describe, expect, it } from 'vitest';
import { parseRoute } from '../src/app/router.js';
import {
  decisionLine,
  outcomeLine,
  parseLogins,
  parseRepository,
  presetLimits,
  ruleStatus,
} from '../src/app/swarm-triggers.js';

describe('rules for work from GitHub', () => {
  it('has its own page under Swarm', () => {
    expect(parseRoute('/console/swarm/triggers')).toEqual({ page: 'swarm_triggers' });
  });

  it('offers limits that work, never above what the person allows', () => {
    expect(presetLimits({ perRunMicros: null, perDayMicros: null })).toEqual({
      perRun: 2_000_000,
      perDay: 6_000_000,
    });
    expect(presetLimits({ perRunMicros: 5_000_000, perDayMicros: 1_000_000 })).toEqual({
      perRun: 1_000_000,
      perDay: 1_000_000,
    });
  });

  it('takes a repository as typed or pasted, and names separated anyhow', () => {
    for (const text of ['acme/shop', ' https://github.com/acme/shop/ ', 'github.com/acme/shop.git']) {
      expect(parseRepository(text), text).toBe('acme/shop');
    }
    expect(parseRepository('shop')).toBeNull();
    expect(parseRepository('https://github.com/acme/shop/issues/1')).toBeNull();
    expect(parseLogins('@Ann, bo  ann')).toEqual(['ann', 'bo']);
    expect(parseLogins('')).toEqual([]);
    expect(parseLogins('not/a name')).toBeNull();
  });

  it('says in words how a rule stands', () => {
    expect(ruleStatus({ state: 'active', expiresAt: 10 }, 5).label).toBe('On');
    expect(ruleStatus({ state: 'paused', expiresAt: 10 }, 5).label).toBe('Paused');
    expect(ruleStatus({ state: 'active', expiresAt: 10 }, 10).label).toBe('Ran out');
    expect(ruleStatus({ state: 'revoked', expiresAt: 10 }, 5).label).toBe('Ended');
  });

  it('says why nothing started without a code of the gateway', () => {
    const line = (reason: string) => outcomeLine({ at: 0, issue: 4, kind: 'comment', result: 'refused', reason });
    expect(line('day_limit')).toBe(
      'Issue #4, comment: nothing started, because this rule’s limit for the day is used up.',
    );
    expect(line('month_limit')).toContain('this rule’s limit for the month');
    expect(line('your_month_limit')).toContain('your limit for this month');
    expect(line('your_app_day_limit')).toContain('this rule’s app today');
    expect(line('something_new')).toBe('Issue #4, comment: nothing started, because it could not start.');
  });

  it('lets a rule be turned on only where the gateway would take it', () => {
    const decide = (blockedBy: string | null) => decisionLine({ decision: { wouldStart: !blockedBy, blockedBy } });
    expect(decide(null).canActivate).toBe(true);
    expect(decide('run_limit').canActivate).toBe(true);
    for (const period of ['day', 'month']) {
      const decision = decide(`${period}_limit`);
      expect(decision.canActivate).toBe(true);
      expect(decision.text).toContain(`UTC ${period}`);
    }
    expect(decide('approval_required').canActivate).toBe(false);
    expect(decide('emergency_stopped').canActivate).toBe(false);
    const why = 'Your limit for this month is 6.00 USD, and 0.50 USD of it is left';
    expect(decisionLine({ decision: { wouldStart: false, blockedBy: 'approval_required', why } }).text).toContain(why);
  });
});

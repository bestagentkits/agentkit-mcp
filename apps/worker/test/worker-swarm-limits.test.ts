/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { parseConfig } from '@agentkit-mcp/core';
import { afterEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import type { SqlDatabase } from '../../../packages/core/src/store/sql.js';
import { runtimeChannel } from '../../../packages/core/src/swarm/channels.js';
import { g2Harness, limitRaces } from '../../../packages/core/test/swarm/limit-races.js';
import { agent, owner, task, value } from '../../../packages/core/test/swarm/swarm-harness.js';
import { triggerRaces } from '../../../packages/core/test/swarm/trigger-races.js';
import { production, staging, wrangler } from './wrangler-config.js';

describe('the Swarm limits of the hosted gateway', () => {
  it.each([
    ['staging', staging, 25],
    ['production', production, 100],
  ])('are set for %s: 20 USD for each person and, for everyone, $2 USD a day', (_, vars, everyone) => {
    // Without the module the settings are read all the same, so turning it on later finds them.
    expect(vars).toMatchObject({ SWARM_MAX_USD_PER_OWNER_DAY: '20', SWARM_MAX_USD_PER_DAY: String(everyone) });
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: vars.MCP_RESOURCE_URL,
        OAUTH_ISSUER: vars.OAUTH_ISSUER,
        CONSOLE_ENABLED: vars.CONSOLE_ENABLED,
        CONSOLE_OAUTH_CLIENT_ID: vars.CONSOLE_OAUTH_CLIENT_ID,
        MODULES: vars.MODULES,
        SWARM_MAX_USD_PER_OWNER_DAY: vars.SWARM_MAX_USD_PER_OWNER_DAY,
        SWARM_MAX_USD_PER_DAY: vars.SWARM_MAX_USD_PER_DAY,
        SWARM_LIMITS_CLIENT_ID: vars.SWARM_LIMITS_CLIENT_ID,
        // Synthetic secrets, built here.
        DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: btoa('\u0007'.repeat(32)) }),
        SWARM_ENABLED: 'true',
        SWARM_RUNTIME_KEY: 'k'.repeat(32),
      },
      { version: '1' },
    );
    expect(config.swarmOperatorLimits).toEqual({ perOwnerDayMicros: 20_000_000, perDayMicros: everyone * 1_000_000 });
    // The authorization server's client for its account pages, which its token endpoint never serves.
    expect(config.swarmLimitsClientId).toBe('agentkit-mcp-approvals');
  });

  it('allows ten issues on both hosted gateways without changing local defaults', () => {
    expect(wrangler.vars).not.toHaveProperty('SWARM_ISSUES_PER_RUN');
    expect(production.SWARM_ISSUES_PER_RUN).toBe('10');
    expect(staging).toMatchObject({ SWARM_ISSUES_PER_RUN: '10', SWARM_OWNER_ONLY: 'true' });
  });

  it('applies G2 only on owner-restricted staging within both existing daily caps', () => {
    for (const target of [wrangler, wrangler.env.production]) {
      expect(target?.vars?.SWARM_G2_LIMITS_ENABLED).not.toBe('true');
    }
    expect(wrangler.env.staging?.vars).toMatchObject({
      DEPLOY_ENV: 'staging',
      SWARM_G2_LIMITS_ENABLED: 'true',
      SWARM_OWNER_ONLY: 'true',
      SWARM_ISSUES_PER_RUN: '10',
      SWARM_MAX_USD_PER_OWNER_DAY: '20',
      SWARM_MAX_USD_PER_DAY: '25',
    });
  });

  it('are left out of the local defaults, where the operator chooses', () => {
    expect(Object.keys(wrangler.vars).filter((name) => name.startsWith('SWARM_MAX'))).toEqual([]);
  });
});

/** The gateway's own statements on Cloudflare's D1 implementation, in memory. Nothing remote is touched. */
describe('starts at the same moment on D1', () => {
  let dispose = async () => {};
  afterEach(() => dispose());
  const open = async () => {
    const proxy = await getPlatformProxy<{ DB: SqlDatabase }>({
      configPath: new URL('../wrangler.jsonc', import.meta.url).pathname,
      persist: false,
    });
    dispose = proxy.dispose;
    return proxy.env.DB;
  };
  it('exchanges a question and one reply on D1 after both sessions start, then purges both copies', async () => {
    const h = await g2Harness(await open());
    const start = async (key: string) => {
      const result = value(await h.trial.start(agent(), task(key), 'mcp'));
      if (result.status !== 'started') throw new Error('Expected a running session');
      return result.run.runId;
    };
    const a = await start('one'),
      b = await start('two');
    const channelId = value(
      await h.trial.channel(owner(), { action: 'create', name: 'D1', requestId: 'one', runIds: [a, b] }),
    ).channels?.[0]?.channelId;
    expect(channelId).toBeTruthy();
    const call = (id: string, input: unknown) => runtimeChannel(h.db, agent().subject, id, input, () => h.clock.now);
    const question = await call(a, {
      action: 'send',
      kind: 'question',
      channelId,
      to: b,
      text: 'Which color?',
      requestId: 'ask',
    });
    if (!question.ok || !question.messageId) throw new Error('Expected a question');
    expect(await call(b, { action: 'read', channelId })).toMatchObject({ messages: [{ from: a, to: b }] });
    const reply = { action: 'send', replyTo: question.messageId, channelId, text: 'Blue', requestId: 'reply' };
    const results = await Promise.all([call(b, reply), call(b, reply)]);
    expect(results[0]).toEqual(results[1]);
    expect(await call(a, { action: 'read', channelId, after: 1 })).toMatchObject({
      messages: [{ from: b, to: a, kind: 'reply' }],
    });
    await h.db.prepare("UPDATE swarm_runs SET content_state='purging' WHERE id=?").bind(a).run();
    expect(await h.rows('SELECT id FROM swarm_channel_messages')).toEqual([]);
  }, 60000);
  const races = limitRaces(open);
  const triggers = triggerRaces(open);
  it('reserve two G2 slots across clients and stop both without affecting other owners', races.twoSlots, 60_000);
  it('never pass a limit with caps the callers named', races.namedCaps, 60_000);
  it('never pass a limit with caps the gateway offers', races.offeredCaps, 60_000);
  it('hold once for the same call', races.sameCall, 60_000);
  it('are named or refused when a limit is lowered', races.startAndLower, 60_000);
  it('need a decision when a limit is lowered first', races.lowerAndStart, 60_000);
  it('never pass a limit when caps are raised', races.raises, 60_000);
  it('keep the limits of a month and of an app', races.monthAndApp, 60_000);
  it('never make a limit larger when two callers lower it', races.lowerings, 60_000);
  it('start one run when two GitHub triggers arrive together', triggers.twoDeliveries, 60_000);
  it('start nothing past a pause or a revoke of the rule', triggers.againstPauseAndRevoke, 60_000);
  it('write one status comment when two passes meet', triggers.twoCommentPosts, 60_000);
});

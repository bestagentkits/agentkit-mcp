import { describe, expect, it } from 'vitest';
import { toB64url } from '../src/apivault/device/device-crypto.js';
import { effectiveScopes, type Principal } from '../src/auth/principal.js';
import { SCOPES } from '../src/auth/scopes.js';
import {
  DEFAULT_ARTIFACTS_MAX_BYTES,
  DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
  MAX_ARTIFACTS_MAX_BYTES,
  MAX_UPSTREAM_MAX_RESULT_BYTES,
  parseConfig,
} from '../src/config.js';
import { deciderGate } from '../src/subscriptions/subscription-access.js';
import { SUBSCRIPTIONS_ON } from './gateway/gateway-harness.js';

const base = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
};

const KEYRING_FOR_LIBRARY = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });

describe('parseConfig', () => {
  it('parses a valid environment and defaults to required auth', () => {
    const config = parseConfig(base, { version: '1.0.0' });
    expect(config).toMatchObject({
      resourceUrl: 'https://staging.mcp.agentkit.best/mcp',
      issuer: 'https://staging.agentkit.best',
      authMode: 'required',
      allowedHosts: ['staging.mcp.agentkit.best'],
      version: '1.0.0',
    });
  });

  it('defaults UPSTREAM_MAX_RESULT_BYTES to 2 MiB and accepts values up to the maximum', () => {
    expect(parseConfig(base, { version: '1' }).upstreamMaxResultBytes).toBe(DEFAULT_UPSTREAM_MAX_RESULT_BYTES);
    expect(DEFAULT_UPSTREAM_MAX_RESULT_BYTES).toBe(2 * 1024 * 1024);
    expect(parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: '' }, { version: '1' }).upstreamMaxResultBytes).toBe(
      DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
    );
    expect(
      parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: ' 65536 ' }, { version: '1' }).upstreamMaxResultBytes,
    ).toBe(65536);
    expect(
      parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: String(MAX_UPSTREAM_MAX_RESULT_BYTES) }, { version: '1' })
        .upstreamMaxResultBytes,
    ).toBe(32 * 1024 * 1024);
  });

  it.each(['0', '-1', '1.5', '1e6', 'abc', String(32 * 1024 * 1024 + 1)])(
    'refuses UPSTREAM_MAX_RESULT_BYTES=%s',
    (value) => {
      expect(() => parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: value }, { version: '1' })).toThrow(
        /UPSTREAM_MAX_RESULT_BYTES must be a whole number of bytes from 1 to 33554432/,
      );
    },
  );

  it('refuses disabled auth on a public host', () => {
    expect(() => parseConfig({ ...base, AUTH_MODE: 'disabled' }, { version: '1' })).toThrow(/loopback/);
  });

  it('allows disabled auth on loopback', () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp', OAUTH_ISSUER: 'https://agentkit.best', AUTH_MODE: 'disabled' },
      { version: '1' },
    );
    expect(config.authMode).toBe('disabled');
  });

  it.each([
    ['plain http', { ...base, MCP_RESOURCE_URL: 'http://example.com/mcp' }, /https/],
    ['credentials in url', { ...base, OAUTH_ISSUER: 'https://u:p@agentkit.best' }, /credentials/],
    ['missing issuer', { MCP_RESOURCE_URL: base.MCP_RESOURCE_URL }, /OAUTH_ISSUER is required/],
    ['bad auth mode', { ...base, AUTH_MODE: 'open' }, /AUTH_MODE/],
  ])('rejects %s', (_label, env, message) => {
    expect(() => parseConfig(env as Record<string, string>, { version: '1' })).toThrow(message);
  });
});

describe('parseConfig SCHEDULED_REFRESH_LIMIT', () => {
  it('leaves the limit to the gateway default when unset or empty', () => {
    expect(parseConfig(base, { version: '1' }).scheduledRefreshLimit).toBeUndefined();
    expect(
      parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: ' ' }, { version: '1' }).scheduledRefreshLimit,
    ).toBeUndefined();
  });

  it('parses a whole number from 1 to 100', () => {
    expect(parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: '1' }, { version: '1' }).scheduledRefreshLimit).toBe(1);
    expect(parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: ' 50 ' }, { version: '1' }).scheduledRefreshLimit).toBe(50);
    expect(parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: '100' }, { version: '1' }).scheduledRefreshLimit).toBe(100);
  });

  it('refuses other values without echoing them', () => {
    for (const value of ['0', '101', '2.5', '-3', '1e2', 'ten', '0x10', '99999']) {
      let message = '';
      try {
        parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: value }, { version: '1' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('SCHEDULED_REFRESH_LIMIT must be a whole number from 1 to 100');
    }
  });
});

describe('parseConfig local diagnostics retention and quotas', () => {
  it('leaves every setting unset by default, so the gateway defaults apply', () => {
    const config = parseConfig(base, { version: '1' });
    expect(config.auditRetentionDays).toBeUndefined();
    expect(config.diagnosticRetentionDays).toBeUndefined();
    expect(config.localTraceRetentionDays).toBeUndefined();
    expect(config.localTraceMaxPerOwner).toBeUndefined();
    expect(config.productAnalyticsOptIn).toBe(false);
  });

  it('accepts each setting within its bounds', () => {
    const config = parseConfig(
      {
        ...base,
        AUDIT_RETENTION_DAYS: '30',
        DIAGNOSTIC_RETENTION_DAYS: '30',
        LOCAL_TRACE_RETENTION_DAYS: ' 3 ',
        LOCAL_TRACE_MAX_PER_OWNER: '50',
      },
      { version: '1' },
    );
    expect(config).toMatchObject({
      auditRetentionDays: 30,
      diagnosticRetentionDays: 30,
      localTraceRetentionDays: 3,
      localTraceMaxPerOwner: 50,
    });
    expect(parseConfig({ ...base, AUDIT_RETENTION_DAYS: '3650' }, { version: '1' }).auditRetentionDays).toBe(3650);
    expect(
      parseConfig({ ...base, API_VAULT_HISTORY_RETENTION_DAYS: '90' }, { version: '1' }).apiVaultHistoryRetentionDays,
    ).toBe(90);
  });

  it('refuses values outside the bounds the purge and trace writes keep', () => {
    const refused: [Record<string, string>, string][] = [
      [{ AUDIT_RETENTION_DAYS: '0' }, 'AUDIT_RETENTION_DAYS must be a whole number of days from 1 to 3650'],
      [{ AUDIT_RETENTION_DAYS: '3651' }, 'AUDIT_RETENTION_DAYS must be a whole number of days from 1 to 3650'],
      [{ AUDIT_RETENTION_DAYS: '7.5' }, 'AUDIT_RETENTION_DAYS must be a whole number of days from 1 to 3650'],
      [
        { DIAGNOSTIC_RETENTION_DAYS: '91' },
        'DIAGNOSTIC_RETENTION_DAYS must not exceed the audit retention (AUDIT_RETENTION_DAYS, 90 days)',
      ],
      [
        { AUDIT_RETENTION_DAYS: '10', DIAGNOSTIC_RETENTION_DAYS: '11' },
        'DIAGNOSTIC_RETENTION_DAYS must not exceed the audit retention (AUDIT_RETENTION_DAYS, 10 days)',
      ],
      // Local trace settings may only shorten or shrink the defaults.
      [{ LOCAL_TRACE_RETENTION_DAYS: '8' }, 'LOCAL_TRACE_RETENTION_DAYS must be a whole number of days from 1 to 7'],
      [
        { LOCAL_TRACE_MAX_PER_OWNER: '251' },
        'LOCAL_TRACE_MAX_PER_OWNER must be a whole number of traces from 1 to 250',
      ],
      [{ LOCAL_TRACE_MAX_PER_OWNER: '-1' }, 'LOCAL_TRACE_MAX_PER_OWNER must be a whole number of traces from 1 to 250'],
      [
        { API_VAULT_HISTORY_RETENTION_DAYS: '0' },
        'API_VAULT_HISTORY_RETENTION_DAYS must be a whole number of days from 1 to 90',
      ],
      [
        { API_VAULT_HISTORY_RETENTION_DAYS: '91' },
        'API_VAULT_HISTORY_RETENTION_DAYS must be a whole number of days from 1 to 90',
      ],
    ];
    for (const [env, message] of refused) {
      expect(() => parseConfig({ ...base, ...env }, { version: '1' }), JSON.stringify(env)).toThrow(message);
    }
  });
});

describe('parseConfig API Vault device route', () => {
  const seed = () => toB64url(crypto.getRandomValues(new Uint8Array(32)));
  const messageOf = (vars: Record<string, string>) => {
    try {
      parseConfig(Object.assign({ MODULES: 'gateway' }, base, vars), { version: '1' });
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };

  it('is off by default and keeps no grant key', () => {
    const config = parseConfig({ ...base, MODULES: 'gateway', API_VAULT_ENABLED: 'true' }, { version: '1' });
    expect(config.apiVaultDeviceEnabled).toBe(false);
    expect(config.apiVaultDeviceGrantKey).toBeUndefined();
  });

  it('accepts a canonical 32-byte seed with API Vault on', () => {
    const key = seed();
    const config = parseConfig(
      {
        ...base,
        MODULES: 'gateway',
        API_VAULT_ENABLED: 'true',
        API_VAULT_DEVICE_ENABLED: 'true',
        API_VAULT_DEVICE_GRANT_KEY: key,
      },
      { version: '1' },
    );
    expect(config.apiVaultDeviceEnabled).toBe(true);
    expect(config.apiVaultDeviceGrantKey).toBe(key);
  });

  it('refuses the device route without API Vault', () => {
    expect(messageOf({ API_VAULT_DEVICE_ENABLED: 'true', API_VAULT_DEVICE_GRANT_KEY: seed() })).toMatch(
      /needs API_VAULT_ENABLED/,
    );
  });

  it('refuses a missing, short, padded or non-canonical seed without echoing it', () => {
    const good = seed();
    // The last character of a 32-byte value carries two zero padding bits, so only every fourth
    // alphabet letter may end it; the next letter sets a padding bit.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(good.at(-1) ?? 'A');
    const nonCanonical = `${good.slice(0, 42)}${alphabet[last + 1]}`;
    for (const value of [undefined, '', good.slice(0, 40), `${good}=`, `${good.slice(0, 42)}+`, nonCanonical]) {
      const vars: Record<string, string> = { API_VAULT_ENABLED: 'true', API_VAULT_DEVICE_ENABLED: 'true' };
      if (value !== undefined) vars.API_VAULT_DEVICE_GRANT_KEY = value;
      const message = messageOf(vars);
      expect(message).toMatch(/needs API_VAULT_DEVICE_GRANT_KEY/);
      if (value) expect(message).not.toContain(value);
    }
  });
});

describe('parseConfig SCHEDULED_RUN_BUDGET', () => {
  it('leaves the plan to the free default when unset or empty', () => {
    expect(parseConfig(base, { version: '1' }).scheduledRunBudget).toBeUndefined();
    expect(parseConfig({ ...base, SCHEDULED_RUN_BUDGET: ' ' }, { version: '1' }).scheduledRunBudget).toBeUndefined();
  });

  it('parses free and paid, ignoring case and spaces', () => {
    expect(parseConfig({ ...base, SCHEDULED_RUN_BUDGET: 'free' }, { version: '1' }).scheduledRunBudget).toBe('free');
    expect(parseConfig({ ...base, SCHEDULED_RUN_BUDGET: ' Paid ' }, { version: '1' }).scheduledRunBudget).toBe('paid');
  });

  it('refuses other values at startup without echoing them', () => {
    for (const value of ['pro', 'unbounded', '900', 'free,paid']) {
      let message = '';
      try {
        parseConfig({ ...base, SCHEDULED_RUN_BUDGET: value }, { version: '1' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(
        'SCHEDULED_RUN_BUDGET must be one of free, paid: free for Workers Free (the default), paid for Workers Paid',
      );
    }
  });
});

describe('parseConfig SkillX settings', () => {
  const PIN = `@publisher/review-guardrails@1.2.0@sha256:${'a'.repeat(64)}`;

  it('leaves SkillX off when no package is configured', () => {
    expect(parseConfig(base, { version: '1' }).skillx).toBeUndefined();
  });

  it('parses pinned packages and defaults the registry to skillx.sh', () => {
    const config = parseConfig({ ...base, SKILLX_PACKAGES: ` ${PIN} , ${PIN}` }, { version: '1' });
    expect(config.skillx).toEqual({ baseUrl: 'https://skillx.sh', packages: [PIN] });
  });

  it('accepts a custom registry origin', () => {
    const config = parseConfig(
      { ...base, SKILLX_PACKAGES: PIN, SKILLX_BASE_URL: 'https://registry.example' },
      { version: '1' },
    );
    expect(config.skillx?.baseUrl).toBe('https://registry.example');
  });

  it('refuses an entitlement token without echoing it', () => {
    const token = 'sx_secret_value_never_echoed';
    let message = '';
    try {
      parseConfig({ ...base, SKILLX_PACKAGES: PIN, SKILLX_TOKEN: token }, { version: '1' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/SKILLX_TOKEN is not supported/);
    expect(message).not.toContain(token);
    expect(() => parseConfig({ ...base, SKILLX_TOKEN: token }, { version: '1' })).toThrow(/SKILLX_TOKEN/);
  });

  it.each([
    ['an unpinned identity', '@publisher/review-guardrails', /exact version and digest/],
    ['a version without a digest', '@publisher/review-guardrails@1.2.0', /exact version and digest/],
    ['an invalid version', `@publisher/review-guardrails@latest@sha256:${'a'.repeat(64)}`, /exact version/],
    ['a malformed identity', 'review-guardrails', /is invalid/],
    ['the reserved publisher', `@agentkit/kit@1.0.0@sha256:${'a'.repeat(64)}`, /reserved/],
    ['a reserved alias', `@publisher/ak-tools@1.0.0@sha256:${'a'.repeat(64)}`, /reserved/],
  ])('refuses %s', (_label, ref, pattern) => {
    expect(() => parseConfig({ ...base, SKILLX_PACKAGES: ref }, { version: '1' })).toThrow(pattern);
  });

  it('refuses two pins of one package', () => {
    const other = `@publisher/review-guardrails@1.3.0@sha256:${'b'.repeat(64)}`;
    expect(() => parseConfig({ ...base, SKILLX_PACKAGES: `${PIN},${other}` }, { version: '1' })).toThrow(
      /more than once/,
    );
  });

  it.each(['http://registry.example', 'https://registry.example/api', 'https://127.0.0.1', 'not a url'])(
    'refuses the registry URL %s',
    (url) => {
      expect(() => parseConfig({ ...base, SKILLX_PACKAGES: PIN, SKILLX_BASE_URL: url }, { version: '1' })).toThrow(
        /SKILLX_BASE_URL is invalid/,
      );
    },
  );

  it('refuses a registry URL without packages', () => {
    expect(() => parseConfig({ ...base, SKILLX_BASE_URL: 'https://registry.example' }, { version: '1' })).toThrow(
      /neither SKILLX_PACKAGES nor SKILL_LIBRARY_ENABLED uses it/,
    );
  });

  it('enables the skill library with the gateway module, on the configured registry', () => {
    const gateway = { ...base, MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING_FOR_LIBRARY };
    expect(parseConfig(gateway, { version: '1' }).skillLibrary).toBeUndefined();
    expect(parseConfig({ ...gateway, SKILL_LIBRARY_ENABLED: 'true' }, { version: '1' }).skillLibrary).toEqual({
      baseUrl: 'https://skillx.sh',
    });
    const custom = { ...gateway, SKILL_LIBRARY_ENABLED: 'true', SKILLX_BASE_URL: 'https://registry.example/' };
    const parsed = parseConfig(custom, { version: '1' });
    expect(parsed.skillLibrary).toEqual({ baseUrl: 'https://registry.example' });
    expect(parsed.skillx).toBeUndefined();
    expect(() => parseConfig({ ...base, SKILL_LIBRARY_ENABLED: 'true' }, { version: '1' })).toThrow(
      /needs the gateway module/,
    );
  });

  it('enables kit skills only with the library and the gateway client, on the listed channels', () => {
    const library = {
      ...base,
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING_FOR_LIBRARY,
      SKILL_LIBRARY_ENABLED: 'true',
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'agentkit-mcp-gateway',
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 'k'.repeat(40),
    };
    expect(parseConfig(library, { version: '1' }).kitSkills).toBeUndefined();
    expect(parseConfig({ ...library, KIT_SKILLS_ENABLED: 'true' }, { version: '1' }).kitSkills).toEqual({
      channels: ['stable', 'beta'],
    });
    expect(
      parseConfig({ ...library, KIT_SKILLS_ENABLED: 'true', KIT_SKILLS_CHANNELS: 'beta' }, { version: '1' }).kitSkills,
    ).toEqual({ channels: ['beta'] });
    for (const channels of ['dev', 'beta,beta', 'stable,,beta']) {
      expect(() =>
        parseConfig({ ...library, KIT_SKILLS_ENABLED: 'true', KIT_SKILLS_CHANNELS: channels }, { version: '1' }),
      ).toThrow(/KIT_SKILLS_CHANNELS/);
    }
    const { SKILL_LIBRARY_ENABLED: _l, ...noLibrary } = library;
    expect(() => parseConfig({ ...noLibrary, KIT_SKILLS_ENABLED: 'true' }, { version: '1' })).toThrow(
      /needs SKILL_LIBRARY_ENABLED/,
    );
    const { AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: _s, AGENTKIT_MCP_GATEWAY_CLIENT_ID: _i, ...noClient } = library;
    expect(() => parseConfig({ ...noClient, KIT_SKILLS_ENABLED: 'true' }, { version: '1' })).toThrow(
      /AGENTKIT_MCP_GATEWAY_CLIENT_ID/,
    );
  });

  describe('token-exchange client and Build with AK API', () => {
    const SECRET = 's'.repeat(40);
    const client = {
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'agentkit-mcp-gateway',
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: SECRET,
    };

    it('leaves the client unconfigured when neither variable is set', () => {
      expect(parseConfig(base, { version: '1' }).gatewayClient).toBeUndefined();
      expect(
        parseConfig(
          { ...base, AGENTKIT_MCP_GATEWAY_CLIENT_ID: '', AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: '' },
          { version: '1' },
        ).gatewayClient,
      ).toBeUndefined();
    });

    it('parses the client and keeps the secret out of serialization', () => {
      const config = parseConfig({ ...base, ...client }, { version: '1' });
      expect(config.gatewayClient?.clientId).toBe('agentkit-mcp-gateway');
      expect(config.gatewayClient?.clientSecret).toBe(SECRET);
      expect(JSON.stringify(config)).not.toContain(SECRET);
      expect(Object.keys(config.gatewayClient ?? {})).toEqual(['clientId']);
    });

    it.each([
      [{ AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'agentkit-mcp-gateway' }, /CLIENT_SECRET is missing/],
      [{ AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: SECRET }, /CLIENT_ID is missing/],
      [{ ...client, AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'bad id' }, /CLIENT_ID must be/],
    ])('refuses a partial or malformed client %#', (env, message) => {
      expect(() => parseConfig({ ...base, ...env }, { version: '1' })).toThrow(message);
    });

    it.each(['short-secret-value', `${'s'.repeat(20)} ${'s'.repeat(20)}`, 's'.repeat(513)])(
      'refuses a weak secret without echoing it %#',
      (secret) => {
        let message = '';
        try {
          parseConfig({ ...base, ...client, AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: secret }, { version: '1' });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toMatch(/must be 32 to 512 characters without whitespace/);
        expect(message).not.toContain(secret);
      },
    );

    it('defaults the Build with AK API to the issuer, leaves the audience unset and accepts overrides', () => {
      const defaults = parseConfig(base, { version: '1' });
      expect(defaults.buildWithAkApiUrl).toBe('https://staging.agentkit.best/api/build-with-ak');
      expect(defaults.buildWithAkAudience).toBeUndefined();
      const overridden = parseConfig(
        { ...base, BUILD_WITH_AK_AUDIENCE: 'https://agentkit.best/api/build-with-ak' },
        { version: '1' },
      );
      expect(overridden.buildWithAkApiUrl).toBe('https://staging.agentkit.best/api/build-with-ak');
      expect(overridden.buildWithAkAudience).toBe('https://agentkit.best/api/build-with-ak');
    });
  });
});

describe('parseConfig account and contributor APIs', () => {
  it('defaults both API URLs to the issuer, leaves the audiences unset and accepts overrides', () => {
    const defaults = parseConfig(base, { version: '1' });
    expect(defaults.accountApiUrl).toBe('https://staging.agentkit.best/api/v1/account');
    expect(defaults.contributorApiUrl).toBe('https://staging.agentkit.best/api/v1/contributor');
    expect(defaults.accountApiAudience).toBeUndefined();
    expect(defaults.contributorApiAudience).toBeUndefined();
    const overridden = parseConfig(
      {
        ...base,
        ACCOUNT_API_URL: 'https://api.example.com/v1/account',
        ACCOUNT_API_AUDIENCE: 'https://agentkit.best/api/account',
        CONTRIBUTOR_API_URL: 'https://api.example.com/v1/contributor',
        CONTRIBUTOR_API_AUDIENCE: 'https://agentkit.best/api/contributor',
      },
      { version: '1' },
    );
    expect(overridden.accountApiUrl).toBe('https://api.example.com/v1/account');
    expect(overridden.accountApiAudience).toBe('https://agentkit.best/api/account');
    expect(overridden.contributorApiUrl).toBe('https://api.example.com/v1/contributor');
    expect(overridden.contributorApiAudience).toBe('https://agentkit.best/api/contributor');
  });

  it('defaults the website API to the issuer, leaves its audience unset and accepts overrides', () => {
    const defaults = parseConfig(base, { version: '1' });
    expect(defaults.agentkitApiUrl).toBe('https://staging.agentkit.best');
    expect(defaults.agentkitApiAudience).toBeUndefined();
    const overridden = parseConfig(
      {
        ...base,
        AGENTKIT_API_URL: 'https://api.example.com/',
        AGENTKIT_API_AUDIENCE: 'https://agentkit.best/api/agent',
      },
      { version: '1' },
    );
    expect(overridden.agentkitApiUrl).toBe('https://api.example.com');
    expect(overridden.agentkitApiAudience).toBe('https://agentkit.best/api/agent');
  });

  it.each([
    'ACCOUNT_API_URL',
    'ACCOUNT_API_AUDIENCE',
    'CONTRIBUTOR_API_URL',
    'CONTRIBUTOR_API_AUDIENCE',
    'AGENTKIT_API_URL',
    'AGENTKIT_API_AUDIENCE',
  ])('refuses a plain-http or credential-bearing %s', (key) => {
    expect(() => parseConfig({ ...base, [key]: 'http://api.example.com/x' }, { version: '1' })).toThrow(/https/);
    expect(() => parseConfig({ ...base, [key]: 'https://u:p@api.example.com/x' }, { version: '1' })).toThrow(
      /credentials/,
    );
  });
});

describe('parseConfig APPROVAL_PAGE_URL', () => {
  it("defaults to the issuer's approval page and accepts an override without a trailing slash", () => {
    expect(parseConfig(base, { version: '1' }).approvalPageUrl).toBe(
      'https://staging.agentkit.best/account/mcp/approvals',
    );
    const overridden = parseConfig({ ...base, APPROVAL_PAGE_URL: 'https://approve.example/held/' }, { version: '1' });
    expect(overridden.approvalPageUrl).toBe('https://approve.example/held');
  });

  it('refuses a plain-http, credential-bearing or query-carrying page', () => {
    for (const value of [
      'http://approve.example/x',
      'https://u:p@approve.example/x',
      'https://approve.example/x?a=1',
    ]) {
      expect(() => parseConfig({ ...base, APPROVAL_PAGE_URL: value }, { version: '1' })).toThrow(/APPROVAL_PAGE_URL/);
    }
  });
});

describe('parseConfig GATEWAY_VERIFICATION_TOKENS', () => {
  const token = 'akgw_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  it('serves no proof when unset or blank', () => {
    expect(parseConfig(base, { version: '1' }).gatewayVerificationTokens).toBeUndefined();
    expect(
      parseConfig({ ...base, GATEWAY_VERIFICATION_TOKENS: ' , ' }, { version: '1' }).gatewayVerificationTokens,
    ).toBeUndefined();
  });

  it('accepts tokens separated by commas or whitespace, once each', () => {
    const other = 'akgw_B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9';
    expect(
      parseConfig({ ...base, GATEWAY_VERIFICATION_TOKENS: `${token},${other}\n${token}` }, { version: '1' })
        .gatewayVerificationTokens,
    ).toEqual([token, other]);
  });

  it('refuses a malformed token without echoing it', () => {
    for (const value of ['akgw_short', 'not-a-token', `${token}!`, `akgw_${'a'.repeat(20)}<x>`]) {
      let message = '';
      try {
        parseConfig({ ...base, GATEWAY_VERIFICATION_TOKENS: value }, { version: '1' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(
        'GATEWAY_VERIFICATION_TOKENS must list akgw_ tokens exactly as the registration API returned them',
      );
      expect(message).not.toContain(value);
    }
  });

  it('refuses a proof larger than the authorization server reads', () => {
    const many = Array.from({ length: 20 }, (_, i) => `akgw_${String(i).padStart(3, '0')}${'x'.repeat(250)}`);
    expect(() => parseConfig({ ...base, GATEWAY_VERIFICATION_TOKENS: many.join(',') }, { version: '1' })).toThrow(
      'GATEWAY_VERIFICATION_TOKENS must fit in 4096 bytes, one token per line',
    );
  });
});

describe('parseConfig GATEWAY_OWNER_SUBJECT', () => {
  it('leaves the instance unpinned when unset, empty or blank', () => {
    expect(parseConfig(base, { version: '1' }).ownerSubject).toBeUndefined();
    for (const value of ['', '  ']) {
      expect(parseConfig({ ...base, GATEWAY_OWNER_SUBJECT: value }, { version: '1' }).ownerSubject).toBeUndefined();
    }
  });

  it('trims and keeps a single subject id', () => {
    expect(parseConfig({ ...base, GATEWAY_OWNER_SUBJECT: ' user-1 ' }, { version: '1' }).ownerSubject).toBe('user-1');
  });

  it('refuses a value with whitespace or control characters inside', () => {
    for (const value of ['user 1', 'user\t1', 'user-1,\nuser-2', 'user\u00001']) {
      expect(() => parseConfig({ ...base, GATEWAY_OWNER_SUBJECT: value }, { version: '1' })).toThrow(
        'GATEWAY_OWNER_SUBJECT must be a single subject id without whitespace or control characters',
      );
    }
  });

  it('keeps MCP Apps off by default and refuses it without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).mcpAppsEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', MCP_APPS_ENABLED: 'true' }, { version: '1' }).mcpAppsEnabled,
    ).toBe(true);
    expect(() => parseConfig({ ...base, MODULES: '', MCP_APPS_ENABLED: 'true' }, { version: '1' })).toThrow(
      'MCP_APPS_ENABLED needs the gateway module',
    );
  });

  it('keeps saved gateway workflows off by default and refuses them without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).gatewayWorkflowsEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', GATEWAY_WORKFLOWS_ENABLED: 'true' }, { version: '1' })
        .gatewayWorkflowsEnabled,
    ).toBe(true);
    expect(() => parseConfig({ ...base, MODULES: '', GATEWAY_WORKFLOWS_ENABLED: 'true' }, { version: '1' })).toThrow(
      'GATEWAY_WORKFLOWS_ENABLED needs the gateway module',
    );
  });

  it('keeps reusable functions off by default and refuses them without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).gatewayFunctionsEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', GATEWAY_FUNCTIONS_ENABLED: 'true' }, { version: '1' })
        .gatewayFunctionsEnabled,
    ).toBe(true);
    expect(() => parseConfig({ ...base, MODULES: '', GATEWAY_FUNCTIONS_ENABLED: 'true' }, { version: '1' })).toThrow(
      'GATEWAY_FUNCTIONS_ENABLED needs the gateway module',
    );
  });

  it('keeps the API Vault off by default and refuses it without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).apiVaultEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', API_VAULT_ENABLED: 'true' }, { version: '1' }).apiVaultEnabled,
    ).toBe(true);
    expect(() => parseConfig({ ...base, MODULES: '', API_VAULT_ENABLED: 'true' }, { version: '1' })).toThrow(
      'API_VAULT_ENABLED needs the gateway module',
    );
  });

  it('keeps upstream MCP Apps federation off with no qualified client by default, and needs MCP Apps', () => {
    const off = parseConfig(base, { version: '1' });
    expect([off.mcpAppsFederationEnabled, off.mcpAppsFederationClients]).toEqual([false, []]);
    const apps = { ...base, MODULES: 'gateway', MCP_APPS_ENABLED: 'true' };
    const on = parseConfig(
      { ...apps, MCP_APPS_FEDERATION_ENABLED: 'true', MCP_APPS_FEDERATION_CLIENTS: ' ade-host, other ,ade-host' },
      { version: '1' },
    );
    expect([on.mcpAppsFederationEnabled, on.mcpAppsFederationClients]).toEqual([true, ['ade-host', 'other']]);
    // On with an empty allowlist serves upstream views to nobody.
    expect(
      parseConfig({ ...apps, MCP_APPS_FEDERATION_ENABLED: 'true' }, { version: '1' }).mcpAppsFederationClients,
    ).toEqual([]);
    expect(() =>
      parseConfig({ ...base, MODULES: 'gateway', MCP_APPS_FEDERATION_ENABLED: 'true' }, { version: '1' }),
    ).toThrow('MCP_APPS_FEDERATION_ENABLED needs MCP_APPS_ENABLED=true');
    expect(() => parseConfig({ ...apps, MCP_APPS_FEDERATION_CLIENTS: 'ade-host' }, { version: '1' })).toThrow(
      'MCP_APPS_FEDERATION_CLIENTS needs MCP_APPS_FEDERATION_ENABLED=true',
    );
    const enabled = { ...apps, MCP_APPS_FEDERATION_ENABLED: 'true' };
    expect(() => parseConfig({ ...enabled, MCP_APPS_FEDERATION_CLIENTS: 'bad\u0001id' }, { version: '1' })).toThrow(
      'printable characters',
    );
    const many = Array.from({ length: 33 }, (_, index) => `client-${index}`).join(',');
    expect(() => parseConfig({ ...enabled, MCP_APPS_FEDERATION_CLIENTS: many }, { version: '1' })).toThrow(
      'at most 32 client ids',
    );
  });

  it('keeps the decision rerank off by default and refuses it without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).decisionRerankEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', DECISION_RERANK_ENABLED: 'true' }, { version: '1' })
        .decisionRerankEnabled,
    ).toBe(true);
    expect(() => parseConfig({ ...base, MODULES: '', DECISION_RERANK_ENABLED: 'true' }, { version: '1' })).toThrow(
      'DECISION_RERANK_ENABLED needs the gateway module',
    );
  });

  it('keeps connection monitoring off by default and refuses it without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).gatewayMonitoringEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', GATEWAY_MONITORING_ENABLED: 'true' }, { version: '1' })
        .gatewayMonitoringEnabled,
    ).toBe(true);
    expect(() => parseConfig({ ...base, MODULES: '', GATEWAY_MONITORING_ENABLED: 'true' }, { version: '1' })).toThrow(
      'GATEWAY_MONITORING_ENABLED needs the gateway module',
    );
  });

  it('keeps the response cache off by default and refuses it without the gateway module', () => {
    expect(parseConfig(base, { version: '1' }).gatewayResponseCacheEnabled).toBe(false);
    expect(
      parseConfig({ ...base, MODULES: 'gateway', GATEWAY_RESPONSE_CACHE_ENABLED: 'true' }, { version: '1' })
        .gatewayResponseCacheEnabled,
    ).toBe(true);
    expect(() =>
      parseConfig({ ...base, MODULES: '', GATEWAY_RESPONSE_CACHE_ENABLED: 'true' }, { version: '1' }),
    ).toThrow('GATEWAY_RESPONSE_CACHE_ENABLED needs the gateway module');
  });

  it('keeps subscriptions off by default and refuses them without the gateway module or a pinned decider', () => {
    const on = { ...base, MODULES: 'gateway', ...SUBSCRIPTIONS_ON };
    expect(parseConfig(base, { version: '1' }).subscriptionsEnabled).toBe(false);
    expect(parseConfig(on, { version: '1' })).toMatchObject({
      subscriptionsEnabled: true,
      consoleOAuthClientId: SUBSCRIPTIONS_ON.CONSOLE_OAUTH_CLIENT_ID,
    });
    expect(() => parseConfig({ ...on, MODULES: '' }, { version: '1' })).toThrow(
      'SUBSCRIPTIONS_ENABLED needs the gateway module',
    );
    // Without the console's client no decision surface is pinned, so the flag is refused at startup.
    expect(() => parseConfig({ ...base, MODULES: 'gateway', SUBSCRIPTIONS_ENABLED: 'true' }, { version: '1' })).toThrow(
      'SUBSCRIPTIONS_ENABLED needs CONSOLE_OAUTH_CLIENT_ID',
    );
    expect(() => parseConfig({ ...on, CONSOLE_OAUTH_CLIENT_ID: '' }, { version: '1' })).toThrow(
      'SUBSCRIPTIONS_ENABLED needs CONSOLE_OAUTH_CLIENT_ID',
    );
    // Gateway-managed OpenCode Go is its own opt-in on top of subscriptions (ADR 0029).
    expect(parseConfig(on, { version: '1' }).subscriptionsOpenCodeGoGatewayEnabled).toBe(false);
    expect(
      parseConfig({ ...on, SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED: 'true' }, { version: '1' })
        .subscriptionsOpenCodeGoGatewayEnabled,
    ).toBe(true);
    expect(() =>
      parseConfig({ ...base, MODULES: 'gateway', SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED: 'true' }, { version: '1' }),
    ).toThrow('SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED needs SUBSCRIPTIONS_ENABLED');
  });

  it('never accepts subscriptions without the pinned decider client that deciderGate relies on', () => {
    // deciderGate lets any client decide when no client is pinned; that state must never start.
    const flagOn = {
      ...base,
      MODULES: 'gateway',
      SUBSCRIPTIONS_ENABLED: 'true',
      DATA_ENCRYPTION_KEYS: KEYRING_FOR_LIBRARY,
    };
    for (const env of [
      flagOn,
      { ...flagOn, CONSOLE_ENABLED: 'true' },
      { ...flagOn, CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: '' },
    ]) {
      expect(() => parseConfig(env, { version: '1' })).toThrow('SUBSCRIPTIONS_ENABLED needs CONSOLE_OAUTH_CLIENT_ID');
    }
    // An accepted config always pins, so a manage token of another client is refused at the gate.
    const config = parseConfig({ ...base, MODULES: 'gateway', ...SUBSCRIPTIONS_ON }, { version: '1' });
    const pinned = config.consoleOAuthClientId ? [config.consoleOAuthClientId] : [];
    expect(pinned).toEqual([SUBSCRIPTIONS_ON.CONSOLE_OAUTH_CLIENT_ID]);
    const manager = (clientId: string): Principal => ({
      kind: 'user',
      subject: 'user-1',
      clientId,
      expiresAt: 0,
      scopes: effectiveScopes('user', [SCOPES.subscriptionsManage]),
    });
    const ctx = {
      db: undefined as never,
      audit: undefined as never,
      enabled: true,
      now: Date.now,
      deciderClientIds: pinned,
    };
    expect(deciderGate(ctx, manager('dashboard'))).toMatchObject({ error: 'separation_of_duties' });
    expect(deciderGate(ctx, manager(SUBSCRIPTIONS_ON.CONSOLE_OAUTH_CLIENT_ID))).toBeNull();
  });

  it('keeps artifacts and the draft file transfer extension off by default', () => {
    expect(parseConfig(base, { version: '1' })).toMatchObject({
      artifactsEnabled: false,
      artifactsMaxBytes: DEFAULT_ARTIFACTS_MAX_BYTES,
      artifactTransferHosts: [],
      fileTransferEnabled: false,
    });
    expect(DEFAULT_ARTIFACTS_MAX_BYTES).toBe(10 * 1024 * 1024);
  });

  it('parses the artifact settings and refuses invalid ones without echoing them', () => {
    const config = parseConfig(
      {
        ...base,
        ARTIFACTS_ENABLED: 'true',
        ARTIFACTS_MAX_BYTES: String(MAX_ARTIFACTS_MAX_BYTES),
        ARTIFACTS_TRANSFER_HOSTS: 'Files.Example.com, *.cdn.example.net,files.example.com',
        MCP_FILE_TRANSFER_ENABLED: 'true',
      },
      { version: '1' },
    );
    expect(config).toMatchObject({
      artifactsEnabled: true,
      artifactsMaxBytes: MAX_ARTIFACTS_MAX_BYTES,
      artifactTransferHosts: ['files.example.com', '*.cdn.example.net'],
      fileTransferEnabled: true,
    });
    expect(() =>
      parseConfig({ ...base, ARTIFACTS_MAX_BYTES: String(MAX_ARTIFACTS_MAX_BYTES + 1) }, { version: '1' }),
    ).toThrow('ARTIFACTS_MAX_BYTES');
    expect(() => parseConfig({ ...base, ARTIFACTS_MAX_BYTES: '0' }, { version: '1' })).toThrow('ARTIFACTS_MAX_BYTES');
    expect(() => parseConfig({ ...base, ARTIFACTS_ENABLED: 'maybe' }, { version: '1' })).toThrow('ARTIFACTS_ENABLED');
    for (const bad of [
      '10.0.0.1',
      'files.example.com:8443',
      'https://files.example.com',
      'localhost',
      '*.x',
      'a..b',
      '-x.example.com',
    ]) {
      expect(() =>
        parseConfig({ ...base, ARTIFACTS_TRANSFER_HOSTS: `ok.example.com,${bad}` }, { version: '1' }),
      ).toThrow('ARTIFACTS_TRANSFER_HOSTS entry 2');
      try {
        parseConfig({ ...base, ARTIFACTS_TRANSFER_HOSTS: bad }, { version: '1' });
      } catch (error) {
        expect((error as Error).message).not.toContain(bad);
      }
    }
    const many = Array.from({ length: 33 }, (_, i) => `h${i}.example.com`).join(',');
    expect(() => parseConfig({ ...base, ARTIFACTS_TRANSFER_HOSTS: many }, { version: '1' })).toThrow('at most 32');
  });

  it('refuses the draft file transfer extension without artifacts', () => {
    expect(() => parseConfig({ ...base, MCP_FILE_TRANSFER_ENABLED: 'true' }, { version: '1' })).toThrow(
      'MCP_FILE_TRANSFER_ENABLED needs ARTIFACTS_ENABLED=true',
    );
  });
});

describe('parseConfig OBSERVABILITY_OPERATOR_SUBJECTS', () => {
  const on = { ...base, MODULES: 'gateway', OBSERVABILITY_ENABLED: 'true' };

  it('names no operator by default', () => {
    expect(parseConfig(on, { version: '1' }).observabilityOperatorSubjects).toBeUndefined();
    expect(
      parseConfig({ ...on, OBSERVABILITY_OPERATOR_SUBJECTS: ' , ' }, { version: '1' }).observabilityOperatorSubjects,
    ).toBeUndefined();
  });

  it('deduplicates the operators', () => {
    const config = parseConfig({ ...on, OBSERVABILITY_OPERATOR_SUBJECTS: 'op-1, op-2,op-1' }, { version: '1' });
    expect(config.observabilityOperatorSubjects).toEqual(['op-1', 'op-2']);
  });

  it('needs observability on, real token checks and valid, bounded entries, naming no value', () => {
    expect(() => parseConfig({ ...base, OBSERVABILITY_OPERATOR_SUBJECTS: 'op-1' }, { version: '1' })).toThrow(
      'OBSERVABILITY_OPERATOR_SUBJECTS is set but OBSERVABILITY_ENABLED is not true',
    );
    expect(() =>
      parseConfig(
        {
          ...on,
          MCP_RESOURCE_URL: 'http://localhost:8787/mcp',
          AUTH_MODE: 'disabled',
          OBSERVABILITY_OPERATOR_SUBJECTS: 'op-1',
        },
        { version: '1' },
      ),
    ).toThrow('AUTH_MODE=disabled');
    expect(() => parseConfig({ ...on, OBSERVABILITY_OPERATOR_SUBJECTS: 'op 1' }, { version: '1' })).toThrow(
      /^OBSERVABILITY_OPERATOR_SUBJECTS entry 1 must be one subject id without whitespace$/,
    );
    const many = Array.from({ length: 21 }, (_, index) => `op-${index}`).join(',');
    expect(() => parseConfig({ ...on, OBSERVABILITY_OPERATOR_SUBJECTS: many }, { version: '1' })).toThrow('at most 20');
  });
});

describe('parseConfig EMA_*', () => {
  const ema = { ...base, MODULES: 'gateway', EMA_ENABLED: 'true', EMA_ADMIN_SUBJECTS: 'admin-1, admin-2,admin-1' };

  it('leaves Enterprise-Managed Authorization off by default', () => {
    expect(parseConfig(base, { version: '1' }).ema).toBeUndefined();
    expect(parseConfig({ ...base, EMA_ENABLED: 'false' }, { version: '1' }).ema).toBeUndefined();
  });

  it('refuses EMA settings while the mode is off', () => {
    expect(() =>
      parseConfig({ ...base, EMA_ISSUER: 'https://staging.mcp.agentkit.best/ema' }, { version: '1' }),
    ).toThrow('EMA_ISSUER is set but EMA_ENABLED is not true');
    expect(() => parseConfig({ ...base, EMA_ADMIN_SUBJECTS: 'admin-1' }, { version: '1' })).toThrow(
      'EMA_ADMIN_SUBJECTS is set but EMA_ENABLED is not true',
    );
  });

  it('defaults the issuer to <resource origin>/ema and deduplicates the admins', () => {
    expect(parseConfig(ema, { version: '1' }).ema).toEqual({
      issuer: 'https://staging.mcp.agentkit.best/ema',
      adminSubjects: ['admin-1', 'admin-2'],
    });
    const custom = parseConfig(
      { ...ema, EMA_ISSUER: 'https://staging.mcp.agentkit.best/enterprise' },
      { version: '1' },
    );
    expect(custom.ema?.issuer).toBe('https://staging.mcp.agentkit.best/enterprise');
  });

  it('needs the gateway module, real token checks and at least one valid admin', () => {
    expect(() => parseConfig({ ...ema, MODULES: '' }, { version: '1' })).toThrow('needs the gateway module');
    expect(() => parseConfig({ ...ema, EMA_ADMIN_SUBJECTS: '' }, { version: '1' })).toThrow('needs EMA_ADMIN_SUBJECTS');
    expect(() => parseConfig({ ...ema, EMA_ADMIN_SUBJECTS: 'admin 1' }, { version: '1' })).toThrow(
      'EMA_ADMIN_SUBJECTS entry 1',
    );
    const many = Array.from({ length: 21 }, (_, index) => `admin-${index}`).join(',');
    expect(() => parseConfig({ ...ema, EMA_ADMIN_SUBJECTS: many }, { version: '1' })).toThrow('at most 20');
    expect(() =>
      parseConfig({ ...ema, MCP_RESOURCE_URL: 'http://localhost:8787/mcp', AUTH_MODE: 'disabled' }, { version: '1' }),
    ).toThrow('AUTH_MODE=disabled');
  });

  it('keeps the issuer on the resource origin and apart from the AgentKit issuer', () => {
    expect(() => parseConfig({ ...ema, EMA_ISSUER: 'https://idp.example.com/ema' }, { version: '1' })).toThrow(
      'same origin as MCP_RESOURCE_URL',
    );
    expect(() =>
      parseConfig(
        {
          ...ema,
          OAUTH_ISSUER: 'https://staging.mcp.agentkit.best/ema',
          EMA_ISSUER: 'https://staging.mcp.agentkit.best/ema',
        },
        { version: '1' },
      ),
    ).toThrow('EMA_ISSUER must differ from OAUTH_ISSUER');
  });
});

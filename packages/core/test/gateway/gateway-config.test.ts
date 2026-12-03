import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { resolveRuntime } from '../../src/http-app.js';
import { DEFAULT_MODULES } from '../../src/modules/registry.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ISSUER, RESOURCE } from '../helpers.js';
import { KEYRING } from './gateway-harness.js';

const base = { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER };
const parse = (extra: Record<string, string>) => parseConfig({ ...base, ...extra }, { version: 't' });

describe('gateway configuration', () => {
  it('keeps the keyring out of serialized config and defaults the upstream flags to false', () => {
    const config = parse({ DATA_ENCRYPTION_KEYS: KEYRING });
    expect(config.dataEncryptionKeys).toBe(KEYRING);
    expect(JSON.stringify(config)).not.toContain(KEYRING);
    expect(Object.keys(config)).not.toContain('dataEncryptionKeys');
    expect(config.upstreamAllowPrivateNetworks).toBe(false);
    expect(config.upstreamRequireToolApproval).toBe(false);
  });

  it('validates the keyring shape and key id without echoing the value', () => {
    expect(() => parse({ DATA_ENCRYPTION_KEYS: 'not-json-secret' })).toThrow(/valid JSON/);
    expect(() => parse({ DATA_ENCRYPTION_KEYS: 'not-json-secret' })).not.toThrow(/not-json-secret/);
    expect(() => parse({ DATA_ENCRYPTION_KEYS: '{}' })).toThrow(/non-empty/);
    expect(() => parse({ DATA_ENCRYPTION_KEYS: KEYRING, DATA_ENCRYPTION_KEY_ID: 'k9' })).toThrow(/not in/);
    expect(() => parse({ DATA_ENCRYPTION_KEYS: '{"a":"x","b":"y"}' })).toThrow(/required/);
    expect(() => parse({ DATA_ENCRYPTION_KEY_ID: 'k1' })).toThrow(/missing/);
    expect(parse({ DATA_ENCRYPTION_KEYS: KEYRING, DATA_ENCRYPTION_KEY_ID: 'k1' }).dataEncryptionKeyId).toBe('k1');
  });

  it('allows private upstream networks only on a loopback instance', () => {
    expect(() => parse({ UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' })).toThrow(/loopback/);
    expect(() => parse({ UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'yes' })).toThrow(/true or false/);
    const local = parseConfig(
      { MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp', OAUTH_ISSUER: ISSUER, UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' },
      { version: 't' },
    );
    expect(local.upstreamAllowPrivateNetworks).toBe(true);
  });
});

describe('gateway module availability', () => {
  const state = (extra: Record<string, string>, db = true) =>
    resolveRuntime({
      config: parse({ MODULES: 'gateway', ...extra }),
      skills: undefined as never,
      ...(db ? { db: openNodeSqlite() } : {}),
    }).modules.find((m) => m.module.id === 'gateway');

  it('is in the default registry and runs only with a database and a keyring', () => {
    expect(DEFAULT_MODULES.map((m) => m.id)).toContain('gateway');
    expect(state({ DATA_ENCRYPTION_KEYS: KEYRING })).toMatchObject({ enabled: true });
    expect(state({ DATA_ENCRYPTION_KEYS: KEYRING }, false)?.status).toMatch(/needs a database/);
    expect(state({})?.status).toMatch(/needs DATA_ENCRYPTION_KEYS/);
  });
});

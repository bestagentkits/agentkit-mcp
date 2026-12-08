import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import {
  PRODUCT_ANALYTICS_FIELDS,
  PRODUCT_ANALYTICS_RECEIVER,
  productAnalyticsPreview,
  productAnalyticsState,
} from '../../src/observability/product-analytics.js';
import {
  estimateInfrastructureCost,
  MAX_RATE_CARD_LENGTH,
  parseUsageRateCard,
  RATEABLE_MEASURES,
} from '../../src/observability/usage-cost.js';
import { ProductAnalyticsPreview } from '../../src/observability/usage-views.js';

const BASE = {
  MCP_RESOURCE_URL: 'https://mcp.example.com/mcp',
  OAUTH_ISSUER: 'https://auth.example.com',
  MODULES: 'gateway',
};

const card = (rates: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ currency: 'USD', version: '2026-12', rates, ...extra });

describe('usage rate card', () => {
  it('is absent by default and parses priced measures in order', () => {
    expect(parseUsageRateCard(undefined)).toBeUndefined();
    expect(parseUsageRateCard('  ')).toBeUndefined();
    expect(parseUsageRateCard(card({ 'artifacts.bytes': 1e-9, 'tools.invoke.executed': 0 }))).toEqual({
      currency: 'USD',
      version: '2026-12',
      rates: [
        { measure: 'artifacts.bytes', unitRate: 1e-9 },
        { measure: 'tools.invoke.executed', unitRate: 0 },
      ],
    });
    for (const measure of RATEABLE_MEASURES) {
      expect(parseUsageRateCard(card({ [measure]: 1 }))?.rates).toEqual([{ measure, unitRate: 1 }]);
    }
  });

  it('refuses rates for anything the gateway does not measure per owner, and malformed cards', () => {
    const refused: [string, RegExp][] = [
      [card({ 'requests.total': 1 }), /only measures the gateway measures per owner/],
      [card({ 'overhead.otlp_export': 1 }), /only measures the gateway measures per owner/],
      [card({ 'tokens.input': 1 }), /only measures the gateway measures per owner/],
      [card({ 'tools.invoke.executed': -1 }), /from 0 to/],
      [card({ 'tools.invoke.executed': '1' }), /from 0 to/],
      [card({ 'tools.invoke.executed': 1e9 }), /from 0 to/],
      [card({}), /at least one/],
      [card({ 'artifacts.bytes': 1 }, { currency: 'usd' }), /ISO 4217/],
      [card({ 'artifacts.bytes': 1 }, { version: 'has space' }), /version/],
      [card({ 'artifacts.bytes': 1 }, { version: 'v'.repeat(65) }), /version/],
      [card({ 'artifacts.bytes': 1 }, { billed: true }), /only currency, version and rates/],
      [JSON.stringify({ currency: 'USD', version: 'v1', rates: [1] }), /rates must be an object/],
      ['[1]', /JSON object/],
      ['{not json', /JSON object/],
      [`{"currency":"USD","version":"v1","rates":{},"pad":"${'x'.repeat(MAX_RATE_CARD_LENGTH)}"}`, /at most/],
    ];
    for (const [raw, message] of refused) expect(() => parseUsageRateCard(raw), raw.slice(0, 80)).toThrow(message);
  });

  it('reaches the configuration through USAGE_RATE_CARD, and a bad card stops startup', () => {
    expect(parseConfig(BASE, { version: '1' }).usageRateCard).toBeUndefined();
    const config = parseConfig({ ...BASE, USAGE_RATE_CARD: card({ 'jobs.created': 0.25 }) }, { version: '1' });
    expect(config.usageRateCard?.rates).toEqual([{ measure: 'jobs.created', unitRate: 0.25 }]);
    expect(() => parseConfig({ ...BASE, USAGE_RATE_CARD: card({ 'requests.total': 1 }) }, { version: '1' })).toThrow(
      /USAGE_RATE_CARD/,
    );
  });

  it('prices measured figures, skips unavailable ones and carries their coverage', () => {
    const estimate = estimateInfrastructureCost(
      {
        currency: 'USD',
        version: 'v1',
        rates: [
          { measure: 'tools.invoke.executed', unitRate: 0.1 },
          { measure: 'overhead.stored_trace_bytes', unitRate: 0.001 },
          { measure: 'events.deliveries.delivered', unitRate: 2 },
        ],
      },
      (measure) =>
        measure === 'tools.invoke.executed'
          ? { value: 3, freshness: 'live', reasons: [] }
          : measure === 'overhead.stored_trace_bytes'
            ? { value: 1000, freshness: 'after_response', reasons: ['expires'] }
            : { value: null, freshness: 'not_applicable', reasons: ['feature_off'] },
    );
    // 0.1 * 3 is 0.30000000000000004 in floating point; the answer never shows that noise.
    expect(estimate.lines.map((line) => line.amount)).toEqual([0.3, 1, null]);
    expect(estimate.amount).toBe(1.3);
    expect(estimate.freshness).toBe('after_response');
    expect(estimate.reasons.sort()).toEqual(['expires', 'feature_off']);
  });
});

describe('product analytics contribution', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is off by default and never sends, opted in or not', () => {
    expect(PRODUCT_ANALYTICS_RECEIVER).toBeNull();
    const off = parseConfig(BASE, { version: '1.2.3' });
    expect(off.productAnalyticsOptIn).toBe(false);
    expect(productAnalyticsState(off)).toEqual({
      optedIn: false,
      sending: false,
      receiver: null,
      reason: 'not_opted_in',
    });
    const on = parseConfig({ ...BASE, PRODUCT_ANALYTICS_OPT_IN: 'true' }, { version: '1.2.3' });
    expect(productAnalyticsState(on)).toEqual({ optedIn: true, sending: false, receiver: null, reason: 'no_receiver' });
    expect(() => parseConfig({ ...BASE, PRODUCT_ANALYTICS_OPT_IN: 'yes' }, { version: '1' })).toThrow(
      /PRODUCT_ANALYTICS_OPT_IN must be true or false/,
    );
  });

  it('previews exactly the documented aggregate-only fields, with no ids, names, hosts or settings', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const config = parseConfig(
      {
        ...BASE,
        PRODUCT_ANALYTICS_OPT_IN: 'true',
        OBSERVABILITY_ENABLED: 'true',
        GATEWAY_OWNER_SUBJECT: '00000000-0000-4000-8000-000000000001',
        DEPLOY_ENV: 'private-deployment-name',
        APP_COMMIT: 'abcdef0123456789',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.net',
      },
      { version: '2.0.0-beta.3' },
    );
    const preview = ProductAnalyticsPreview.parse(productAnalyticsPreview(config, Date.UTC(2026, 11, 9, 23, 59)));
    expect(preview.week).toBe('2026-12-07');
    expect(preview.gatewayVersion).toBe('2.0.0-beta.3');
    expect(preview.features).toMatchObject({ observability: true, otlpExport: true });
    const keys = (value: object, prefix = ''): string[] =>
      Object.entries(value).flatMap(([key, entry]) =>
        entry !== null && typeof entry === 'object' ? keys(entry, `${prefix}${key}.`) : [`${prefix}${key}`],
      );
    expect(keys(preview).sort()).toEqual(PRODUCT_ANALYTICS_FIELDS.map((field) => field.name).sort());
    const text = JSON.stringify(preview);
    for (const secret of ['00000000-0000-4000', 'private-deployment-name', 'abcdef0123', 'collector.example.net']) {
      expect(text).not.toContain(secret);
    }
    // A custom version label could identify a deployment, so only plain releases are kept.
    expect(
      productAnalyticsPreview(parseConfig({ ...BASE, APP_VERSION: 'acme-prod-7' }, { version: '1' }), 0),
    ).toMatchObject({ gatewayVersion: 'other' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

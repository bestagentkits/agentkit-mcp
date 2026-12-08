import type { GatewayConfig } from '../config.js';

/**
 * The optional first-party product analytics contribution: a separate, explicit operator opt-in
 * (`PRODUCT_ANALYTICS_OPT_IN=true`), off by default on fresh installs, upgrades and self-hosted
 * instances alike. No first-party receiver exists yet, so even an opted-in instance sends nothing:
 * there is no destination, no collection, no queue and no network call. The opt-in and the exact
 * aggregate-only payload are defined here so an operator can inspect what a contribution would
 * hold before any receiver exists. A receiver is added only after a privacy review, as a reviewed
 * code change that names its destination, retention and deletion; never by configuration.
 */

export const PRODUCT_ANALYTICS_SCHEMA = 'product-analytics/v1' as const;
/** The setting that opts this deployment in. */
export const PRODUCT_ANALYTICS_SETTING = 'PRODUCT_ANALYTICS_OPT_IN' as const;
/** The first-party receiver: none exists, so nothing is ever sent. */
export const PRODUCT_ANALYTICS_RECEIVER = null;

/** Coarse volume buckets, so a contribution never carries an exact count. */
export const PRODUCT_ANALYTICS_BUCKETS = ['0', '1-9', '10-99', '100-999', '1000-9999', '10000+'] as const;
export type ProductAnalyticsBucket = (typeof PRODUCT_ANALYTICS_BUCKETS)[number];

/** The features a contribution reports as on or off: product switches, never operator values. */
export const PRODUCT_ANALYTICS_FEATURES = [
  'observability',
  'console',
  'mcpApps',
  'mcpEvents',
  'mcpTasks',
  'artifacts',
  'skillLibrary',
  'otlpExport',
] as const;
export type ProductAnalyticsFeature = (typeof PRODUCT_ANALYTICS_FEATURES)[number];

/** The volume aggregates a contribution would carry, each a bucket of a whole-week count. */
export const PRODUCT_ANALYTICS_VOLUME = ['toolCalls', 'connections', 'activeOwners'] as const;
export type ProductAnalyticsVolume = (typeof PRODUCT_ANALYTICS_VOLUME)[number];

/**
 * One contribution. Every field is listed here and nothing else is ever added: no owner, client,
 * connection, tool, server or instance id, no name, host or URL, no argument, result, prompt,
 * skill body, error text or audit payload, no exact count or timestamp, and no stable id that could
 * link contributions across weeks or instances.
 */
export interface ProductAnalyticsPayload {
  schema: typeof PRODUCT_ANALYTICS_SCHEMA;
  /** The UTC Monday the contribution's week starts on, YYYY-MM-DD. */
  week: string;
  /** The release version when it is a plain release (`1.2.3` or `1.2.3-beta.4`), else `other`. */
  gatewayVersion: string;
  features: Record<ProductAnalyticsFeature, boolean>;
  /**
   * Buckets of instance-wide weekly counts. Null in every preview: they could be computed only at
   * send time, from instance-wide counts no observability answer may show, and nothing computes
   * them while no receiver exists.
   */
  volume: Record<ProductAnalyticsVolume, ProductAnalyticsBucket | null>;
}

/** One documented payload field, for the preview and the data dictionary. */
export interface ProductAnalyticsField {
  name: string;
  type: string;
  description: string;
}

export const PRODUCT_ANALYTICS_FIELDS: readonly ProductAnalyticsField[] = [
  { name: 'schema', type: `"${PRODUCT_ANALYTICS_SCHEMA}"`, description: 'Payload version' },
  { name: 'week', type: 'YYYY-MM-DD', description: 'UTC Monday the week starts on; no finer time' },
  {
    name: 'gatewayVersion',
    type: 'string',
    description: 'Release version when it is a plain release (1.2.3 or 1.2.3-beta.4), else "other"; never a commit',
  },
  ...PRODUCT_ANALYTICS_FEATURES.map((feature) => ({
    name: `features.${feature}`,
    type: 'boolean',
    description: `Whether ${feature} is on`,
  })),
  ...PRODUCT_ANALYTICS_VOLUME.map((volume) => ({
    name: `volume.${volume}`,
    type: `${PRODUCT_ANALYTICS_BUCKETS.map((bucket) => `"${bucket}"`).join(' | ')} | null`,
    description: `Bucket of the instance-wide weekly ${volume} count; null in a preview`,
  })),
];

/** What a contribution never holds. */
export const PRODUCT_ANALYTICS_NEVER: readonly string[] = [
  'owner, client, connection, tool, server or instance ids, and any stable cross-instance id',
  'names, hosts, URLs and operator settings',
  'tool arguments and results, prompts, resources, skill bodies, source files and transcripts',
  'error text, audit payloads, credentials, tokens and headers',
  'exact counts and timestamps',
];

const PLAIN_RELEASE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)\.\d{1,4})?$/;
const DAY_MS = 86_400_000;

/** The UTC Monday of the week `now` falls in. */
function weekOf(now: number): string {
  const day = new Date(now).getUTCDay();
  const monday = now - ((day + 6) % 7) * DAY_MS;
  return new Date(monday).toISOString().slice(0, 10);
}

/** The contribution this deployment would make for the week of `now`, with volume left null. */
export function productAnalyticsPreview(config: GatewayConfig, now: number): ProductAnalyticsPayload {
  return {
    schema: PRODUCT_ANALYTICS_SCHEMA,
    week: weekOf(now),
    gatewayVersion: PLAIN_RELEASE.test(config.version) ? config.version : 'other',
    features: {
      observability: config.observabilityEnabled,
      console: config.consoleEnabled,
      mcpApps: config.mcpAppsEnabled,
      mcpEvents: config.mcpEventsEnabled,
      mcpTasks: config.mcpTasksEnabled,
      artifacts: config.artifactsEnabled,
      skillLibrary: config.skillLibrary !== undefined,
      otlpExport: config.otlp !== undefined,
    },
    volume: { toolCalls: null, connections: null, activeOwners: null },
  };
}

/** Why nothing is sent. */
export type ProductAnalyticsIdleReason = 'not_opted_in' | 'no_receiver';

export interface ProductAnalyticsState {
  optedIn: boolean;
  /** Always false: no receiver exists. */
  sending: false;
  receiver: typeof PRODUCT_ANALYTICS_RECEIVER;
  reason: ProductAnalyticsIdleReason;
}

/** Whether this deployment opted in, and why it sends nothing either way. */
export function productAnalyticsState(config: GatewayConfig): ProductAnalyticsState {
  return {
    optedIn: config.productAnalyticsOptIn,
    sending: false,
    receiver: PRODUCT_ANALYTICS_RECEIVER,
    reason: config.productAnalyticsOptIn ? 'no_receiver' : 'not_opted_in',
  };
}

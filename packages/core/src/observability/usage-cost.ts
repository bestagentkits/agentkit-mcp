import type { UsageCoverageReason, UsageFreshness } from './usage-dictionary.js';

/**
 * Infrastructure cost estimates from an operator-configured rate card (`USAGE_RATE_CARD`). A rate
 * prices one unit of a figure the gateway measures for the owner; the estimate is each rate times
 * its measured figure, summed, labelled with the card's currency and version. It is an estimate,
 * never a bill, and never includes provider or model cost: no authoritative token or billing record
 * reaches the gateway. Without a card there is no estimate (null), never a zero.
 */

/**
 * The measures a rate may price: owner-bound figures the gateway measures. Requests (only sampled
 * traces exist) and OTLP export (counted per process across every owner) are not measured per
 * owner, so they cannot be priced.
 */
export const RATEABLE_MEASURES = [
  'tools.invoke.attempted',
  'tools.invoke.executed',
  'jobs.created',
  'events.deliveries.delivered',
  'events.deliveries.dead',
  'artifacts.created',
  'artifacts.bytes',
  'overhead.audit_records',
  'overhead.stored_trace_bytes',
] as const;
export type RateableMeasure = (typeof RATEABLE_MEASURES)[number];

/** Largest accepted unit rate, so a typo cannot produce an absurd estimate. */
export const MAX_UNIT_RATE = 1_000_000;
/** Longest accepted rate version label. */
export const MAX_RATE_VERSION_LENGTH = 64;
/** Longest accepted `USAGE_RATE_CARD` value, in characters. */
export const MAX_RATE_CARD_LENGTH = 4096;

const CURRENCY = /^[A-Z]{3}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export interface UsageRateCard {
  /** ISO 4217 currency code of every rate. */
  currency: string;
  /** The operator's label for this set of rates, reported with every estimate as its provenance. */
  version: string;
  /** Price of one unit of each priced measure, in `currency`, in the card's order. */
  rates: readonly { measure: RateableMeasure; unitRate: number }[];
}

const isRateable = (measure: string): measure is RateableMeasure =>
  (RATEABLE_MEASURES as readonly string[]).includes(measure);

/**
 * Parse `USAGE_RATE_CARD`: JSON `{"currency":"USD","version":"2026-12","rates":{"<measure>":<rate>}}`
 * with only rateable measures and finite rates from 0 to {@link MAX_UNIT_RATE}. Empty means no card.
 * Errors name the setting and the offending key, never a whole value.
 */
export function parseUsageRateCard(raw: string | undefined): UsageRateCard | undefined {
  const text = raw?.trim();
  if (text === undefined || text === '') return undefined;
  const fail = (why: string): never => {
    throw new Error(`USAGE_RATE_CARD ${why}`);
  };
  if (text.length > MAX_RATE_CARD_LENGTH) fail(`must be at most ${MAX_RATE_CARD_LENGTH} characters`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('must be a JSON object {"currency","version","rates"}');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return fail('must be a JSON object {"currency","version","rates"}');
  }
  const { currency, version, rates, ...rest } = parsed as Record<string, unknown>;
  const unknownKey = Object.keys(rest)[0];
  if (unknownKey !== undefined) fail('accepts only currency, version and rates');
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) fail('currency must be an ISO 4217 code such as USD');
  if (typeof version !== 'string' || version.length > MAX_RATE_VERSION_LENGTH || !VERSION.test(version)) {
    fail(
      `version must be 1 to ${MAX_RATE_VERSION_LENGTH} letters, digits, dots, colons, dashes or underscores, starting with a letter or digit`,
    );
  }
  if (typeof rates !== 'object' || rates === null || Array.isArray(rates)) {
    return fail('rates must be an object of measure ids to unit rates');
  }
  const entries = Object.entries(rates as Record<string, unknown>);
  if (entries.length === 0) fail('rates must price at least one measure');
  const priced: { measure: RateableMeasure; unitRate: number }[] = [];
  for (const [measure, rate] of entries) {
    if (!isRateable(measure)) {
      fail(
        `rates may price only measures the gateway measures per owner (${RATEABLE_MEASURES.join(', ')}); entry ${priced.length + 1} is not one`,
      );
    }
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > MAX_UNIT_RATE) {
      fail(`rate of ${measure} must be a number from 0 to ${MAX_UNIT_RATE}`);
    }
    priced.push({ measure: measure as RateableMeasure, unitRate: rate as number });
  }
  return { currency: currency as string, version: version as string, rates: priced };
}

/** What the estimate needs of one measured figure. */
export interface PricedFigure {
  value: number | null;
  freshness: UsageFreshness;
  reasons: readonly UsageCoverageReason[];
}

export interface CostLine {
  measure: RateableMeasure;
  /** The measured figure; null when it is unavailable (its feature is off). */
  quantity: number | null;
  unitRate: number;
  /** quantity times unitRate; null when the quantity is unavailable. */
  amount: number | null;
}

export interface InfrastructureEstimate {
  /** Sum of the lines that have an amount; null when none has. */
  amount: number | null;
  lines: CostLine[];
  /** Union of the priced figures' coverage reasons, plus `feature_off` for an unavailable one. */
  reasons: UsageCoverageReason[];
  freshness: UsageFreshness;
}

/** Twelve significant digits, so float noise of a product never shows in an answer. */
const tidy = (value: number) => Number(value.toPrecision(12));

/** The estimate of one window from the card and the figures it prices. */
export function estimateInfrastructureCost(
  card: UsageRateCard,
  figureOf: (measure: RateableMeasure) => PricedFigure,
): InfrastructureEstimate {
  const reasons = new Set<UsageCoverageReason>();
  let freshness: UsageFreshness = 'live';
  let total: number | null = null;
  const lines: CostLine[] = [];
  for (const { measure, unitRate } of card.rates) {
    const figure = figureOf(measure);
    for (const reason of figure.reasons) reasons.add(reason);
    if (figure.value === null) {
      reasons.add('feature_off');
      lines.push({ measure, quantity: null, unitRate, amount: null });
      continue;
    }
    if (figure.freshness === 'after_response') freshness = 'after_response';
    const amount = tidy(figure.value * unitRate);
    total = tidy((total ?? 0) + amount);
    lines.push({ measure, quantity: figure.value, unitRate, amount });
  }
  return { amount: total, lines, reasons: [...reasons], freshness };
}

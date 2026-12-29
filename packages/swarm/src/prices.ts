import type { Micros } from './money.js';
import { WORKSPACE_START_SLICES } from './workspace-meter.js';

/**
 * The price list a run is charged by for DeepSeek models, named after the day its prices were read.
 * The gateway puts it into the terms a person approves and the runtime refuses any other, so both
 * import it from here. New prices get a new version.
 */
export const DEEPSEEK_PRICE_VERSION = '2026-12-22';

/**
 * The same model prices, and the time of the workspaces counts too. A finished run under it can still hold
 * money, so its charge is final only when nothing is held or unknown.
 */
export const WORKSPACE_PRICE_VERSION = '2026-12-23';

/**
 * The same model and workspace prices, and paid web searches count too. Under an earlier list a run may
 * not search with a provider that charges, because what a person approved did not name it.
 */
export const WEB_PRICE_VERSION = '2026-12-24';

/**
 * What one basic search costs at Tavily's pay-as-you-go price of 0.008 USD per credit, one credit each
 * (https://docs.tavily.com/documentation/api-credits, read on 2026-12-24). A plan or the free credits can
 * only make the real price lower. Another provider, depth or price needs a new version.
 */
const SEARCH_MICROS: ReadonlyMap<string, Micros> = new Map([[WEB_PRICE_VERSION, 8_000]]);

/** The price of one paid web search, or null under a price list that does not count searches. */
export function webSearchMicros(priceVersion: string): Micros | null {
  return SEARCH_MICROS.get(workspaceProfile(priceVersion)?.base ?? priceVersion) ?? null;
}

/**
 * What one slice of workspace time costs. The rate is the list price of a `standard-1` container at full
 * CPU, 20.56 micro-USD per second (https://developers.cloudflare.com/containers/platform/pricing/). CPU is
 * billed by use, which nobody measures here, so the real price can only be lower. Another container size
 * needs a new version.
 */
const SLICE_MICROS: ReadonlyMap<string, Micros> = new Map([
  [WORKSPACE_PRICE_VERSION, 6_168],
  [WEB_PRICE_VERSION, 6_168],
]);

/** The price of one slice, or null under a price list that does not count the workspace. */
export function workspaceSliceMicros(priceVersion: string): Micros | null {
  return workspaceProfile(priceVersion)?.sliceMicros ?? SLICE_MICROS.get(priceVersion) ?? null;
}

/** What an agent pays before its workspace starts; 0 under a price list that does not count the workspace. */
export function workspaceStartMicros(priceVersion: string): Micros {
  return WORKSPACE_START_SLICES * (workspaceSliceMicros(priceVersion) ?? 0);
}

/** Immutable full-CPU rates per 300s, in micro-USD. A change to any bound requires a new version. */
export const WORKSPACE_RATES = {
  'standard-1': { purpose: 'baseline', cpu: 0.5, memoryGiB: 4, diskGB: 8, sliceMicros: 6168 },
  'standard-3': { purpose: 'build', cpu: 2, memoryGiB: 8, diskGB: 16, sliceMicros: 18336 },
  'standard-4': { purpose: 'large-build', cpu: 4, memoryGiB: 12, diskGB: 20, sliceMicros: 33420 },
} as const;
export type WorkspaceSize = keyof typeof WORKSPACE_RATES;

/** One opaque, signed budget field travels through legacy queues, retries and settlement. */
export function workspaceVersion(base: string, size: WorkspaceSize, image: string): string {
  if (
    !(base === WEB_PRICE_VERSION || base === WORKSPACE_PRICE_VERSION) ||
    !Object.hasOwn(WORKSPACE_RATES, size) ||
    !/^sha256:[a-f0-9]{64}$/.test(image)
  )
    throw new RangeError('Unknown workspace rate or image');
  return `ws1.${base}.${size}.${image}`;
}

export function workspaceProfile(version?: string) {
  if (!version?.startsWith('ws1.')) return null;
  const [, base, size, image, ...tail] = version.split('.');
  if (
    !base ||
    !size ||
    !image ||
    tail.length ||
    !Object.hasOwn(WORKSPACE_RATES, size) ||
    !(base === WEB_PRICE_VERSION || base === WORKSPACE_PRICE_VERSION) ||
    !/^sha256:[a-f0-9]{64}$/.test(image)
  )
    return null;
  const instance = size as WorkspaceSize;
  return { version, base, instance, image, ...WORKSPACE_RATES[instance] };
}

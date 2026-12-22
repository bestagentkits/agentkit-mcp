import { costMicros, type Micros, type Result, type RunRequest, refuse, type Usage } from '@agentkit-mcp/swarm';
import type { Model, Usage as PiUsage } from '@earendil-works/pi-ai';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import type { Env } from './env.js';

/** Change it with every price change: a run is only accepted under the prices its owner approved. */
export const PRICE_VERSION = '2026-12-22';

/** Micro-USD per million tokens. */
interface Prices {
  cachedInput: Micros;
  input: Micros;
  output: Micros;
}
export interface CatalogModel {
  model: Model<'openai-completions'>;
  peak: Prices;
  offPeak: Prices;
}

const PEAK: Prices = { cachedInput: 6_000, input: 300_000, output: 1_200_000 };
/** The output limit bounds what one request reserves. Reasoning counts as output. */
const flash = { ...DEEPSEEK_MODELS['deepseek-flash'], maxTokens: 32_768 };

const DEEPSEEK_FLASH: CatalogModel = {
  model: flash,
  peak: PEAK,
  offPeak: { cachedInput: 3_000, input: 150_000, output: 600_000 },
};
/** A subscription without a price per token: counted at DeepSeek's peak price so the cap still holds. */
const GO_FLASH: CatalogModel = {
  model: {
    ...flash,
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash (OpenCode Go)',
    provider: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  },
  peak: PEAK,
  offPeak: PEAK,
};

/** The one model the run was authorized for. There is no substitute when it cannot be used. */
export function resolveModel(ref: RunRequest['model'], env: Env): Result<{ entry: CatalogModel; apiKey: string }> {
  let entry: CatalogModel;
  let apiKey: string | undefined;
  if (ref.provider === 'deepseek' && ref.model === DEEPSEEK_FLASH.model.id) {
    entry = DEEPSEEK_FLASH;
    apiKey = env.DEEPSEEK_API_KEY;
  } else if (ref.provider === 'opencode-go' && ref.model === GO_FLASH.model.id) {
    if (env.SELF_HOST_OPENCODE_GO !== 'true') {
      return refuse('provider_denied', 'OpenCode Go is only available on a runtime run by its own subscriber');
    }
    entry = GO_FLASH;
    apiKey = env.OPENCODE_GO_API_KEY;
  } else {
    return refuse('invalid_request', 'model: not in the catalog of this runtime');
  }
  return apiKey
    ? { ok: true, entry, apiKey }
    : refuse('credential_missing', 'The runtime has no key for this model provider');
}

/** DeepSeek's weekday peak hours. Chinese public holidays are off-peak but count as peak here. */
export function isPeak(at: number): boolean {
  const date = new Date(at);
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

/** No text has more tokens than bytes, so this can only overstate the input. */
export function worstCase(entry: CatalogModel, context: unknown): Micros {
  const bytes = new TextEncoder().encode(JSON.stringify(context)).byteLength + 4_096;
  const input = Math.min(bytes, entry.model.contextWindow);
  return costMicros(input, entry.peak.input) + costMicros(entry.model.maxTokens, entry.peak.output);
}

/** The cost of an answer, at the peak price when the call started or ended in peak hours. */
export function settledCost(entry: CatalogModel, usage: PiUsage, startedAt: number, endedAt: number): Micros {
  const prices = isPeak(startedAt) || isPeak(endedAt) ? entry.peak : entry.offPeak;
  return (
    costMicros(usage.input + usage.cacheWrite, prices.input) +
    costMicros(usage.cacheRead, prices.cachedInput) +
    costMicros(usage.output, prices.output)
  );
}

export function toUsage(usage: PiUsage, resolvedModel: string | undefined): Usage {
  return {
    inputUnits: usage.input + usage.cacheWrite,
    cachedInputUnits: usage.cacheRead,
    outputUnits: usage.output,
    resolvedModel: resolvedModel?.slice(0, 128) ?? null,
  };
}

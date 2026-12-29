import {
  type AttemptDispatch,
  costMicros,
  type Micros,
  type Result,
  type RunRequest,
  refuse,
  type Usage,
} from '@agentkit-mcp/swarm';
import type { Model, Usage as PiUsage } from '@earendil-works/pi-ai';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { OPENAI_CODEX_MODELS } from '@earendil-works/pi-ai/providers/openai-codex.models';
import { sha256 } from './artifacts.js';
import type { Env } from './env.js';

/** Micro-USD per million tokens. Every change needs a new price list, which new runs name. */
interface Prices {
  cachedInput: Micros;
  input: Micros;
  output: Micros;
}
export interface CatalogModel {
  model: Model<'openai-completions'> | Model<'openai-codex-responses'>;
  peak: Prices;
  offPeak: Prices;
}

/**
 * Exact catalog entries reviewed for private work. Empty until the owner approves a provider
 * and model for this use. The gateway has its own admission check. A key alone grants neither.
 */
export const PRIVATE_MODELS: ReadonlySet<CatalogModel> = new Set();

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
    // OpenCode asks clients to name themselves instead of the SDK they use.
    headers: { 'User-Agent': 'agentkit-swarm/1' },
  },
  peak: PEAK,
  offPeak: PEAK,
};
/** Use the same simulated subscription rate and per-call output cap as OpenCode Go. */
const CHATGPT: CatalogModel = {
  model: { ...OPENAI_CODEX_MODELS['gpt-6-luna'], maxTokens: 32_768 },
  peak: PEAK,
  offPeak: PEAK,
};

/** Operator key or per-request lookup. A personal key never enters Pi's credential registry. */
export type ModelKey = string | ((runId: string) => Promise<string | null>);

/**
 * The one model the run was authorized for. There is no substitute when it cannot be used. `owner` is
 * the one of the stored run, which came with a request the gateway signed.
 */
export function resolveModel(
  ref: RunRequest['model'],
  owner: string | undefined,
  env: Env,
  privacy: RunRequest['privacy'] = 'standard',
): Result<{ entry: CatalogModel; apiKey: ModelKey }> {
  let entry: CatalogModel;
  let apiKey: string | undefined;
  if (ref.provider === 'deepseek' && ref.model === DEEPSEEK_FLASH.model.id) {
    entry = DEEPSEEK_FLASH;
    apiKey = env.DEEPSEEK_API_KEY;
  } else if (ref.provider === 'opencode-go' && ref.model === GO_FLASH.model.id) {
    entry = GO_FLASH;
    if (ref.credentialId === undefined) {
      const subscriber = env.SWARM_OPENCODE_OWNER?.trim();
      if (!subscriber || owner !== subscriber) {
        return refuse('provider_denied', 'Only the configured subscriber can use the runtime OpenCode Go key');
      }
      apiKey = env.OPENCODE_API_KEY;
    }
  } else if (ref.provider === 'openai-codex' && ref.model === CHATGPT.model.id) {
    entry = CHATGPT;
  } else {
    return refuse('invalid_request', 'model: not in the catalog of this runtime');
  }
  if (privacy === 'private' && !PRIVATE_MODELS.has(entry)) {
    return refuse('invalid_request', 'privacy: this model has no approval for private runs');
  }
  if (ref.credentialId !== undefined) {
    const { credentialId, provider } = ref;
    const gateway = env.GATEWAY;
    if (!owner || !credentialId || !gateway?.swarmModelCredential) {
      return refuse('credential_missing', 'This runtime cannot access the personal model key');
    }
    return {
      ok: true,
      entry,
      apiKey: async (runId) => {
        const record = await gateway.swarmModelCredential?.({ owner, runId, credentialId, provider });
        return record?.apiKey || null;
      },
    };
  }
  return apiKey
    ? { ok: true, entry, apiKey }
    : refuse('credential_missing', 'The runtime has no key for this model provider');
}

/**
 * What OpenCode Go asks for with each request: the same id for all requests of one conversation, here
 * one assignment with all its attempts. The hash tells nothing about the owner, the run or the work.
 */
export async function sessionHeaders(
  { model }: CatalogModel,
  { runId, assignment }: Pick<AttemptDispatch, 'runId' | 'assignment'>,
): Promise<Record<string, string>> {
  if (model.provider !== GO_FLASH.model.provider) return {};
  const conversation = JSON.stringify(['agentkit-swarm', runId, assignment.id]);
  return { 'x-opencode-session': await sha256(new TextEncoder().encode(conversation)) };
}

/** DeepSeek's weekday peak hours. Chinese public holidays are off-peak but count as peak here. */
export function isPeak(at: number): boolean {
  const date = new Date(at);
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

/** The most one request can use and cost. */
export interface WorstCase {
  micros: Micros;
  /** Input and output together. */
  tokens: number;
}

/** No text has more tokens than bytes, so this can only overstate the input. */
export function worstCase(entry: CatalogModel, context: unknown): WorstCase {
  const bytes = new TextEncoder().encode(JSON.stringify(context)).byteLength + 4_096;
  const input = Math.min(bytes, entry.model.contextWindow);
  const output = entry.model.maxTokens;
  return {
    micros: costMicros(input, entry.peak.input) + costMicros(output, entry.peak.output),
    tokens: input + output,
  };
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

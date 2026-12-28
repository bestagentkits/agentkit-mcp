import * as z from 'zod/v4';
import { cutOff } from '../model-gate.js';
import { readLimited } from './fetch.js';
import type { SearchOutcome } from './provider.js';

/** https://docs.tavily.com/documentation/api-reference/endpoint/search */
const ENDPOINT = 'https://api.tavily.com/search';
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 1_000_000;
const MAX_HITS = 8;
const SNIPPET_CHARS = 600;

const Answer = z.object({
  results: z.array(z.object({ url: z.string(), title: z.string().nullish(), content: z.string().nullish() })),
});

/** What a status says. The body of a refusal is never read: it is provider text. */
function failure(status: number): SearchOutcome {
  const reason =
    status === 401 || status === 403
      ? 'the search provider refused the key'
      : status === 429
        ? 'the search provider is limiting requests'
        : status === 432 || status === 433
          ? 'the usage limit at the search provider is reached'
          : status >= 500
            ? 'the search provider failed'
            : 'the search provider refused the request';
  // Like a model provider: a request it refused is free, anything else may have been served.
  const isFree = status >= 400 && status < 500 && status !== 408;
  return { ok: false, charged: isFree ? 'no' : 'unknown', reason };
}

export function tavilySearch(key: string, send: typeof fetch) {
  return async (query: string, signal: AbortSignal): Promise<SearchOutcome> => {
    const lost: SearchOutcome = { ok: false, charged: 'unknown', reason: 'the search provider did not answer' };
    const done = await cutOff(TIMEOUT_MS, signal, async (limit): Promise<SearchOutcome> => {
      const response = await send(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        // Basic depth is one credit. Nothing lets the provider choose a dearer one.
        body: JSON.stringify({ query, search_depth: 'basic', max_results: MAX_HITS }),
        // The key must not follow a redirect.
        redirect: 'manual',
        signal: limit,
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return failure(response.status);
      }
      // Served, so it is billed whatever the body holds.
      const unreadable: SearchOutcome = { ok: false, charged: 'yes', reason: 'the search answer could not be read' };
      try {
        const { bytes, isCut } = await readLimited(response, MAX_BYTES);
        if (isCut) return unreadable;
        const { results } = Answer.parse(JSON.parse(new TextDecoder().decode(bytes)));
        const hits = results.slice(0, MAX_HITS).map((result) => ({
          url: result.url,
          title: result.title ?? '',
          snippet: (result.content ?? '').slice(0, SNIPPET_CHARS),
        }));
        return { ok: true, hits };
      } catch {
        return unreadable;
      }
    }).catch(() => null);
    return done ?? lost;
  };
}

import type { Env } from '../env.js';
import { fetchPage } from './fetch.js';
import { tavilySearch } from './tavily.js';

export interface SearchHit {
  url: string;
  title: string;
  /** A short extract that the search provider returned. */
  snippet: string;
}

/**
 * `charged` says whether the provider may bill a search that failed. Only `no` gives the reserved money
 * back; `unknown` keeps it set aside, like a model request without an answer.
 */
export type SearchOutcome =
  | { ok: true; hits: SearchHit[] }
  | { ok: false; charged: 'no' | 'yes' | 'unknown'; reason: string };

export type PageOutcome =
  | { ok: true; url: string; title: string; text: string; isCut: boolean }
  /** `reason` is a plain sentence without anything a server sent. */
  | { ok: false; reason: string };

/** Public web access, off until the operator configures it. */
export interface WebProvider {
  /** The name of the search provider, as a person reads it. */
  readonly name: string;
  search(query: string, signal: AbortSignal): Promise<SearchOutcome>;
  fetch(url: string, signal: AbortSignal): Promise<PageOutcome>;
}

/** Null unless the operator named a known search provider and set its secret. */
export function webProvider(env: Env, send: typeof fetch = (input, init) => fetch(input, init)): WebProvider | null {
  const key = env.TAVILY_API_KEY?.trim();
  if (env.SWARM_SEARCH_PROVIDER?.trim().toLowerCase() !== 'tavily' || !key) return null;
  return {
    name: 'Tavily',
    search: tavilySearch(key, send),
    fetch: (url, signal) => fetchPage(url, signal, send),
  };
}

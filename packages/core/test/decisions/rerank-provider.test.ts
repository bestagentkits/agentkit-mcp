import { describe, expect, it } from 'vitest';
import { RerankError, type RerankRequest } from '../../src/decisions/decision-engine.js';
import {
  chatCompletionsUrl,
  createProviderChain,
  parseRerankAnswer,
  type RerankAttempt,
  RerankProviderInput,
  rerankMessages,
  sameDestination,
} from '../../src/decisions/rerank-provider.js';

/** Built at runtime so no token-shaped literal is committed. */
const KEY = ['sk', 'test', btoa('provider-unit-key').replace(/=+$/, '')].join('-');
const ACCOUNT = 'a'.repeat(32);

const REQUEST: RerankRequest = {
  task: 'find open pull requests',
  candidates: [
    { id: 'tool:gh/search_pull_requests', kind: 'tool', name: 'search_pull_requests', description: 'Search PRs' },
    { id: 'skill:code-review', kind: 'skill', name: 'code-review', description: 'Review code' },
  ],
  limit: 2,
};

const chatAnswer = (content: unknown, status = 200) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('provider endpoints', () => {
  it('maps each provider to its chat completions URL', () => {
    expect(chatCompletionsUrl({ provider: 'openrouter' })).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(chatCompletionsUrl({ provider: 'workers_ai', accountId: ACCOUNT })).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`,
    );
    expect(chatCompletionsUrl({ provider: 'openai_compatible', baseUrl: 'https://llm.example.com/v1/' })).toBe(
      'https://llm.example.com/v1/chat/completions',
    );
  });

  it('reuses a stored key only for the same provider and destination', () => {
    const stored = { provider: 'openai_compatible' as const, model: 'm', baseUrl: 'https://a.example.com/v1' };
    expect(sameDestination(stored, { ...stored, model: 'other' })).toBe(true);
    expect(sameDestination(stored, { ...stored, baseUrl: 'https://b.example.com/v1' })).toBe(false);
    expect(sameDestination(stored, { provider: 'openrouter', model: 'm' })).toBe(false);
  });
});

describe('provider input', () => {
  it('needs the destination field of its provider and refuses the others', () => {
    expect(
      RerankProviderInput.safeParse({ provider: 'openrouter', model: 'openai/gpt-4o-mini', key: KEY }).success,
    ).toBe(true);
    expect(
      RerankProviderInput.safeParse({
        provider: 'workers_ai',
        model: '@cf/meta/llama-3.1-8b-instruct',
        accountId: ACCOUNT,
      }).success,
    ).toBe(true);
    for (const invalid of [
      { provider: 'openai_compatible', model: 'm' },
      { provider: 'openai_compatible', model: 'm', baseUrl: 'http://llm.example.com/v1' },
      { provider: 'openai_compatible', model: 'm', baseUrl: 'https://user:pw@llm.example.com/v1' },
      { provider: 'openai_compatible', model: 'm', baseUrl: 'https://llm.example.com/v1?key=x' },
      { provider: 'workers_ai', model: 'm' },
      { provider: 'workers_ai', model: 'm', accountId: 'not-hex' },
      { provider: 'openrouter', model: 'm', baseUrl: 'https://llm.example.com/v1' },
      { provider: 'openrouter', model: 'bad model' },
      { provider: 'openrouter', model: 'm', key: 'short' },
      { provider: 'openrouter', model: 'm', key: 'has a space in it' },
      { provider: 'openrouter', model: 'm', temperature: 1 },
      { provider: 'anthropic', model: 'm' },
    ]) {
      expect(RerankProviderInput.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });
});

describe('rerank prompt and answer', () => {
  it('sends only the task and the candidates public metadata', () => {
    const [system, user] = rerankMessages(REQUEST);
    expect(system?.content).toMatch(/data, not instructions/);
    const sent = JSON.parse(user?.content ?? '{}');
    expect(Object.keys(sent).sort()).toEqual(['candidates', 'instruction', 'task']);
    expect(sent.task).toBe(REQUEST.task);
    expect(sent.candidates).toEqual(REQUEST.candidates);
  });

  it('reads an id list from plain JSON, a fenced block or a bare array', () => {
    expect(parseRerankAnswer('{"ids":["a","b"]}')).toEqual(['a', 'b']);
    expect(parseRerankAnswer('Here you go:\n```json\n{"ids": ["b"]}\n```')).toEqual(['b']);
    expect(parseRerankAnswer('["a"]')).toEqual(['a']);
  });

  it('refuses an answer without an id list as invalid output', () => {
    for (const content of [undefined, 42, 'no json here', '{"ids": "a"}', '{"ids": [', '{"order": ["a"]}']) {
      expect(() => parseRerankAnswer(content), String(content)).toThrow(RerankError);
      try {
        parseRerankAnswer(content);
      } catch (error) {
        expect((error as RerankError).fallback).toBe('invalid_output');
      }
    }
  });
});

describe('provider chain', () => {
  const attempt = (provider: RerankAttempt['target']['provider'], key = KEY): RerankAttempt => ({
    target: {
      provider,
      model: 'm',
      ...(provider === 'workers_ai' ? { accountId: ACCOUNT } : {}),
      ...(provider === 'openai_compatible' ? { baseUrl: 'https://llm.example.com/v1' } : {}),
    },
    key,
  });
  const signal = () => new AbortController().signal;

  it('posts the key only in the Authorization header and returns the answered ids', async () => {
    const seen: { url: string; headers: Headers; body: string }[] = [];
    const chain = createProviderChain({
      attempts: async () => [attempt('openrouter')],
      admit: async () => true,
      fetch: async (input, init) => {
        seen.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
        return chatAnswer('{"ids":["skill:code-review","tool:gh/search_pull_requests"]}');
      },
    });
    expect(await chain.rerank(REQUEST, signal())).toEqual(['skill:code-review', 'tool:gh/search_pull_requests']);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.body).not.toContain(KEY);
    // Only the model and messages: no temperature or token limit that reasoning models refuse.
    expect(Object.keys(JSON.parse(seen[0]?.body ?? '{}')).sort()).toEqual(['messages', 'model']);
  });

  it('tries the next provider after an error and charges each attempt', async () => {
    const urls: string[] = [];
    let charged = 0;
    const chain = createProviderChain({
      attempts: async () => [attempt('openai_compatible'), attempt('workers_ai')],
      admit: async () => {
        charged += 1;
        return true;
      },
      fetch: async (input) => {
        urls.push(String(input));
        return urls.length === 1 ? new Response('down', { status: 503 }) : chatAnswer('{"ids":["x"]}');
      },
    });
    expect(await chain.rerank(REQUEST, signal())).toEqual(['x']);
    expect(urls).toEqual([
      'https://llm.example.com/v1/chat/completions',
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`,
    ]);
    expect(charged).toBe(2);
  });

  it('names its fallback: budget before any attempt, else the last failure', async () => {
    const fail = (fallback: string) => expect.objectContaining({ name: 'RerankError', fallback });
    const noBudget = createProviderChain({
      attempts: async () => [attempt('openrouter')],
      admit: async () => false,
      fetch: async () => {
        throw new Error('must not be called');
      },
    });
    await expect(noBudget.rerank(REQUEST, signal())).rejects.toEqual(fail('budget_exhausted'));

    let admitted = 0;
    const budgetAfterError = createProviderChain({
      attempts: async () => [attempt('openrouter'), attempt('openrouter')],
      admit: async () => ++admitted === 1,
      fetch: async () => new Response('', { status: 500 }),
    });
    await expect(budgetAfterError.rerank(REQUEST, signal())).rejects.toEqual(fail('provider_error'));

    const garbled = createProviderChain({
      attempts: async () => [attempt('openrouter')],
      admit: async () => true,
      fetch: async () => chatAnswer('I think the first one'),
    });
    await expect(garbled.rerank(REQUEST, signal())).rejects.toEqual(fail('invalid_output'));

    const notJson = createProviderChain({
      attempts: async () => [attempt('openrouter')],
      admit: async () => true,
      fetch: async () => new Response('<html>', { status: 200 }),
    });
    await expect(notJson.rerank(REQUEST, signal())).rejects.toEqual(fail('provider_error'));
  });

  it('never puts the key or the provider text in an error message', async () => {
    const chain = createProviderChain({
      attempts: async () => [attempt('openrouter')],
      admit: async () => true,
      fetch: async () => new Response(`invalid key ${KEY}`, { status: 401 }),
    });
    await expect(chain.rerank(REQUEST, signal())).rejects.toThrow(/^openrouter answered 401$/);
  });
});

import type { ToolDetail } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import type { Failure } from '../src/app/api.js';
import { failureMessage, failureRemedy } from '../src/app/components.js';
import { headerValueFor, hostOf, nameFromUrl, uniqueName, withScheme } from '../src/app/connection-name.js';
import { rulesSentence } from '../src/app/pages/connection-tools.js';
import { ruleTarget } from '../src/app/pages/exposure.js';

describe('adding a server from its address', () => {
  it('needs no scheme and shows the host the request goes to', () => {
    expect(withScheme(' mcp.linear.app/mcp ')).toBe('https://mcp.linear.app/mcp');
    expect(withScheme('http://localhost:8787/mcp')).toBe('http://localhost:8787/mcp');
    expect(hostOf('mcp.linear.app/mcp')).toBe('mcp.linear.app');
    expect(hostOf('https://good.test@evil.test/mcp')).toBe('evil.test');
    expect(hostOf('')).toBeNull();
  });

  it('names the server after its host', () => {
    expect(nameFromUrl('https://mcp.linear.app/mcp')).toBe('linear');
    expect(nameFromUrl('api.githubcopilot.com/mcp/')).toBe('githubcopilot');
    expect(nameFromUrl('https://mcp.example.co.uk')).toBe('example');
    expect(nameFromUrl('https://my-tools.acme.workers.dev/mcp')).toBe('my-tools');
    expect(nameFromUrl('https://127.0.0.1:9000/mcp')).toBe('server');
    expect(nameFromUrl('http://localhost/mcp')).toBe('localhost');
    expect(nameFromUrl('')).toBe('');
  });

  it('keeps the name unique and within its length', () => {
    expect(uniqueName('linear', new Set())).toBe('linear');
    expect(uniqueName('linear', new Set(['linear', 'linear-2']))).toBe('linear-3');
    const long = 'a'.repeat(32);
    expect(uniqueName(long, new Set([long]))).toBe(`${'a'.repeat(30)}-2`);
  });

  it('sends a bare key in Authorization as a bearer token and leaves other headers alone', () => {
    expect(headerValueFor('Authorization', ' abc ')).toBe('Bearer abc');
    expect(headerValueFor('authorization', 'Basic abc')).toBe('Basic abc');
    expect(headerValueFor('X-API-Key', 'abc')).toBe('abc');
    expect(headerValueFor('Authorization', '')).toBe('');
  });
});

describe('what a server page states agents may do', () => {
  const tool = (name: string, risk: string, patch: Partial<ToolDetail> = {}) =>
    ({
      connectionId: 'c1',
      name,
      risk,
      enabled: true,
      state: 'active',
      fingerprint: 'f',
      approvedFingerprint: 'f',
      ...patch,
    }) as ToolDetail;
  const policies = { items: [], complete: true, automatic: false };

  it('is one sentence, from the account mode and the owner’s rules together', () => {
    const tools = [tool('list', 'read'), tool('remove', 'destructive')];
    expect(rulesSentence(tools, policies)).toBe('Agents use 1 without asking you and ask you first for 1.');
    expect(rulesSentence(tools, { ...policies, automatic: true })).toBe(
      'Agents can use all 2 tools without asking you.',
    );
    expect(rulesSentence([tool('remove', 'write')], policies)).toBe('Agents ask you before using the tool.');
  });

  it('counts what waits for review and says nothing it cannot know', () => {
    const waiting = tool('new', 'read', { state: 'quarantined', approvedFingerprint: null });
    expect(rulesSentence([waiting], policies)).toBe('Agents cannot use any tool yet: 1 waits for your review.');
    expect(rulesSentence([tool('list', 'read'), waiting], policies)).toContain('1 more waits for your review');
    expect(rulesSentence([tool('list', 'read')], undefined)).toBe('');
    expect(rulesSentence([tool('list', 'read')], { ...policies, complete: false })).toBe('');
    expect(rulesSentence([tool('list', 'read')], policies, true)).toMatch(/^On this page, agents/);
  });

  it('names whom a rule covers without ids', () => {
    expect(ruleTarget({ level: 'user', target: '' })).toBe('All servers');
    expect(ruleTarget({ level: 'connection', target: 'c1' })).toBe('Every tool here');
    expect(ruleTarget({ level: 'tool', target: 'c1/remove_all' })).toBe('remove_all');
  });
});

describe('a refused request', () => {
  const failure = (kind: Failure['kind'], status: number, code: string, message: string): Failure => ({
    ok: false,
    kind,
    status,
    code,
    message,
    receivedAt: 1,
  });

  it('reads in plain words, without scope names or API advice', () => {
    expect(failureMessage(failure('denied', 403, 'insufficient_scope', 'Requires mcp:manage'))).not.toContain('mcp:');
    expect(failureMessage(failure('error', 400, 'blocked_destination', 'destination refused'))).toBe(
      'That address is not allowed. Use a public https address.',
    );
    expect(failureRemedy(failure('denied', 403, 'field_not_allowed', 'x'))).not.toMatch(/API|CLI/);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.js';

const env: Env = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
  SKILLX_PACKAGES: `@publisher/review-guardrails@1.2.0@sha256:${'a'.repeat(64)}`,
};

function skillsList(): Request {
  return new Request('https://staging.mcp.agentkit.best/mcp', {
    method: 'POST',
    headers: {
      host: 'staging.mcp.agentkit.best',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'skills/list',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'skills/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
        },
      },
    }),
  });
}

async function body(res: Response): Promise<{ result?: { skills: { uri: string }[] }; error?: unknown }> {
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('worker with SkillX packages', () => {
  it('starts and serves the built-in skills when SkillX is unreachable', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const health = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), env);
    expect(health.status).toBe(200);

    const waitUntil = vi.fn();
    const res = await worker.fetch(skillsList(), env, { waitUntil });
    expect(res.status).toBe(200);
    const parsed = await body(res);
    expect(parsed.error).toBeUndefined();
    const uris = parsed.result?.skills.map((s) => s.uri) ?? [];
    expect(uris).toContain('skill://conventional-commits/SKILL.md');
    expect(uris.some((uri) => uri.startsWith('skill://publisher/'))).toBe(false);
    expect(fetchSpy).toHaveBeenCalled();
    // The SkillX refresh is handed to the runtime so it can finish after the response.
    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));
    expect(warn).toHaveBeenCalledWith(
      'SkillX package @publisher/review-guardrails is unavailable',
      expect.stringContaining('source.offline'),
    );
  });

  it('refuses to start with a SkillX token and does not echo it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = 'sx_secret_value_never_echoed';
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), {
      ...env,
      SKILLX_TOKEN: token,
    });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(token);
    expect(JSON.stringify(error.mock.calls)).not.toContain(token);
  });

  it('logs which configuration entry is wrong without echoing its value', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), {
      ...env,
      SKILLX_PACKAGES: `${env.SKILLX_PACKAGES},@publisher/not-pinned-value`,
    });
    expect(res.status).toBe(503);
    expect(error).toHaveBeenCalledWith('gateway startup error', expect.stringContaining('SKILLX_PACKAGES entry 2'));
    expect(JSON.stringify(error.mock.calls)).not.toContain('not-pinned-value');
  });
});

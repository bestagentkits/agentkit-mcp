import { WORKSPACE_PRICE_VERSION, workspaceVersion } from '@agentkit-mcp/swarm';
import { SandboxError } from '@agentkit-mcp/swarm-sandbox/client';
import { expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import type { RunPort } from '../src/run-port.js';
import { installTools, type ToolHost } from '../src/tools.js';
import { buyTime, START_AHEAD_MS } from '../src/workspace-time.js';

it('does not reserve slices on a peer that cannot register a priced meter', async () => {
  const priceVersion = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', 'sha256:' + 'a'.repeat(64));
  const fund = vi.fn(async () => ({ ok: false, error: { code: 'not_found', message: 'No meter' } }));
  const beginCall = vi.fn(async () => ({ ok: true }));
  const asking = vi.fn();
  await expect(
    buyTime({
      env: { SANDBOX: { fund } } as unknown as Env,
      run: { beginCall } as unknown as RunPort,
      ref: { attemptId: 'fixture', fence: 1 },
      price: 6168,
      priceVersion,
      aheadMs: START_AHEAD_MS,
      ended: false,
      asking,
    }),
  ).rejects.toBeInstanceOf(SandboxError);
  expect(fund).toHaveBeenCalledExactlyOnceWith('fixture', 0, priceVersion);
  expect(asking).not.toHaveBeenCalled();
  expect(beginCall).not.toHaveBeenCalled();
});

type Tool = {
  name: string;
  execute(
    args: Record<string, unknown>,
    api: { callId: string; taskId: number },
    context: object,
  ): Promise<{ isError?: boolean; output: { text: string }[] }>;
};

it('keeps the writer fence across a lost start reply, late status, missing logs and feature rollback', async () => {
  let enabled = true;
  let authorityUntil: number | undefined;
  let logsReady = false;
  let pending: { id: string; mark: string } | undefined;
  const jobs = {
    start: vi.fn(async () => {
      throw new Error('lost response');
    }),
    status: vi.fn(async () => {
      throw new SandboxError('not_found', 'pending');
    }),
    logs: vi.fn(async () => {
      if (logsReady)
        return { text: 'x'.repeat(65_536), from: 400, next: 65_936, epoch: 'epoch', missed: false, more: false };
      throw new SandboxError('not_found', 'pending');
    }),
    cancel: vi.fn(async (id: string) => ({ state: 'cancelled', id, exitCode: null })),
  };
  const host = {
    builds: {
      canStart: () => enabled,
      access: (bound?: number) => {
        if (bound) expect(bound).toBe(authorityUntil);
        return jobs;
      },
      pending: () => pending,
      start: (id: string, mark: string) => {
        pending = { id, mark };
      },
      clear: () => {
        pending = undefined;
      },
    },
    workspace: async () => ({ jobs }),
    openMs: 1_000,
    allow: async () => ({ ok: true, authorityUntil }),
    count: async () => ({ ok: true }),
    checkpoint: vi.fn(async () => ({ ok: true })),
    observe: vi.fn(),
    stopped: () => false,
    writing: () => 'writer',
    written: vi.fn(),
    completed: vi.fn(),
    used: vi.fn(),
    asData: (text: string) => text,
    news: () => null,
    failed: async () => null,
    repeated: async () => null,
    finish: vi.fn(),
  };
  const install = () => {
    const tools: Tool[] = [];
    const registry = { install: (group: { tools: Tool[] }) => tools.push(...group.tools) };
    installTools(
      registry as unknown as Parameters<typeof installTools>[0],
      host as unknown as ToolHost,
      { capabilities: ['sandbox.exec'], inputs: [], profile: 'coding' } as Parameters<typeof installTools>[2],
    );
    return (name: string, args: Record<string, unknown> = {}) => {
      const registered = tools.find((tool) => tool.name === name);
      if (!registered) throw new Error('Tool missing from registry');
      return registered.execute(args, { callId: crypto.randomUUID(), taskId: 1 }, {});
    };
  };
  const original = install();
  const start = { id: 'demo', action: 'start', command: 'build' };
  // An older coordinator knows the capability but cannot bind a job to an expiry.
  expect((await original('build_job', start)).isError).toBe(true);
  expect(jobs.start).not.toHaveBeenCalled();
  expect(pending).toBeUndefined();
  authorityUntil = Date.now() + 10_000;
  expect((await original('build_job', start)).isError).toBe(true);
  expect(host.checkpoint).toHaveBeenCalledTimes(2);
  expect(pending).toEqual({ id: 'demo', mark: 'writer' });
  const restored = install();
  for (const action of ['status', 'logs']) {
    expect((await restored('build_job', { action, id: 'demo' })).isError).toBe(true);
    expect(host.written).not.toHaveBeenCalled();
    expect((await restored('finish')).isError).toBe(true);
    expect(host.finish).not.toHaveBeenCalled();
  }
  logsReady = true;
  const page = (await restored('build_job', { action: 'logs', id: 'demo' })).output[0]?.text ?? '';
  const [header, body] = page.split('\n');
  expect(page.length).toBeLessThanOrEqual(50_000);
  expect(JSON.parse(header ?? '{}')).toMatchObject({ epoch: 'epoch', after: 400 + (body?.length ?? 0), more: true });
  enabled = false;
  expect((await restored('build_job', start)).isError).toBe(true);
  expect(jobs.start).toHaveBeenCalledTimes(1);
  expect((await restored('build_job', { action: 'cancel', id: 'demo' })).output[0]?.text).toContain('cancelled');
  expect(host.written).toHaveBeenCalledExactlyOnceWith('writer');
  expect(pending).toBeUndefined();
});

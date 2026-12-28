import { exampleAssignment } from '@agentkit-mcp/swarm/testing';
import { expect, test, vi } from 'vitest';
import {
  createSandboxProvider,
  SandboxError,
  type SandboxServiceRpc,
  type WorkspaceOutputRpc,
  type WorkspaceTimeRpc,
} from '../src/client.js';
import { SandboxService } from '../src/index.js';

const SPEC = {
  key: 'key-1',
  target: exampleAssignment('one').target,
  installationId: 501,
  capabilities: ['sandbox.exec'] as const,
};
const PATCH = { id: 'patch-1', kind: 'patch' as const, mediaType: 'text/x-diff', bytes: 1, sha256: 'a'.repeat(64) };
const CHECKPOINT = {
  id: 'checkpoint-1',
  baseSha: 'a'.repeat(40),
  imageDigest: null,
  patch: PATCH,
  snapshotId: null,
  summary: '',
  createdAt: 1,
};

function service(overrides: Partial<SandboxServiceRpc> = {}) {
  return {
    open: vi.fn(async () => ({ ok: true, origin: 'fresh', imageDigest: null })),
    exec: vi.fn(async () => ({ ok: true, exitCode: 0, output: '', truncated: false, timedOut: false })),
    cancel: vi.fn(async () => {}),
    destroy: vi.fn(async () => ({ ok: true })),
    ...overrides,
  } as unknown as SandboxServiceRpc;
}

test('a coding read never receives a sandbox from before offline checkout support', async () => {
  const rpc = service();
  const provider = createSandboxProvider({ service: rpc, loadPatch: async () => null });
  await expect(
    provider.open({ ...SPEC, capabilities: ['tools.read', 'repo.read', 'sandbox.exec'] }, null),
  ).rejects.toThrow('offline checkout');
  expect(rpc.exec).not.toHaveBeenCalled();
});

test('sends the approved installation, the checkpoint and its patch', async () => {
  const rpc = service();
  const loadPatch = vi.fn(async () => new Uint8Array([1]));
  await createSandboxProvider({ service: rpc, loadPatch }).open(SPEC, CHECKPOINT);
  expect(loadPatch).toHaveBeenCalledWith(PATCH);
  expect(rpc.open).toHaveBeenCalledWith(
    'key-1',
    expect.objectContaining({ installationId: 501, checkpoint: CHECKPOINT, patch: new Uint8Array([1]) }),
  );
});

test('passes on that a workspace is only to be attached to', async () => {
  const rpc = service();
  const provider = createSandboxProvider({ service: rpc, loadPatch: async () => null });
  await provider.open(SPEC, null, { attachOnly: true });
  expect(rpc.open).toHaveBeenLastCalledWith('key-1', expect.objectContaining({ attachOnly: true }));
  await provider.open(SPEC, null);
  expect(rpc.open).toHaveBeenLastCalledWith('key-1', expect.objectContaining({ attachOnly: false }));
});

test('turns a refusal into a typed error', async () => {
  const error = { code: 'state_conflict' as const, message: 'taken', retryable: false };
  const rpc = service({ open: async () => ({ ok: false, error }) });
  const opening = createSandboxProvider({ service: rpc, loadPatch: async () => null }).open(SPEC, null);
  await expect(opening).rejects.toBeInstanceOf(SandboxError);
  await expect(opening).rejects.toMatchObject({ error });
});

test('passes an abort on and reports the answer, which proves that the command ended', async () => {
  let finish = () => {};
  const error = { code: 'cancelled' as const, message: 'cancelled', retryable: false };
  const exec = vi.fn(
    () => new Promise<{ ok: false; error: typeof error }>((resolve) => (finish = () => resolve({ ok: false, error }))),
  );
  const rpc = service({ exec, cancel: vi.fn(async () => finish()) });
  const sandbox = await createSandboxProvider({ service: rpc, loadPatch: async () => null }).open(SPEC, null);
  const controller = new AbortController();
  const command = { argv: ['sleep', '9'], timeoutMs: 1, maxOutputBytes: 1, signal: controller.signal };
  const running = sandbox.exec(command);
  controller.abort(new Error('stop now'));
  await expect(running).rejects.toMatchObject({ error });
  expect(rpc.cancel).toHaveBeenCalledWith('key-1', expect.any(String));
  await expect(sandbox.exec(command)).rejects.toMatchObject({ error: { code: 'cancelled' } });
  expect(exec).toHaveBeenCalledTimes(1);
});

test('the service hands every call to the workspace of its key', async () => {
  const names = [
    ...(['open', 'exec', 'cancel', 'readFile', 'writeFile', 'diff', 'snapshot', 'stop', 'destroy'] as const),
    ...(['fund', 'output'] as const),
  ];
  const workspace = Object.fromEntries(names.map((name) => [name, vi.fn(async (...input: unknown[]) => input)]));
  const getByName = vi.fn(() => workspace);
  const entrypoint = new (
    SandboxService as unknown as new (
      ctx: unknown,
      env: unknown,
    ) => SandboxServiceRpc & WorkspaceTimeRpc & WorkspaceOutputRpc
  )({}, { SANDBOXES: { getByName } });
  for (const name of names) {
    const call = entrypoint[name] as unknown as (...input: unknown[]) => Promise<unknown>;
    const input = Array.from({ length: call.length - 1 }, (_, i) => i);
    expect(await call.call(entrypoint, 'key-1', ...input), name).toEqual(input);
  }
  expect(getByName).toHaveBeenCalledTimes(names.length);
  expect(getByName).toHaveBeenCalledWith('key-1');
});

test('reads and pays for the time of a workspace', async () => {
  const meter = { paidMs: 5, usedMs: 1, platformMs: 0, startedAt: null, seenAt: null, final: false, complete: true };
  const fund = vi.fn(async () => ({ ok: true as const, meter }));
  const provider = createSandboxProvider({ service: { ...service(), fund }, loadPatch: async () => null });
  expect(await provider.fund('key-1', 5)).toEqual(meter);
  expect(fund).toHaveBeenCalledWith('key-1', 5);
});

test.each([
  ['has no such call', {}],
  ['refuses the unknown call', { fund: () => Promise.reject(new TypeError('no such method')) }],
])('says that time cannot be paid for when the sandbox %s', async (_, older) => {
  const provider = createSandboxProvider({ service: { ...service(), ...older }, loadPatch: async () => null });
  await expect(provider.fund('key-1', 5)).rejects.toMatchObject({ error: { code: 'sandbox_unavailable' } });
});

test('reads the latest output, with and without a cursor', async () => {
  const live = { epoch: 'epoch-1', from: 0, next: 3, text: 'ok\n', missed: false, more: false, command: null };
  const output = vi.fn(async () => ({ ok: true as const, output: live }));
  const provider = createSandboxProvider({ service: { ...service(), output }, loadPatch: async () => null });
  expect(await provider.output('key-1')).toEqual(live);
  expect(output).toHaveBeenLastCalledWith('key-1', null);
  const cursor = { epoch: 'epoch-1', after: 3 };
  await provider.output('key-1', cursor);
  expect(output).toHaveBeenLastCalledWith('key-1', cursor);
  output.mockResolvedValueOnce({ ok: true, output: null as never });
  expect(await provider.output('key-1', cursor)).toBeNull();
});

test.each([
  ['has no such call', {}],
  ['refuses the unknown call', { output: () => Promise.reject(new TypeError('no such method')) }],
])('says that the output cannot be shown when the sandbox %s', async (_, older) => {
  const provider = createSandboxProvider({ service: { ...service(), ...older }, loadPatch: async () => null });
  await expect(provider.output('key-1')).rejects.toMatchObject({ error: { code: 'sandbox_unavailable' } });
});

test('the service answers for a workspace that ends during a call', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const open = async () => {
    throw new Error('the container stopped answering');
  };
  const entrypoint = new (SandboxService as unknown as new (ctx: unknown, env: unknown) => SandboxServiceRpc)(
    {},
    { SANDBOXES: { getByName: () => ({ open }) } },
  );
  const opening = createSandboxProvider({ service: entrypoint, loadPatch: async () => null }).open(SPEC, null);
  await expect(opening).rejects.toMatchObject({ error: { code: 'sandbox_unavailable', retryable: true } });
});

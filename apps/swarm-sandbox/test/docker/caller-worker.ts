/** Another Worker that uses the client through a service binding, driven by the tests over HTTP. */
import type { Checkpoint, OutputCursor, Sandbox, SandboxSpec } from '@agentkit-mcp/swarm';
import {
  createSandboxProvider,
  SandboxError,
  type SandboxServiceRpc,
  type WorkspaceOutputRpc,
  type WorkspacePreviewRpc,
  type WorkspaceTimeRpc,
} from '../../src/client.js';

export type CallerRequest =
  | { op: 'open'; key: string; spec: SandboxSpec; checkpoint: Checkpoint | null; patch: string | null }
  | {
      op: 'exec';
      key: string;
      argv: string[];
      cwd?: string;
      timeoutMs: number;
      maxOutputBytes: number;
      abortAfterMs?: number;
    }
  | { op: 'readFile'; key: string; path: string }
  | { op: 'writeFile'; key: string; path: string; content: string }
  | { op: 'fund'; key: string; paidMs: number }
  | { op: 'output'; key: string; cursor: OutputCursor | null }
  | { op: 'startPreview'; key: string; argv: string[]; port: number; cwd?: string }
  | { op: 'stopPreview'; key: string; reason?: 'stopped' | 'publishing' }
  | { op: 'previewStatus'; key: string }
  | { op: 'diff' | 'snapshot' | 'stop' | 'destroy'; key: string };

const decode = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const encode = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
const open = new Map<string, Sandbox>();
type Service = SandboxServiceRpc & WorkspaceTimeRpc & WorkspaceOutputRpc & WorkspacePreviewRpc;

export default {
  async fetch(request: Request, env: { SANDBOX: Service }): Promise<Response> {
    if (request.method !== 'POST') return new Response('ready');
    const body = (await request.json()) as CallerRequest;
    try {
      return Response.json({ ok: (await perform(body, env.SANDBOX)) ?? null });
    } catch (error) {
      const code = error instanceof SandboxError ? error.error.code : String(error);
      return Response.json({ code, message: error instanceof Error ? error.message : '' });
    }
  },
};

async function perform(body: CallerRequest, service: Service): Promise<unknown> {
  const patch = body.op === 'open' ? body.patch : null;
  const provider = createSandboxProvider({ service, loadPatch: async () => (patch === null ? null : decode(patch)) });
  if (body.op === 'destroy') return provider.destroy(body.key);
  if (body.op === 'fund') return provider.fund(body.key, body.paidMs);
  if (body.op === 'output') return provider.output(body.key, body.cursor);
  if (body.op === 'previewStatus') return provider.previewStatus(body.key);
  if (body.op === 'stopPreview') return provider.stopPreview(body.key, body.reason);
  if (body.op === 'startPreview') {
    const { op: _, key, ...request } = body;
    return provider.startPreview(key, request);
  }
  if (body.op === 'open') {
    const sandbox = await provider.open(body.spec, body.checkpoint);
    open.set(body.key, sandbox);
    return { origin: sandbox.origin, imageDigest: sandbox.imageDigest };
  }
  const sandbox = open.get(body.key);
  if (!sandbox) throw new Error('Open the workspace first');
  switch (body.op) {
    case 'exec': {
      const { op: _, key: __, abortAfterMs, ...command } = body;
      return sandbox.exec({ ...command, ...(abortAfterMs ? { signal: AbortSignal.timeout(abortAfterMs) } : {}) });
    }
    case 'readFile':
      return encode(await sandbox.readFile(body.path));
    case 'writeFile':
      return sandbox.writeFile(body.path, decode(body.content));
    case 'diff':
      return encode(await sandbox.diff());
    case 'snapshot':
      return sandbox.snapshot();
    case 'stop':
      return sandbox.stop();
  }
}

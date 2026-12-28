/**
 * What the preview Worker reaches over its service binding (`PreviewRuntime` of `apps/swarm-preview`). It
 * serves people who are not signed in here, so every call is answered by the run that the address names,
 * and nothing about a refusal is said.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  PREVIEW_HEADER_PREFIX,
  PREVIEW_HEADERS,
  type PreviewAddress,
  type PreviewRuntime,
  type PreviewSession,
} from '@agentkit-mcp/swarm-preview/runtime';
import { PREVIEW_VISIT_HEADERS } from '@agentkit-mcp/swarm-sandbox/client';
import type { Env } from './env.js';
import type { SwarmRun } from './run-object.js';

/** Above what the sandbox waits for the server, so that its answer comes first. */
const ANSWER_MS = 45_000;
const RUN = /^[0-9a-f]{32}$/;

type RunVisits = Pick<SwarmRun, 'previewExchange' | 'previewCheck' | 'previewReserve' | 'previewTarget'>;

export class PreviewGate extends WorkerEntrypoint<Env> implements PreviewRuntime {
  async exchangeGrant(preview: PreviewAddress, grant: string): Promise<{ session: string } | null> {
    return (await this.run(preview)?.previewExchange(preview, grant)) ?? null;
  }

  async checkSession(preview: PreviewAddress, session: string): Promise<PreviewSession | null> {
    return (await this.run(preview)?.previewCheck(preview, session)) ?? null;
  }

  async reserveTraffic(preview: PreviewAddress, capability: string, bytes: number): Promise<boolean> {
    return (await this.run(preview)?.previewReserve(preview, capability, bytes)) ?? false;
  }

  async fetch(request: Request): Promise<Response> {
    const header = (name: string) => request.headers.get(name) ?? '';
    const preview = {
      runId: header(PREVIEW_HEADERS.runId),
      label: header(PREVIEW_HEADERS.label),
      domain: header(PREVIEW_HEADERS.domain),
    };
    const target = await this.run(preview)?.previewTarget(preview, header(PREVIEW_HEADERS.capability));
    const { SANDBOX: sandbox } = this.env;
    if (!target || !sandbox?.fetch) return new Response('This preview is closed', { status: 410 });
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      if (name.startsWith(PREVIEW_HEADER_PREFIX) || name.startsWith('swarm-workspace-')) headers.delete(name);
    }
    headers.set(PREVIEW_VISIT_HEADERS.key, target.key);
    headers.set(PREVIEW_VISIT_HEADERS.since, String(target.since));
    const abort = new AbortController();
    const stop = () => abort.abort();
    request.signal.addEventListener('abort', stop);
    if (request.signal.aborted) stop();
    const timer = setTimeout(stop, ANSWER_MS);
    try {
      return await sandbox.fetch(new Request(request, { headers, redirect: 'manual', signal: abort.signal }));
    } catch {
      return new Response('The preview did not answer', { status: 502 });
    } finally {
      clearTimeout(timer);
    }
  }

  private run({ runId }: PreviewAddress): RunVisits | null {
    return RUN.test(runId) ? (this.env.SWARM_RUN.getByName(`swr_${runId}`) as unknown as RunVisits) : null;
  }
}

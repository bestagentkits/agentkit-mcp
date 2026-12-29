import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, MemoryArtifactStore, MemoryRunFiles, type ScriptStep } from '@agentkit-mcp/swarm/testing';
import { type ArtifactStorage, createR2ArtifactStorage } from '../../src/artifacts/storage.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { createGatewayHarness } from '../gateway/gateway-harness.js';
import { APPROVED_PRESET, CONSOLE, FINISH, flaky, type OutputFile, SWARM_ON, text } from './swarm-harness.js';

// The seven original tools and the five channel tools each have a fixed share of the context.
export const RUN_LISTING_TOKENS = 2_500;
export const CHANNEL_LISTING_TOKENS = 675;

const PATCH = { kind: 'patch', mediaType: 'text/x-diff', content: text('+ one line\n') } as const;
export const WORK = { idempotencyKey: 'key-1', goal: 'Compare three sources' };

export async function createSurface(
  settings: Record<string, string> = SWARM_ON,
  preset = APPROVED_PRESET,
  steps: readonly ScriptStep[] = FINISH,
  storage?: ArtifactStorage,
  results: readonly OutputFile[] = [PATCH],
) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const files = settings.ARTIFACTS_ENABLED === 'true';
  const script: ScriptStep[] = [];
  if (files) {
    for (const result of results) {
      const artifact = await new MemoryArtifactStore().put({ runId: 'sample', assignmentId: 'main' }, result);
      script.push({ do: 'artifact', artifact });
    }
  }
  script.push(...steps);
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => script, now });
  const outputs = new MemoryArtifactStore();
  const runFiles = new MemoryRunFiles({ runtime: fake.runtime, outputs, now });
  if (files) Object.defineProperty(fake.runtime, 'files', { value: runFiles });
  const link = flaky(fake.runtime);
  if (files) {
    const { submit } = link.runtime;
    link.runtime.submit = async (request) => {
      for (const result of results) await outputs.put({ runId: request.runId, assignmentId: 'main' }, result);
      return submit(request);
    };
  }
  const { bucket, objects } = memoryR2Bucket();
  const gateway = await createGatewayHarness(
    settings,
    {},
    {
      extraModules: [createSwarmModule({ runtime: link.runtime, now, preset })],
      ...(files
        ? {
            artifactStorage: storage ?? createR2ArtifactStorage(bucket),
            consoleAssets: { index: '<!doctype html><html lang="en"></html>', files: {} },
          }
        : {}),
    },
  );
  const agent = await gateway.token('swarm:read swarm:run');
  const owner = await gateway.token('swarm:read swarm:manage', 'user-1', CONSOLE);
  const later = async (ms = 3_000) => {
    ahead += ms;
    await fake.settle();
  };
  const names = async (bearer?: string) =>
    (await (await gateway.mcp(bearer)).listTools()).tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('swarm_'))
      .sort();
  const started = async (work: Record<string, unknown> = WORK): Promise<string> =>
    (await gateway.api('POST', '/swarm/runs', agent, work)).json.run.runId;
  return { ...gateway, agent, owner, later, names, started, link, objects, runFiles };
}

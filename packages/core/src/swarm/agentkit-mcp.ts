import { CONTRACT_LIMITS, RunIdSchema } from '@agentkit-mcp/swarm';
import {
  isJSONRPCRequest,
  McpServer,
  PerRequestHTTPServerTransport,
  PROTOCOL_VERSION_META_KEY,
  parseJSONRPCMessage,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { holdsObviousSecret } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { SCOPES } from '../auth/scopes.js';
import type { ModuleServices } from '../modules/module.js';
import { createSkillLibrary } from '../skills/skill-library.js';
import { requireSkillsRead } from '../skills/skill-provider.js';
import { SKILLX_TIMEOUT_MS } from '../skills/skillx-skills.js';
import { SkillxClient } from '../skillx/client.js';
import { ensureSchema } from '../store/sql.js';
import { registerSkillCompatTools, SKILL_COMPAT_TOOL_NAMES } from '../tools/skill-compat-tools.js';
import { runSkillSources } from './run-skills.js';
import { createSwarmStore } from './store.js';
import { registerStoreSkillTools } from './store-skill-tools.js';

const envelope = z.strictObject({ runId: RunIdSchema, assignmentId: z.string().min(1).max(128), message: z.unknown() });
const revision = '2026-07-28';
const methods = new Set(['server/discover', 'tools/list', 'tools/call']);
const tools = new Set<string>([...SKILL_COMPAT_TOOL_NAMES, 'skills_store_search', 'skills_store_read']);

/** The private service binding carries one modern MCP exchange. Only the gateway can grant
 * this server at submission. No owner, delegated scope, URL or bearer is accepted from Pi. */
export async function swarmMcp(services: ModuleServices, input: unknown, now = Date.now): Promise<unknown> {
  const { db, config } = services;
  const parsed = envelope.safeParse(input);
  if (!parsed.success || !db || !config.swarmEnabled || !config.swarmSkillsEnabled) return null;
  const { runId, assignmentId, message } = parsed.data;
  try {
    if (JSON.stringify(message).length > 8192) return null;
    const rpc = parseJSONRPCMessage(message);
    if (
      !isJSONRPCRequest(rpc) ||
      !methods.has(rpc.method) ||
      rpc.params?._meta?.[PROTOCOL_VERSION_META_KEY] !== revision
    )
      return null;
    const call = rpc.method === 'tools/call';
    const name = call ? rpc.params?.name : rpc.method;
    if (typeof name !== 'string' || (call && !tools.has(name))) return null;
    await ensureSchema(db);
    const store = createSwarmStore(db);
    const run = await store.runForTools(runId);
    if (
      !run?.request.agentkitMcp ||
      run.request.agentkitMcp.expiresAt <= now() ||
      run.request.tools ||
      !(
        run.request.assignments.some((a) => a.id === assignmentId) || run.request.closing?.assignmentId === assignmentId
      ) ||
      !(await store.allowSkillMcp(run.owner, runId, now(), call))
    )
      return null;
    const principal: Principal = {
      kind: 'user',
      subject: run.owner,
      clientId: run.clientId,
      ...(run.grantId ? { grantId: run.grantId } : {}),
      scopes: [SCOPES.skillsRead],
      expiresAt: Math.floor(run.request.agentkitMcp.expiresAt / 1000),
    };
    // A binding request has no HTTP router to construct the library. Use the same source, trust and
    // object storage, never the broader composition which also serves commercial kit packages.
    const library =
      services.skillLibrary ??
      (config.skillLibrary &&
        createSkillLibrary({
          db,
          client: new SkillxClient({
            baseUrl: config.skillLibrary.baseUrl,
            timeoutMs: SKILLX_TIMEOUT_MS,
            ...(services.skillxFetch ? { fetch: services.skillxFetch } : {}),
          }),
          ...(services.artifactStorage ? { storage: services.artifactStorage } : {}),
        }));
    const skills = requireSkillsRead(await runSkillSources(library?.provider));
    const server = new McpServer(
      { name: 'agentkit-mcp', title: 'AgentKit MCP', version: config.version },
      { supportedProtocolVersions: [revision], capabilities: { tools: { listChanged: false } } },
    );
    registerSkillCompatTools(server, { skills, principal });
    if (config.skillLibrary) registerStoreSkillTools(server, services);
    const transport = new PerRequestHTTPServerTransport({
      classification: { era: 'modern', revision },
      responseMode: 'json',
    });
    try {
      await server.connect(transport);
      const answer = await transport.handleMessage(rpc);
      const result = (await answer.json()) as { result?: { isError?: boolean; content?: unknown[] }; error?: unknown };
      if (call) {
        const text = JSON.stringify(result.result?.content ?? []);
        const denied =
          !result.result ||
          result.result.isError ||
          text.length > CONTRACT_LIMITS.toolChars ||
          holdsObviousSecret(text);
        await services.audit.record(principal, {
          action: 'swarm.mcp.read',
          outcome: denied ? 'denied' : 'success',
          target: runId,
          detail: { assignmentId, tool: name },
        });
        if (denied || !(await store.allowSkillMcp(run.owner, runId, now(), false)))
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              resultType: 'complete',
              isError: true,
              content: [
                { type: 'text', text: 'This skill is unavailable or too large. Search for another verified skill.' },
              ],
            },
          };
      }
      return result;
    } finally {
      await server.close();
    }
  } catch {
    return null;
  }
}

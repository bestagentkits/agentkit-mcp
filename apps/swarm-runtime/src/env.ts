import type {
  DocumentGrant,
  LiveOutput,
  OutputCursor,
  SwarmChannelInput,
  SwarmChannelResult,
  ToolAnswer,
  ToolCall,
} from '@agentkit-mcp/swarm';
import type { GitHubDeliveryRpc } from '@agentkit-mcp/swarm-github/client';
import {
  createSandboxProvider,
  type PreviewRequest,
  type PreviewState,
  SandboxError,
  type SandboxServiceRpc,
  type WorkspaceMeter,
  type WorkspaceOutputRpc,
  type WorkspacePreviewRpc,
  type WorkspaceTimeRpc,
} from '@agentkit-mcp/swarm-sandbox/client';

export interface Env {
  SWARM_WORKSPACE_IMAGE?: string;
  SWARM_LONG_JOBS?: string;
  SWARM_EXTENDED_READS?: string;
  SWARM_RUN: DurableObjectNamespace;
  SWARM_AGENT: DurableObjectNamespace;
  /** Shared with the gateway and valid for nothing else. */
  SWARM_RUNTIME_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  /** The OpenCode Go key of the person named in `SWARM_OPENCODE_OWNER`. */
  OPENCODE_API_KEY?: string;
  /**
   * The owner id of the one person whose runs may use `OPENCODE_API_KEY`: the subscriber. Personal
   * data, so it is set as a secret and never logged or answered. Without it nobody may.
   */
  SWARM_OPENCODE_OWNER?: string;
  /** The web search provider of this runtime, `tavily`. Without it and its key, agents reach no web. */
  SWARM_SEARCH_PROVIDER?: string;
  /** A secret of the operator, whose account pays for the searches. */
  TAVILY_API_KEY?: string;
  /**
   * The `SandboxService` entrypoint of the sandbox Worker. Without it there are no coding runs. `fetch`
   * takes a visit to a preview server.
   */
  SANDBOX?: SandboxServiceRpc &
    Partial<WorkspaceTimeRpc & WorkspaceOutputRpc & WorkspacePreviewRpc> & {
      fetch?: (request: Request) => Promise<Response>;
    };
  /** `on` lets coding runs serve previews. Anything else closes every preview at once. */
  PREVIEWS?: string;
  /** Automatic checks require a compatible sandbox that can suppress private setup output. */
  SWARM_VERIFY?: string;
  /** Independent pilots. Absent or off keeps ordinary turns and single reads. */
  SWARM_COMPACTION?: string;
  /** `false` stops agents from recording the transcript the owner reads. On by default, as on the gateway. */
  SWARM_TRANSCRIPT_ENABLED?: string;
  SWARM_READ_RANGES?: string;
  SWARM_DOCUMENTS?: string;
  /** Run ids and SHA-256 hashes of owner ids that may serve no preview, separated by commas. */
  PREVIEW_BLOCKED?: string;
  /** Secret, shared with the preview Worker: the key of the tag in an address. */
  PREVIEW_LABEL_KEY?: string;
  /** The `GitHubDelivery` entrypoint of the GitHub Worker. Without it no run may open a pull request. */
  GITHUB?: GitHubDeliveryRpc;
  /**
   * The `SwarmGatewayTools` entrypoint of the gateway, which calls the connected tools of a run with the
   * owner's credentials. Without it a run that names tools is refused.
   */
  GATEWAY?: {
    swarmDocuments?(grant: DocumentGrant): Promise<boolean | 'paused'>;
    call(call: ToolCall): Promise<ToolAnswer>;
    /** The gateway resolves the run's authority itself. No credential travels with an MCP message. */
    swarmMcp(request: { runId: string; assignmentId: string; message: unknown }): Promise<unknown>;
    /** Private service binding. Only the runtime supplies these identities. */
    swarmChannel?(owner: string, runId: string, input: SwarmChannelInput): Promise<SwarmChannelResult>;
    swarmModelCredential?(request: {
      owner: string;
      runId: string;
      credentialId: string;
      provider: string;
    }): Promise<{ apiKey: string } | null>;
  };
}

/** Remove a workspace for good. Throws when that failed, so that the caller asks again. */
export async function destroyWorkspace({ SANDBOX: service }: Env, key: string): Promise<void> {
  if (service) await createSandboxProvider({ service, loadPatch: async () => null }).destroy(key);
}

/** Pays up to a cumulative total. Zero pins the supplied tariff, or only reads if no version is supplied. */
export async function fundWorkspace(
  { SANDBOX: service }: Env,
  key: string,
  paidMs: number,
  priceVersion?: string,
): Promise<WorkspaceMeter> {
  if (!service) throw new SandboxError('sandbox_unavailable', 'This runtime has no sandbox');
  return createSandboxProvider({ service, loadPatch: async () => null }).fund(key, paidMs, priceVersion);
}

/** What a workspace printed, or null when there is nothing. Throws when the sandbox cannot say. Checks no access. */
export async function readOutput(
  { SANDBOX: service }: Env,
  key: string,
  cursor: OutputCursor | null,
): Promise<LiveOutput | null> {
  if (!service) throw new SandboxError('sandbox_unavailable', 'This runtime has no sandbox');
  return createSandboxProvider({ service, loadPatch: async () => null }).output(key, cursor);
}

function previews({ SANDBOX: service }: Env) {
  if (!service) throw new SandboxError('sandbox_unavailable', 'This runtime has no sandbox');
  return createSandboxProvider({ service, loadPatch: async () => null });
}

export async function startPreview(env: Env, key: string, request: PreviewRequest): Promise<PreviewState> {
  return previews(env).startPreview(key, request);
}

export async function stopPreview(env: Env, key: string, reason: 'stopped' | 'publishing'): Promise<PreviewState> {
  return previews(env).stopPreview(key, reason);
}

export async function previewStatus(env: Env, key: string): Promise<PreviewState> {
  return previews(env).previewStatus(key);
}

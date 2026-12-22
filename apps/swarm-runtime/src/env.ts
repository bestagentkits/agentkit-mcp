import type { SandboxService } from './sandbox.js';

export interface Env {
  SWARM_RUN: DurableObjectNamespace;
  SWARM_AGENT: DurableObjectNamespace;
  /** Shared with the gateway and valid for nothing else. */
  SWARM_RUNTIME_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  OPENCODE_GO_API_KEY?: string;
  /** `true` only on a runtime whose operator is the OpenCode Go subscriber. */
  SELF_HOST_OPENCODE_GO?: string;
  SANDBOX?: SandboxService;
}

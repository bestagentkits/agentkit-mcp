/// <reference path="./cloudflare-workers.d.ts" />
// The module the Worker runs: the app of `index.ts` and the class that another Worker may bind. That class
// needs `cloudflare:workers`, which only exists in the Workers runtime, so it stays out of `index.ts`.

import { WorkerEntrypoint } from 'cloudflare:workers';
import type { ToolAnswer } from '@agentkit-mcp/core';
import {
  applySwarmOperator,
  callSwarmChannel,
  callSwarmMcp,
  callSwarmTool,
  checkSwarmDocuments,
  type Env,
  getSwarmModelCredential,
} from './index.js';

export { BackgroundCalls, default } from './index.js';

/**
 * Connected tools for the Swarm runtime, over a service binding and never over HTTP. The runtime only
 * names a run, an assignment and an alias: the run row of the gateway says who it works for and which
 * tool the owner approved (ADR 0074).
 */
export class SwarmGatewayTools extends WorkerEntrypoint<Env> {
  swarmChannel(owner: string, runId: string, input: unknown) {
    return callSwarmChannel(this.env, owner, runId, input);
  }

  swarmMcp(request: unknown) {
    return callSwarmMcp(this.env, request, this.ctx);
  }

  swarmDocuments(grant: Parameters<typeof checkSwarmDocuments>[1]) {
    return checkSwarmDocuments(this.env, grant);
  }

  swarmModelCredential(request: Parameters<typeof getSwarmModelCredential>[1]) {
    return getSwarmModelCredential(this.env, request);
  }

  call(input: unknown): Promise<ToolAnswer> {
    return callSwarmTool(this.env, input, this.ctx);
  }
}

/** A separate binding for the trusted admin backend. Never granted to the runtime. */
export class SwarmOperator extends WorkerEntrypoint<Env> {
  control(proof: unknown) {
    return applySwarmOperator(this.env, proof, this.ctx);
  }
}

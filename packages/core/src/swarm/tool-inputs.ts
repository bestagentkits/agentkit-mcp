import { CONTRACT_LIMITS, type RunTool } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';

// Apart from the calls themselves: the inputs of the run read this while the modules that call tools load.

/** What a caller names. The limits are refinements, which the listing of every session does not carry. */
const named = z.string().refine((name) => name.length > 0 && name.length <= 256, 'At most 256 characters');
export const ConnectedToolsInput = z
  .array(z.object({ connection: named, tool: named }))
  .refine((tools) => tools.length > 0 && tools.length <= CONTRACT_LIMITS.tools, `1 to ${CONTRACT_LIMITS.tools} tools`)
  .refine(
    (tools) => new Set(tools.map(({ connection, tool }) => `${connection}\u0000${tool}`)).size === tools.length,
    'Each tool once',
  );
export type ConnectedToolsInput = z.infer<typeof ConnectedToolsInput>;

/** A tool as the run was approved with it. */
export interface PinnedTool extends RunTool {
  connectionId: string;
  /** The names the person reads. */
  connection: string;
  tool: string;
  fingerprint: string;
}

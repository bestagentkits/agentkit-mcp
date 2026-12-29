import { CONTRACT_LIMITS, type RunTool } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';

// Apart from the calls themselves: the inputs of the run read this while the modules that call tools load.

/** What a caller names. The limits are refinements, which the listing of every session does not carry. */
const named = z.string().refine((name) => name.length > 0 && name.length <= 256, 'At most 256 characters');
export const readToolInputs = (max: number) =>
  z
    .array(z.strictObject({ connection: named, tool: named, grantRef: named.optional() }))
    .refine((tools) => tools.length > 0 && tools.length <= max, `1 to ${max} tools`)
    .refine(
      (tools) => new Set(tools.map(({ connection, tool }) => `${connection}\u0000${tool}`)).size === tools.length,
      'Each tool once',
    );
export const ConnectedToolsInput = readToolInputs(CONTRACT_LIMITS.tools);
export type ConnectedToolsInput = z.infer<typeof ConnectedToolsInput>;

/** A tool as the run was approved with it. */
export interface PinnedTool extends RunTool {
  connectionId: string;
  /** The names the person reads. */
  connection: string;
  tool: string;
  fingerprint: string;
  /** Cloud API Vault. Only the preview carries the reference. A start with it pins its deadline. */
  grantRef?: string;
  grantExpiresAt?: number;
}

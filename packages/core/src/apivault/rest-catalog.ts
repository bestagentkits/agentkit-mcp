import type { UpstreamToolDefinition } from '../catalog/catalog-model.js';
import { toolFingerprint } from '../catalog/fingerprint.js';
import type { ToolRisk } from '../policy/risk.js';
import type { UpstreamCredential } from '../upstream/credential.js';
import { canonicalJson } from './diff.js';
import { API_VAULT_LIMITS, type RestEnvironment, type RestOperation } from './model.js';
import { protocolShape } from './protocols/credential.js';

/**
 * How a REST operation becomes a catalog tool (ADR 0033). The tool is what an agent sees and
 * validates its arguments against; the binding is what the gateway sends and is never shown to a
 * model. Both join the fingerprint (`toolFingerprint`), so any edit of the operation, and any change
 * of where or with which secret it is sent, gives the tool a new fingerprint: the catalog then
 * quarantines it until a manager approves the new one, and every approval bound to the old one can
 * no longer be used.
 */

/**
 * Version of the binding material. Bumping it changes every REST fingerprint, so every operation is
 * quarantined again and every approval bound to an older fingerprint can no longer be used.
 * Version 2 added the credential placement and the timeout.
 */
const BINDING_VERSION = 2;

/**
 * Where the credential an environment sends travels, never its value: its type and the lower-cased
 * names of its headers. A change of either (moving a key to another header, adding headers, turning
 * a bearer token into custom headers) changes every fingerprint it joins. Replacing the value alone
 * does not: that voids every usable approval of the connection instead (ADR 0034), and a call in
 * flight is refused when the value changed after it was checked.
 */
export interface CredentialPlacement {
  type: UpstreamCredential['type'];
  headers: string[];
  /**
   * A protocol credential's non-secret shape (ADR 0044): its token endpoint, login request, signed
   * template and headers. Present only for a `protocol` credential, so no other fingerprint changed.
   */
  protocol?: Record<string, unknown>;
}

/** The placement of `credential`, or null when there is none to read (such an environment cannot send). */
export function credentialPlacement(credential: UpstreamCredential | null): CredentialPlacement | null {
  if (!credential) return null;
  return {
    type: credential.type,
    headers: Object.keys(credential.headers ?? {})
      .map((name) => name.toLowerCase())
      .sort(),
    ...(credential.protocol ? { protocol: protocolShape(credential.protocol) } : {}),
  };
}

/** The structured result every REST tool answers with. */
export const REST_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'integer', description: 'HTTP status code of the upstream answer' },
    headers: { type: 'object', description: 'An allowlisted subset of the response headers' },
    body: {
      description: 'The response body: parsed JSON, text, or null; the projected value when a projection was given',
    },
    bodyOmitted: {
      type: 'string',
      description: 'Why the body is null: `binary`, `empty`, `too_large` (stored as an artifact) or `redacted`',
    },
    artifact: {
      type: 'object',
      description:
        'A binary or oversized body stored as your artifact: its id, size, type, digest, expiry and download target',
    },
    pagination: {
      type: 'object',
      description: 'Pages read, items counted, and the `page` control that reads the next page (`next`, `more`)',
    },
  },
  required: ['status'],
} as const;

/** The JSON Schema of the tool's arguments: each parameter by name, the request body as `body`. */
export function operationInputSchema(operation: RestOperation): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const parameter of operation.parameters) {
    properties[parameter.name] = {
      ...parameter.schema,
      ...(parameter.description !== undefined ? { description: parameter.description } : {}),
    };
    if (parameter.required) required.push(parameter.name);
  }
  if (operation.body) {
    properties.body = {
      ...operation.body.schema,
      ...(operation.body.description !== undefined ? { description: operation.body.description } : {}),
    };
    if (operation.body.required) required.push('body');
  }
  if (operation.graphql) {
    const variables = operation.graphql.variables;
    properties.variables = { ...variables, description: 'GraphQL variables of the stored document' };
    if (Array.isArray(variables.required) && variables.required.length > 0) required.push('variables');
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

/** Annotations a model reads; the stored risk (the owner's declaration) is what policy uses. */
function annotations(risk: ToolRisk): Record<string, unknown> | undefined {
  switch (risk) {
    case 'read':
      return { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
    case 'write':
      return { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    case 'destructive':
      return { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
    default:
      return undefined;
  }
}

/**
 * The description an agent searches and reads: the owner's text, then the method and path template
 * (never the base URL) and the tags, so a search by path or tag finds the operation.
 */
function operationDescription(operation: RestOperation): string {
  const parts = [operation.description ?? operation.title ?? ''];
  parts.push(`${operation.method} ${operation.path}`);
  if (operation.graphql) {
    const name = operation.graphql.operationName;
    parts.push(`GraphQL ${operation.risk === 'read' ? 'query' : 'operation'}${name ? ` ${name}` : ''}.`);
  }
  if (operation.tags.length > 0) parts.push(`Tags: ${operation.tags.join(', ')}.`);
  if (operation.response?.description) parts.push(`Returns: ${operation.response.description}`);
  return parts.filter((part) => part.length > 0).join('\n\n');
}

/** The catalog tool of one operation. */
export function operationTool(operation: RestOperation): UpstreamToolDefinition {
  const hints = annotations(operation.risk);
  return {
    name: operation.name,
    ...(operation.title !== undefined ? { title: operation.title } : {}),
    description: operationDescription(operation),
    inputSchema: operationInputSchema(operation),
    outputSchema: REST_OUTPUT_SCHEMA,
    ...(hints ? { annotations: hints } : {}),
  };
}

/**
 * Everything the gateway sends for one operation in one environment that is not already in the
 * tool: method, path template, where each parameter travels, the body's media type, the target
 * origin and base URL, the environment id and its variables, where the credential goes (query
 * parameter or headers, with the credential's type and header names), the secret reference, the
 * timeout and the declared risk. The environment may be absent (a connection without an active
 * one), which binds to nothing and can never be called.
 */
export function operationBinding(
  operation: RestOperation,
  environment: RestEnvironment | null,
  credential: CredentialPlacement | null,
  /** The device route's binding (ADR 0041), absent for the cloud route. */
  route?: unknown,
): unknown {
  return {
    kind: 'rest',
    v: BINDING_VERSION,
    method: operation.method,
    path: operation.path,
    parameters: operation.parameters.map((parameter) => ({ name: parameter.name, in: parameter.in })),
    body: operation.body ? 'application/json' : null,
    risk: operation.risk,
    timeoutMs: operation.timeoutMs ?? API_VAULT_LIMITS.defaultTimeoutMs,
    // Added only when declared, so they never change the binding of a definition without them.
    // The fingerprint still changed once for every REST tool when collections landed, because the
    // output schema (hashed into it) gained `artifact` and `pagination` (ADR 0034, Rollout).
    ...(Object.keys(operation.headers ?? {}).length > 0 ? { headers: operation.headers } : {}),
    ...(Object.keys(operation.query ?? {}).length > 0 ? { query: operation.query } : {}),
    ...(operation.pagination ? { pagination: operation.pagination } : {}),
    // Added only for a GraphQL operation (ADR 0044): the document and how it is sent.
    ...(operation.graphql
      ? {
          graphql: {
            document: operation.graphql.document,
            operationName: operation.graphql.operationName ?? null,
            persisted: operation.graphql.persisted,
            introspection: operation.graphql.introspection,
          },
        }
      : {}),
    environment: environmentBinding(environment, credential),
    // Only a device-routed connection carries a route, so every cloud fingerprint stayed as it was.
    ...(route !== undefined ? { route } : {}),
  };
}

/** The part of every operation's binding that the environment decides (null without one). */
function environmentBinding(
  environment: Pick<RestEnvironment, 'id' | 'baseUrl' | 'variables' | 'credentialQuery' | 'secretRef'> | null,
  credential: CredentialPlacement | null,
) {
  return environment
    ? {
        id: environment.id,
        origin: new URL(environment.baseUrl).origin,
        baseUrl: environment.baseUrl,
        variables: environment.variables,
        credentialQuery: environment.credentialQuery,
        secretRef: environment.secretRef,
        credential,
      }
    : null;
}

/**
 * Whether an environment write changes what the environment contributes to every operation's
 * fingerprint: its id (another environment activated), origin, base URL, variables, credential
 * query parameter, secret reference or credential placement. A write that leaves all of them as
 * they were (the same values written again, or a credential's value replaced in place) changes no
 * fingerprint, so it keeps the approvals (ADR 0034).
 */
export function environmentBindingChanged(
  before: Pick<RestEnvironment, 'id' | 'baseUrl' | 'variables' | 'credentialQuery' | 'secretRef'> | null,
  beforeCredential: CredentialPlacement | null,
  after: Pick<RestEnvironment, 'id' | 'baseUrl' | 'variables' | 'credentialQuery' | 'secretRef'> | null,
  afterCredential: CredentialPlacement | null,
): boolean {
  return (
    canonicalJson(environmentBinding(before, beforeCredential)) !==
    canonicalJson(environmentBinding(after, afterCredential))
  );
}

/**
 * The fingerprint the catalog stores for `operation` in `environment`, with the credential that
 * environment's secret reference names.
 */
export function operationFingerprint(
  operation: RestOperation,
  environment: RestEnvironment | null,
  credential: CredentialPlacement | null,
  route?: unknown,
): Promise<string> {
  // Exactly what the catalog refresh hashes: the tool, no view link, and the binding.
  return toolFingerprint({
    ...operationTool(operation),
    view: null,
    binding: operationBinding(operation, environment, credential, route),
  });
}

/** The tools and bindings a catalog refresh of a `rest` connection stores. */
export function restCatalog(
  operations: readonly RestOperation[],
  environment: RestEnvironment | null,
  credential: CredentialPlacement | null,
  route?: unknown,
): { tools: UpstreamToolDefinition[]; bindings: Map<string, { binding: unknown; risk: ToolRisk }> } {
  const tools = operations.map(operationTool);
  const bindings = new Map(
    operations.map((operation) => [
      operation.name,
      { binding: operationBinding(operation, environment, credential, route), risk: operation.risk },
    ]),
  );
  return { tools, bindings };
}

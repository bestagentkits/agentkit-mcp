import * as z from 'zod/v4';
import { DECLARED_RISKS, ENVIRONMENT_INVOKE, HTTP_METHODS, PARAMETER_LOCATIONS } from '../../apivault/model.js';
import { ConnectionView, OperationFailure, RefreshSummary } from '../../openapi/schemas.js';

/**
 * Documented response shapes of the API Vault management routes (ADR 0033). The views they describe
 * are `operationView` and `environmentView` in rest-api-vault.ts; the OpenAPI test checks both keep
 * the same fields. Nothing here ever holds a credential value.
 */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');
const JsonSchema = z.record(z.string(), z.unknown()).describe('JSON Schema (scalar types only)');

export const OperationView = z
  .object({
    name: z.string().describe('Tool name of the operation in the catalog'),
    title: z.string().nullable(),
    description: z.string().nullable(),
    tags: z.array(z.string()),
    method: z.enum(HTTP_METHODS),
    path: z.string().describe('Path template under the base URL, with `{param}` placeholders'),
    parameters: z.array(
      z.object({
        name: z.string(),
        in: z.enum(PARAMETER_LOCATIONS),
        required: z.boolean(),
        description: z.string().optional(),
        schema: JsonSchema,
      }),
    ),
    body: z
      .object({ required: z.boolean(), description: z.string().optional(), schema: JsonSchema })
      .nullable()
      .describe('The JSON request body taken from the `body` argument, or null'),
    risk: z
      .enum(DECLARED_RISKS)
      .describe('Declared risk; anything but `read` needs an approval unless a policy allows it'),
    headers: z
      .record(z.string(), z.string())
      .describe(
        'Fixed request headers; values may reference environment variables as {{name}}. A credential header name or a value that looks like a credential is refused: secrets belong in the environment credential',
      ),
    query: z
      .record(z.string(), z.string())
      .describe(
        'Fixed query parameters; values may reference environment variables as {{name}}. A credential parameter name or a value that looks like a credential is refused',
      ),
    pagination: z
      .record(z.string(), z.unknown())
      .nullable()
      .describe('How the API pages (`cursor`, `page`, `offset` or `link` style, with caps), or null'),
    response: z.object({ description: z.string().optional() }).nullable(),
    timeoutMs: z.number().int().nullable(),
  })
  .describe('A stored REST operation: the definition, never a credential');

export const EnvironmentView = z
  .object({
    id: z.string(),
    name: z.string(),
    baseUrl: z.string().describe('Public HTTPS origin plus an optional path prefix'),
    variables: z
      .record(z.string(), z.string())
      .describe(
        'Non-secret values for {placeholders} and {{name}} references in paths, fixed headers and query; a credential name or a value that looks like a credential is refused',
      ),
    credentialQuery: z
      .string()
      .nullable()
      .describe('Query parameter the api_key credential is sent in, or null to send it as a header'),
    secretRef: z
      .string()
      .describe(
        'Which sealed secret this environment sends: `connection:<id>` or its own `environment:<id>`; never its value',
      ),
    hasCredential: z.boolean().describe("Whether the environment's own credential slot holds a credential"),
    invoke: z
      .enum([...ENVIRONMENT_INVOKE, 'allow'])
      .describe(
        "The environment's call policy, from its environment-level policy rules: `inherit` (none), `approve` (Ask: every call waits for a person), `deny` or `allow` (Auto, set through the collection policy route)",
      ),
    active: z.boolean().describe('Exactly one environment per connection is active'),
    authStatus: z
      .enum(['auth_required'])
      .nullable()
      .describe(
        "`auth_required` after the upstream refused this environment's credential (HTTP 401) on a call selected into it while another environment was active; cleared by a later accepted call or a new credential. The connection's status speaks for the active environment",
      ),
    createdAt: timestamp(),
    updatedAt: timestamp(),
  })
  .describe('An environment of a REST connection');

/** The catalog rebuild that follows a change: the connection and its refresh summary or failure. */
const rebuilt = {
  connection: ConnectionView.optional().describe('Present when the change rebuilt the catalog'),
  catalog: RefreshSummary.optional().describe('Present when the rebuild succeeded'),
  error: OperationFailure.optional().describe('Present when the rebuild failed'),
};

export const OperationList = z.object({
  items: z.array(OperationView),
  total: z.number().int(),
  nextOffset: z.number().int().nullable().describe('Offset of the next page, or null on the last page'),
});
export const OperationEnvelope = z.object({ operation: OperationView });
export const OperationsAddResult = z.object({
  added: z.number().int(),
  operations: z.array(OperationView),
  ...rebuilt,
});
export const OperationReplaceResult = z.object({ operation: OperationView, ...rebuilt });
export const EnvironmentList = z.object({
  items: z.array(EnvironmentView),
  total: z.number().int(),
  nextOffset: z.number().int().nullable().describe('Always null: a connection has at most a handful'),
});
export const EnvironmentEnvelope = z.object({ environment: EnvironmentView });
export const EnvironmentChangeResult = z.object({ environment: EnvironmentView, ...rebuilt });

export const CollectionDocument = z
  .object({
    format: z.literal('agentkit.api-collection/v1'),
    name: z.string(),
    authType: z.string().describe("The connection credential's type; never a value"),
    operations: z.array(OperationView),
    environments: z.array(
      EnvironmentView.pick({
        name: true,
        baseUrl: true,
        variables: true,
        credentialQuery: true,
        secretRef: true,
        hasCredential: true,
        invoke: true,
        active: true,
      }),
    ),
  })
  .describe('A secret-free export of a REST connection: definitions and secret references only');

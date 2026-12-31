import * as z from 'zod/v4';
import { BREAKING_CODES } from '../../apivault/diff.js';
import { IMPORT_FORMATS, OMISSION_CODES } from '../../apivault/import/types.js';
import {
  API_VAULT_LIMITS,
  DECLARED_RISKS,
  ENVIRONMENT_INVOKE,
  HTTP_METHODS,
  PARAMETER_LOCATIONS,
} from '../../apivault/model.js';
import { ConnectionView, OperationFailure, RefreshSummary } from '../../openapi/schemas.js';

/**
 * Documented response shapes of the API Vault management routes (ADR 0033). The views they describe
 * are `operationView` and `environmentView` in rest-api-vault.ts; the OpenAPI test checks both keep
 * the same fields. Nothing here ever holds a credential value.
 */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');
const JsonSchema = z.record(z.string(), z.unknown()).describe('JSON Schema (scalar types only)');

export const Omission = z
  .object({
    code: z.enum(OMISSION_CODES),
    at: z.string().describe('Where in the document: a JSON pointer, request or command; never a value'),
    message: z.string(),
  })
  .describe('Something the import or export left out or changed, and why');

export const OperationView = z
  .object({
    protocol: z.literal('graphql').optional().describe('GraphQL documents cannot be edited as REST templates'),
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
      .describe(
        'Declared risk; anything but `read` needs an approval while the account reviews risky actions, unless a policy allows it',
      ),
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
    hasCredential: z
      .boolean()
      .describe("Whether the environment's own credential slot holds a credential for the host it goes to"),
    needsCredential: z
      .boolean()
      .describe(
        'True when the stored credential `secretRef` names was entered for another host, so it is not sent: a person enters one for this host (its own, or `api_credential_request` asks for it)',
      ),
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

/** Which host the person entering a credential was shown, wherever a REST credential is entered (ADR 0034). */
export const ShownBaseUrl = z
  .string()
  .max(API_VAULT_LIMITS.maxBaseUrlChars)
  .optional()
  .describe(
    'The base URL the person was shown. The credential is refused (`version_stale`) when it would be stored for another host by now',
  );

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
        needsCredential: true,
        invoke: true,
        active: true,
      }),
    ),
    omissions: z.array(Omission).describe('Values redacted because they look like a secret'),
  })
  .describe('A secret-free export of a REST connection: definitions and secret references only');

/* Import, export formats and versions (ADR 0035). */

export const ImportedAuth = z
  .object({
    type: z.enum(['bearer', 'basic', 'api_key']),
    in: z.enum(['header', 'query']).optional(),
    name: z.string().optional().describe('The header or query parameter of an api_key credential'),
  })
  .nullable()
  .describe('The credential the API declares: its type and placement, never a value');

const BreakingChange = z.object({
  code: z.enum(BREAKING_CODES),
  at: z.string().describe('A parameter name, `body`, or a schema path below them'),
  operation: z.string().optional(),
  environment: z.string().optional(),
});

export const CollectionDiffView = z
  .object({
    operations: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(
        z.object({
          name: z.string(),
          fields: z.array(z.string()),
          breaking: z.array(BreakingChange.omit({ operation: true, environment: true })),
        }),
      ),
      unchanged: z.number().int(),
    }),
    environments: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(z.object({ name: z.string(), fields: z.array(z.string()) })),
      unchanged: z.number().int(),
    }),
    breaking: z.array(BreakingChange).describe('Every breaking change, with the operation or environment it is in'),
  })
  .describe('What changed between two states of a collection, and which changes break a caller');

export const SnapshotEnvironmentView = z.object({
  name: z.string(),
  baseUrl: z.string(),
  variables: z.record(z.string(), z.string()),
  credentialQuery: z.string().nullable(),
  active: z.boolean(),
  ownCredential: z.boolean().describe('Whether it sends its own credential slot; never the credential'),
});

export const CollectionImportPreview = z
  .object({
    format: z.enum(IMPORT_FORMATS),
    title: z.string().nullable(),
    digest: z.string().describe('Bind the apply to this preview: a changed document or collection refuses it'),
    operations: z.array(OperationView).describe('Operations as they would be stored'),
    environments: z.array(
      z.object({
        name: z.string(),
        baseUrl: z.string().nullable(),
        variables: z.record(z.string(), z.string()),
        credentialQuery: z.string().nullable(),
        auth: ImportedAuth,
        needsCredential: z
          .boolean()
          .describe('Created from this import, it sends nothing until a credential is supplied for it'),
      }),
    ),
    auth: ImportedAuth,
    diff: CollectionDiffView.describe(
      'Against the collection as it stands, read as a resync; removals apply only when named, environments are never removed',
    ),
    conflicts: z.array(
      z.object({
        kind: z.enum(['operation', 'environment']),
        name: z.string(),
        fields: z.array(z.string()),
        breaking: z.array(z.string()).describe('`code:at` of each breaking change a replacement makes'),
      }),
    ),
    omissions: z.array(Omission),
  })
  .describe('A read-only import preview: nothing was written');

export const CollectionImportResult = z.object({
  applied: z.object({
    added: z.array(z.string()),
    replaced: z.array(z.string()),
    renamed: z.array(z.object({ from: z.string(), to: z.string() })),
    removed: z.array(z.string()),
    kept: z.array(z.string()).describe('Conflicts left as stored (`keep`, the default)'),
    unchanged: z.number().int(),
    environments: z.object({ added: z.array(z.string()), updated: z.array(z.string()), kept: z.array(z.string()) }),
    credentialsSet: z.number().int().describe('Environment credentials sealed from the request; never echoed'),
  }),
  omissions: z.array(Omission),
  changed: z.boolean(),
  version: z.number().int().optional().describe('The collection version after the apply'),
  ...rebuilt,
});

const VersionFields = {
  version: z.number().int(),
  createdAt: timestamp(),
  createdBy: z.object({ subject: z.string(), clientId: z.string() }).nullable(),
  reason: z.string().describe('The audit action of the change that made the version'),
  digest: z.string().describe('SHA-256 of the snapshot: equal digests hold equal definitions'),
};

export const VersionSummary = z.object({
  ...VersionFields,
  operations: z.number().int(),
  environments: z.number().int(),
});
export const VersionList = z.object({
  items: z.array(VersionSummary),
  total: z.number().int(),
  nextOffset: z.number().int().nullable(),
});
export const VersionEnvelope = z.object({
  version: z.object({
    ...VersionFields,
    operations: z.array(OperationView),
    environments: z.array(SnapshotEnvironmentView),
  }),
});
export const VersionDiffResult = z.object({
  from: z.number().int().nullable().describe('null when the version is the first one kept'),
  to: z.number().int(),
  diff: CollectionDiffView,
});
export const RollbackResult = z.object({
  restoredFrom: z.number().int(),
  operations: z.object({ added: z.array(z.string()), replaced: z.array(z.string()), removed: z.array(z.string()) }),
  environments: z.object({
    added: z
      .array(z.string())
      .describe('Environments of the version re-created (waiting for a credential if they had one)'),
    kept: z.array(z.string()).describe('Environments that differ from the version and were left as they are'),
    skipped: z
      .array(z.string())
      .describe('Environments that could not be re-created: the connection holds the most allowed'),
  }),
  changed: z.boolean(),
  version: z.number().int(),
  ...rebuilt,
});

export const OpenApiCollectionDocument = z
  .object({
    openapi: z.literal('3.1.0'),
    info: z.object({ title: z.string(), version: z.string() }),
    servers: z.array(z.object({ url: z.string(), description: z.string() })).optional(),
    paths: z.record(z.string(), z.record(z.string(), z.unknown())),
    components: z.record(z.string(), z.unknown()).optional(),
    security: z.array(z.record(z.string(), z.array(z.string()))).optional(),
    'x-agentkit-omissions': z.array(Omission),
  })
  .describe(
    'A REST connection as OpenAPI 3.1; gateway-only details are in x-agentkit-* extensions, which the OpenAPI import reads back',
  );

/** Side effects a change may have, named in a dry run's `effects`. */
export const DRY_RUN_EFFECTS = [
  'connection_created',
  'connection_updated',
  'connection_removed',
  'operations_quarantined',
  'reads_enabled',
  'operations_stale',
  'approvals_voided',
  'credential_sealed',
  'credential_removed',
  'environment_activated',
  'version_recorded',
  'catalog_rebuilt',
  'policy_changed',
  'history_settings_changed',
  'route_changed',
  'device_approved',
  'device_denied',
  'device_revoked',
  'device_removed',
  'webhook_receiver_created',
  'webhook_receiver_deleted',
  'deliveries_deleted',
  'sync_source_added',
  'sync_source_removed',
  'proposal_recorded',
  'proposal_dismissed',
] as const;

export const DryRunResult = z
  .object({
    dryRun: z.literal(true),
    action: z.string().describe('The audit action the change would be recorded under'),
    diff: CollectionDiffView.nullable().describe(
      "The collection's definitions now against what the change would leave; null when it touches no definition",
    ),
    effects: z.array(z.enum(DRY_RUN_EFFECTS)).describe('Side effects the change would have'),
    preview: z.record(z.string(), z.unknown()).describe('The views the change would answer with; never a credential'),
  })
  .describe('What a change would do (`?dryRun=true`, or `dryRun: true` on an MCP management tool); nothing was done');

import type { Omission } from './import/types.js';
import { exportableValue } from './literal-secrets.js';
import { placeholders, type RestEnvironment, type RestOperation, variableRefs } from './model.js';

/**
 * A REST collection as an OpenAPI 3.1 document (ADR 0035): each environment a server (the active
 * one first), each operation a path item with its parameters, JSON body and description, and the
 * gateway-only details carried in `x-agentkit-*` extensions (risk, fixed headers and query values,
 * pagination, timeout) that the OpenAPI import reads back. A `{{variable}}` reference, which
 * OpenAPI cannot express, is written with the active environment's value. A sealed credential is
 * never opened: the security scheme is declared only where its placement is known (a query
 * parameter); otherwise the export says so in `x-agentkit-omissions`. Nothing secret is written:
 * fixed values and variables that look like a credential are `[redacted]`, as in the collection
 * export.
 */

export interface OpenApiExportInput {
  name: string;
  authType: string;
  operations: readonly RestOperation[];
  environments: readonly RestEnvironment[];
  version: number;
}

function exportable(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, exportableValue(name, value)]));
}

export function collectionOpenApi(input: OpenApiExportInput): {
  document: Record<string, unknown>;
  omissions: Omission[];
} {
  const omissions: Omission[] = [];
  const environments = [...input.environments].sort((a, b) => Number(b.active) - Number(a.active));
  const active = environments[0];
  const variables = active ? active.variables : {};
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of input.operations) {
    const at = `operations/${operation.name}`;
    let path = operation.path;
    if (variableRefs(path).length > 0) {
      path = path.replace(/\{\{([^{}]*)\}\}/g, (_match, name: string) =>
        Object.hasOwn(variables, name) ? exportableValue(name, variables[name] as string) : name,
      );
      omissions.push({
        code: 'variable_reference',
        at,
        message: `${at} path references environment variables; written with the active environment's values`,
      });
    }
    const item = paths[path] ?? {};
    const method = operation.method.toLowerCase();
    if (item[method] !== undefined) {
      omissions.push({
        code: 'duplicate_route',
        at,
        message: `${at} shares its method and path with another operation`,
      });
      continue;
    }
    const declared = new Set(placeholders(path));
    const parameters: Record<string, unknown>[] = operation.parameters.map((parameter) => ({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required,
      ...(parameter.description !== undefined ? { description: parameter.description } : {}),
      schema: parameter.schema,
    }));
    // A placeholder filled from an environment variable is a path parameter for OpenAPI.
    for (const name of declared) {
      if (!operation.parameters.some((parameter) => parameter.in === 'path' && parameter.name === name)) {
        parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
        omissions.push({
          code: 'variable_reference',
          at,
          message: `${at} fills {${name}} from the environment; OpenAPI lists it as a path parameter`,
        });
      }
    }
    const extensions: Record<string, unknown> = { 'x-agentkit-risk': operation.risk };
    if (Object.keys(operation.headers).length > 0) extensions['x-agentkit-headers'] = exportable(operation.headers);
    if (Object.keys(operation.query).length > 0) extensions['x-agentkit-query'] = exportable(operation.query);
    if (operation.pagination) extensions['x-agentkit-pagination'] = operation.pagination;
    if (operation.timeoutMs !== undefined) extensions['x-agentkit-timeout-ms'] = operation.timeoutMs;
    if (Object.keys(operation.headers).length > 0 || Object.keys(operation.query).length > 0 || operation.pagination) {
      omissions.push({
        code: 'extension_only',
        at,
        message: `${at} fixed values or pagination are carried in x-agentkit-* extensions, which other tools ignore`,
      });
    }
    item[method] = {
      operationId: operation.name,
      ...(operation.title !== undefined ? { summary: operation.title } : {}),
      ...(operation.description !== undefined ? { description: operation.description } : {}),
      ...(operation.tags.length > 0 ? { tags: operation.tags } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(operation.body
        ? {
            requestBody: {
              required: operation.body.required,
              ...(operation.body.description !== undefined ? { description: operation.body.description } : {}),
              content: { 'application/json': { schema: operation.body.schema } },
            },
          }
        : {}),
      // An empty description when the operation has none, so a round trip adds none.
      responses: { '200': { description: operation.response?.description ?? '' } },
      ...extensions,
    };
    paths[path] = item;
  }

  const servers = environments.map((environment) => ({
    url: environment.baseUrl,
    description: environment.name,
  }));
  const queryPlacement = environments.find((environment) => environment.credentialQuery !== null);
  const sendsCredential =
    input.authType !== 'none' ||
    environments.some((environment) => environment.hasCredential || environment.secretRef.startsWith('environment:'));
  let security: Record<string, unknown> = {};
  if (queryPlacement?.credentialQuery) {
    security = {
      components: {
        securitySchemes: { apiKey: { type: 'apiKey', in: 'query', name: queryPlacement.credentialQuery } },
      },
      security: [{ apiKey: [] }],
    };
  } else if (sendsCredential) {
    omissions.push({
      code: 'credential_placement_unknown',
      at: 'components/securitySchemes',
      message:
        'the collection sends a sealed credential whose header is never read for an export; declare its security scheme by hand',
    });
  }
  const document: Record<string, unknown> = {
    openapi: '3.1.0',
    info: { title: input.name, version: String(Math.max(input.version, 1)) },
    ...(servers.length > 0 ? { servers } : {}),
    paths,
    ...security,
    'x-agentkit-omissions': omissions,
  };
  return { document, omissions };
}

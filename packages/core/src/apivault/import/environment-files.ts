import type { OperationInput } from '../model.js';
import { isSecret } from './shared.js';
import { isRecord } from './structured.js';
import { IMPORT_LIMITS, ImportError, type ImportedCollection, type ImportedEnvironment, Omissions } from './types.js';

/**
 * Environment variable files (dotenv) and the gateway's own collection export
 * (`agentkit.api-collection/v1`), imported back (ADR 0035). Neither ever brings a secret into a
 * definition: a dotenv key that names a credential or a value that looks like one is dropped (it
 * belongs in the environment credential), and an export never held one (its redacted values are
 * listed as omissions).
 */

const BASE_URL_KEY = /^(base_?url|api_?url|api_?base(_?url)?|server_?url|host)$/i;

/** Import a dotenv file as one environment's variables (and base URL, from a `BASE_URL`-like key). */
export function importDotenv(text: string, name = 'default'): ImportedCollection {
  const omissions = new Omissions();
  const variables: Record<string, string> = {};
  let baseUrl: string | undefined;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > IMPORT_LIMITS.maxCollectionItems) {
    throw new ImportError('import_too_large', `The file holds more than ${IMPORT_LIMITS.maxCollectionItems} lines`);
  }
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const at = `line ${index + 1}`;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new ImportError('invalid_import', `The file is not KEY=value lines (${at})`);
    const key = match[1] as string;
    let value = (match[2] as string).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\(["\\])/g, '$1');
    } else value = value.replace(/\s+#.*$/, '');
    if (isSecret(key, value)) {
      omissions.add(
        'secret_dropped',
        at,
        `${at} (${key}) is a secret and was dropped; supply it as the environment credential`,
      );
      continue;
    }
    if (BASE_URL_KEY.test(key) && /^https?:\/\//i.test(value)) {
      baseUrl = value.replace(/\/+$/, '');
      continue;
    }
    variables[key] = value;
  }
  const environment: ImportedEnvironment = { name, ...(baseUrl !== undefined ? { baseUrl } : {}), variables };
  return { format: 'dotenv', operations: [], environments: [environment], auth: null, omissions: omissions.done() };
}

const nullToUndefined = (value: unknown) => (value === null ? undefined : value);

/** Import the gateway's own secret-free export (`agentkit.api-collection/v1`). */
export function importCollection(doc: unknown): ImportedCollection {
  if (!isRecord(doc) || doc.format !== 'agentkit.api-collection/v1') {
    throw new ImportError('invalid_import', 'The document is not an agentkit.api-collection/v1 export');
  }
  const omissions = new Omissions();
  const operations: OperationInput[] = [];
  const rawOperations = Array.isArray(doc.operations) ? doc.operations : [];
  rawOperations.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const at = `#/operations/${index}`;
    const operation: Record<string, unknown> = {};
    for (const key of [
      'name',
      'title',
      'description',
      'tags',
      'method',
      'path',
      'parameters',
      'body',
      'risk',
      'pagination',
      'response',
      'timeoutMs',
    ]) {
      const value = nullToUndefined(raw[key]);
      if (value !== undefined) operation[key] = value;
    }
    for (const kind of ['headers', 'query'] as const) {
      const values = isRecord(raw[kind]) ? raw[kind] : {};
      const kept: Record<string, string> = {};
      for (const [name, value] of Object.entries(values)) {
        if (typeof value !== 'string') continue;
        if (value === '[redacted]') {
          omissions.add('redacted_value', at, `${at}/${kind}/${name} was redacted on export and is not imported`);
          continue;
        }
        if (isSecret(name, value)) {
          omissions.add('secret_dropped', at, `${at}/${kind}/${name} names or holds a credential and was dropped`);
          continue;
        }
        kept[name] = value;
      }
      if (Object.keys(kept).length > 0) operation[kind] = kept;
    }
    operations.push(operation as unknown as OperationInput);
  });
  const environments: ImportedEnvironment[] = [];
  const rawEnvironments = Array.isArray(doc.environments) ? doc.environments : [];
  rawEnvironments.forEach((raw, index) => {
    if (!isRecord(raw) || typeof raw.name !== 'string') return;
    const at = `#/environments/${index}`;
    const variables: Record<string, string> = {};
    for (const [name, value] of Object.entries(isRecord(raw.variables) ? raw.variables : {})) {
      if (typeof value !== 'string') continue;
      if (value === '[redacted]') {
        omissions.add('redacted_value', at, `${at}/variables/${name} was redacted on export and is not imported`);
        continue;
      }
      if (isSecret(name, value)) {
        omissions.add('secret_dropped', at, `${at}/variables/${name} names or holds a credential and was dropped`);
        continue;
      }
      variables[name] = value;
    }
    environments.push({
      name: raw.name,
      ...(typeof raw.baseUrl === 'string' ? { baseUrl: raw.baseUrl } : {}),
      variables,
      ...(typeof raw.credentialQuery === 'string' ? { credentialQuery: raw.credentialQuery } : {}),
    });
  });
  const authType = typeof doc.authType === 'string' ? doc.authType : 'none';
  const queryEnvironment = rawEnvironments.find((raw) => isRecord(raw) && typeof raw.credentialQuery === 'string');
  const auth =
    isRecord(queryEnvironment) && typeof queryEnvironment.credentialQuery === 'string'
      ? ({ type: 'api_key', in: 'query', name: queryEnvironment.credentialQuery } as const)
      : null;
  if (!auth && authType !== 'none') {
    omissions.add(
      'credential_placement_unknown',
      '#/authType',
      'the export names a credential but not its placement; supply the credential when you apply',
    );
  }
  return {
    format: 'collection',
    ...(typeof doc.name === 'string' ? { title: doc.name } : {}),
    operations,
    environments,
    auth,
    omissions: omissions.done(),
  };
}

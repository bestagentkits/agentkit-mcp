import { requestCredentialLabel, typedCredentialBody } from './credential-requests.js';

/**
 * Readers for the API Vault answers (API_VAULT_ENABLED): collections' operations, environments,
 * versions, diffs, dry runs and call history. A gateway without the flag answers 404, and an older
 * one may lack a field, so each answer is checked at run time and anything missing or malformed
 * reads as unknown (or is dropped and counted) instead of being guessed. No reader ever keeps a
 * credential: the gateway never answers one, and these views carry no field that could hold one.
 */

export interface OperationRow {
  name: string;
  method: string;
  path: string;
  risk: string;
  /** The catalog state of the operation's tool: `active`, `quarantined`, `stale` or unknown. */
  state: string;
  /** The fingerprint to approve, when the tool waits for approval. */
  fingerprint: string | null;
  /** Agents may call it: approved as it is now and not switched off. */
  on: boolean;
  summary: string;
}

export interface EnvironmentRow {
  id: string;
  name: string;
  baseUrl: string;
  active: boolean;
  hasCredential: boolean;
  /** Its stored credential was entered for another host, so none is sent. */
  needsCredential: boolean;
  secretRef: string;
  invoke: string;
  credentialQuery: string | null;
  variableNames: string[];
  authRequired: boolean;
}

export interface VersionRow {
  version: number;
  /** The gateway answers epoch milliseconds. */
  createdAt: string | number | null;
  reason: string;
  operations: number | null;
  environments: number | null;
}

export interface DiffView {
  added: string[];
  removed: string[];
  changed: string[];
  environments: { added: string[]; removed: string[]; changed: string[] };
  breaking: string[];
}

export interface DryRunView {
  action: string;
  effects: string[];
  diff: DiffView | null;
}

export interface HistoryRow {
  id: string;
  at: number | null;
  operation: string;
  environment: string | null;
  outcome: string;
  status: number | null;
  durationMs: number | null;
  errorCode: string | null;
}

export interface Page<T> {
  items: T[];
  dropped: number;
  total: number | null;
  nextOffset: number | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const int = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
const names = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .map((entry) => (typeof entry === 'string' ? entry : text(record(entry)?.name)))
        .filter((entry): entry is string => entry !== null)
    : [];

function page<T>(value: unknown, read: (entry: Record<string, unknown>) => T | null): Page<T> {
  const v = record(value);
  const raw = Array.isArray(v?.items) ? (v.items as unknown[]) : [];
  const items: T[] = [];
  for (const entry of raw) {
    const e = record(entry);
    const row = e ? read(e) : null;
    if (row) items.push(row);
  }
  return { items, dropped: raw.length - items.length, total: int(v?.total), nextOffset: int(v?.nextOffset) };
}

/**
 * The operations of a collection, each with the state of its catalog tool (from the connection's
 * tool list) and the fingerprint a person approves.
 */
export function readOperations(operations: unknown, tools: unknown): Page<OperationRow> {
  const catalog = new Map<string, Record<string, unknown>>();
  const listed = record(tools)?.items;
  for (const entry of Array.isArray(listed) ? listed : []) {
    const tool = record(entry);
    const name = text(tool?.name);
    if (tool && name) catalog.set(name, tool);
  }
  return page(operations, (e) => {
    const name = text(e.name);
    const method = text(e.method);
    const path = text(e.path);
    if (!name || !method || !path) return null;
    const tool = catalog.get(name);
    const state = text(tool?.state) ?? 'unknown';
    const fingerprint = text(tool?.fingerprint);
    const approved = text(tool?.approvedFingerprint);
    return {
      name,
      method,
      path,
      risk: text(e.risk) ?? 'unknown',
      state,
      fingerprint: state !== 'stale' && fingerprint && fingerprint !== approved ? fingerprint : null,
      on: state === 'active' && tool?.enabled !== false && !(fingerprint && fingerprint !== approved),
      summary: text(e.description) ?? '',
    };
  });
}

export function readEnvironments(value: unknown): Page<EnvironmentRow> {
  return page(value, (e) => {
    const id = text(e.id);
    const name = text(e.name);
    const baseUrl = text(e.baseUrl);
    if (!id || !name || !baseUrl) return null;
    return {
      id,
      name,
      baseUrl,
      active: e.active === true,
      hasCredential: e.hasCredential === true,
      needsCredential: e.needsCredential === true,
      secretRef: text(e.secretRef) ?? 'unknown',
      invoke: text(e.invoke) ?? 'inherit',
      credentialQuery: text(e.credentialQuery),
      variableNames: Object.keys(record(e.variables) ?? {}),
      authRequired: e.authStatus === 'auth_required',
    };
  });
}

/** What the environments table says of a credential. */
export const credentialLabel = (
  environment: Pick<EnvironmentRow, 'secretRef' | 'hasCredential' | 'needsCredential'>,
) =>
  environment.needsCredential
    ? 'needed for this host'
    : ownsCredential(environment)
      ? environment.hasCredential
        ? 'own, set'
        : 'own, empty'
      : "the collection's";

/** Whether the environment sends its own credential slot (`environment:<id>`), not the collection's. */
export const ownsCredential = (environment: Pick<EnvironmentRow, 'secretRef'>) =>
  environment.secretRef.startsWith('environment:');

export function readVersions(value: unknown): Page<VersionRow> {
  return page(value, (e) => {
    const version = int(e.version);
    if (version === null || version < 1) return null;
    return {
      version,
      createdAt: int(e.createdAt) ?? text(e.createdAt),
      reason: text(e.reason) ?? 'unknown',
      operations: int(e.operations),
      environments: int(e.environments),
    };
  });
}

export function readDiff(value: unknown): DiffView | null {
  const v = record(value);
  if (!v) return null;
  const operations = record(v.operations);
  const environments = record(v.environments);
  if (!operations && !environments) return null;
  const breaking = Array.isArray(v.breaking)
    ? v.breaking
        .map((entry) => {
          const b = record(entry);
          const where = text(b?.operation) ?? text(b?.environment);
          const code = text(b?.code);
          if (!where || !code) return null;
          const at = text(b?.at);
          return `${where}: ${code}${at ? ` (${at})` : ''}`;
        })
        .filter((entry): entry is string => entry !== null)
    : [];
  return {
    added: names(operations?.added),
    removed: names(operations?.removed),
    changed: names(operations?.changed),
    environments: {
      added: names(environments?.added),
      removed: names(environments?.removed),
      changed: names(environments?.changed),
    },
    breaking,
  };
}

/** The diff of `GET .../versions/{version}/diff` (`{diff}`), or of a body that is the diff itself. */
export const readVersionDiff = (value: unknown): DiffView | null => readDiff(record(value)?.diff ?? value);

/** A dry run's answer, or null when the body is not one (an older gateway made the change instead). */
export function readDryRun(value: unknown): DryRunView | null {
  const v = record(value);
  if (!v) return null;
  if (v.dryRun !== true) return null;
  return {
    action: text(v.action) ?? 'unknown',
    effects: Array.isArray(v.effects) ? v.effects.filter((e): e is string => typeof e === 'string') : [],
    diff: v.diff === null ? null : readDiff(v.diff),
  };
}

export function readHistory(value: unknown): Page<HistoryRow> {
  return page(value, (e) => {
    const id = text(e.id);
    if (!id) return null;
    return {
      id,
      at: int(e.at),
      operation: text(e.operation) ?? 'unknown',
      environment: text(e.environment),
      outcome: text(e.outcome) ?? 'unknown',
      status: int(e.status),
      durationMs: int(e.durationMs),
      errorCode: text(e.errorCode),
    };
  });
}

/** What each dry-run effect means, for the preview a person confirms. */
export const EFFECT_TEXT: Record<string, string> = {
  connection_created: 'adds the collection',
  connection_updated: 'changes the collection settings',
  connection_removed: 'deletes the collection with its endpoints, environments and rules',
  operations_quarantined: 'keeps endpoints that need your review off until you turn them on',
  reads_enabled: 'switches on the new read (GET) endpoints straight away',
  operations_stale: 'stops removed endpoints from being used',
  approvals_voided: 'cancels approvals still waiting for this API',
  credential_sealed: 'locks away a key (never shown again)',
  credential_removed: 'removes a stored key; calls then ask for one',
  environment_activated: 'changes which environment calls use',
  version_recorded: 'keeps a version you can go back to',
  catalog_rebuilt: 'updates what your agents see',
  policy_changed: 'changes when calls run, ask first or are blocked',
  history_settings_changed: 'changes what call history keeps',
  webhook_receiver_created: 'adds an inbound webhook receiver',
  webhook_receiver_deleted: 'removes an inbound webhook receiver',
  deliveries_deleted: 'deletes the deliveries it stored',
};

export const effectText = (effect: string) => EFFECT_TEXT[effect] ?? effect;

export const CREDENTIAL_TYPES = ['bearer', 'api_key', 'basic', 'protocol'] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

/** The protocol credential types a gateway with `API_VAULT_PROTOCOLS` accepts (ADR 0044). */
export const PROTOCOL_CREDENTIAL_TYPES = ['oauth2_client_credentials', 'login', 'cookie', 'hmac', 'aws_sigv4'] as const;

export const credentialTypeLabel = (type: CredentialType) =>
  type === 'protocol' ? 'Advanced sign-in (JSON)' : requestCredentialLabel(type);

/**
 * The body that sets an environment's own credential from the form, or the problem with the form.
 * The value is sent once to the route that seals it and is never kept by the page afterwards. A
 * protocol credential is the JSON document the gateway validates; problems never repeat the value.
 */
export function credentialBody(
  type: CredentialType,
  value: string,
  header = 'X-API-Key',
  username = '',
): { body: { credential: Record<string, unknown> } } | { problem: string } {
  if (type !== 'protocol') return typedCredentialBody(type, value, { header, username });
  const secret = value.trim();
  if (secret.length === 0) return { problem: 'Enter the credential value.' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    return { problem: 'Enter the protocol credential as a JSON object.' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { problem: 'Enter the protocol credential as a JSON object.' };
  }
  const kind = (parsed as { type?: unknown }).type;
  if (!PROTOCOL_CREDENTIAL_TYPES.includes(kind as (typeof PROTOCOL_CREDENTIAL_TYPES)[number])) {
    return { problem: `Set "type" to one of ${PROTOCOL_CREDENTIAL_TYPES.join(', ')}.` };
  }
  return { body: { credential: parsed as Record<string, unknown> } };
}

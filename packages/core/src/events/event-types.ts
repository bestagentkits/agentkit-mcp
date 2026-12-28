/**
 * The gateway's business event catalog. Each type is emitted only from a committed state transition
 * (see ADR 0015) and carries identifiers and types, never arguments, results, credentials or PII.
 * These are business events delivered to webhooks; they are unrelated to the MCP
 * `notifications/*_list_changed` catalog signals.
 */

/** Version of the envelope and of every payload shape below; bumped only for a breaking change. */
export const EVENT_SCHEMA_VERSION = 1;

/** Most tools one `mcp.tool.schema_changed` event names; `changedCount` keeps the full number. */
export const MAX_TOOLS_PER_SCHEMA_EVENT = 50;

export interface EventTypeDefinition {
  version: number;
  description: string;
  /** Payload field names, for the public catalog. */
  dataFields: readonly string[];
  /**
   * SQL boolean over the outbox row `e`: the event's subject is still visible to its owner. Checked
   * again at delivery time; a delivery whose subject is gone is cancelled as `access_revoked`.
   */
  subjectVisibleSql: string;
}

const RUN_VISIBLE_SQL = `CASE json_extract(e.data, '$.kind')
  WHEN 'workflow' THEN EXISTS (SELECT 1 FROM gateway_workflow_runs r WHERE r.owner = e.owner AND r.id = json_extract(e.data, '$.runId'))
  ELSE EXISTS (SELECT 1 FROM swarm_runs r WHERE r.owner = e.owner AND r.id = json_extract(e.data, '$.runId')) END`;

export const EVENT_TYPES = {
  'approval.required': {
    version: EVENT_SCHEMA_VERSION,
    description: 'A tool call is waiting for a human approval (a pending approval was stored)',
    dataFields: ['approvalId', 'connectionId', 'toolName', 'expiresAt'],
    subjectVisibleSql:
      "EXISTS (SELECT 1 FROM approvals a WHERE a.owner = e.owner AND a.id = json_extract(e.data, '$.approvalId'))",
  },
  'mcp.tool.schema_changed': {
    version: EVENT_SCHEMA_VERSION,
    description:
      'Existing upstream tools have new definitions: a catalog refresh stored them (each is quarantined until its owner approves the new fingerprint), or the owner switched a tool to a newer compatible one. A tool that a refresh keeps running on its approved definition is not reported',
    dataFields: ['connectionId', 'tools', 'changedCount'],
    subjectVisibleSql:
      "EXISTS (SELECT 1 FROM upstream_connections c WHERE c.owner = e.owner AND c.id = json_extract(e.data, '$.connectionId'))",
  },
  'mcp.server.disconnected': {
    version: EVENT_SCHEMA_VERSION,
    description:
      'An upstream connection that was connected failed: it now needs a new sign-in (`auth_required`) or reports an error',
    dataFields: ['connectionId', 'status', 'errorCode'],
    subjectVisibleSql:
      "EXISTS (SELECT 1 FROM upstream_connections c WHERE c.owner = e.owner AND c.id = json_extract(e.data, '$.connectionId'))",
  },
  'attention.incident.opened': {
    version: EVENT_SCHEMA_VERSION,
    description:
      'An Attention Inbox incident opened or re-opened when its owner read the inbox or the health snapshot (only for rules with notification on; never for event delivery failures)',
    dataFields: ['incidentId', 'rule', 'severity', 'resourceType', 'resourceId', 'reopenCount'],
    subjectVisibleSql:
      "EXISTS (SELECT 1 FROM attention_incidents i WHERE i.owner = e.owner AND i.id = json_extract(e.data, '$.incidentId'))",
  },
  'run.finished': {
    version: EVENT_SCHEMA_VERSION,
    description: 'A saved workflow run or a Swarm run ended, whether it worked or not',
    dataFields: ['kind', 'runId', 'workflowId', 'status', 'errorCode'],
    subjectVisibleSql: RUN_VISIBLE_SQL,
  },
  'run.stuck': {
    version: EVENT_SCHEMA_VERSION,
    description:
      'A saved workflow run, a Swarm run or one issue or task of it cannot go on without a person: it waits for an approval, or reached its spending limit',
    dataFields: ['kind', 'runId', 'workflowId', 'reason', 'task'],
    subjectVisibleSql: RUN_VISIBLE_SQL,
  },
} as const satisfies Record<string, EventTypeDefinition>;

export type EventType = keyof typeof EVENT_TYPES;

export const EVENT_TYPE_NAMES = Object.keys(EVENT_TYPES) as [EventType, ...EventType[]];

export interface ApprovalRequiredData {
  approvalId: string;
  connectionId: string;
  toolName: string;
  /** ISO 8601 time the approval expires. */
  expiresAt: string;
}

export interface ToolSchemaChangedData {
  connectionId: string;
  /** At most {@link MAX_TOOLS_PER_SCHEMA_EVENT} tools, by name. */
  tools: { name: string; fingerprint: string }[];
  changedCount: number;
}

export interface ServerDisconnectedData {
  connectionId: string;
  /** The status the connection moved to. */
  status: 'auth_required' | 'error';
  /** The gateway's own failure code (for example `auth_required`, `timeout`), never upstream text. */
  errorCode: string;
}

export interface AttentionIncidentOpenedData {
  incidentId: string;
  rule: string;
  severity: string;
  resourceType: string;
  resourceId: string;
  /** 0 for a new incident; how often it re-opened otherwise. */
  reopenCount: number;
}

interface RunRef {
  kind: 'workflow' | 'swarm';
  runId: string;
  /** Null for a Swarm run. */
  workflowId: string | null;
}

export interface RunFinishedData extends RunRef {
  /** `completed` or `failed`; a Swarm run can also end `partial`, `cancelled` or `expired`. */
  status: string;
  /** The gateway's own code of what went wrong, never text of the run. */
  errorCode: string | null;
}

export interface RunStuckData extends RunRef {
  reason: 'approval' | 'budget';
  /** Only in a Swarm run with several issues or tasks: the number of the one that waits, never its title. */
  task?: string;
}

/** The public catalog `GET /api/v1/events/types` answers with. */
export function eventCatalog() {
  return EVENT_TYPE_NAMES.map((type) => ({
    type,
    version: EVENT_TYPES[type].version,
    description: EVENT_TYPES[type].description,
    dataFields: [...EVENT_TYPES[type].dataFields],
  }));
}

/**
 * A stable event id derived from the fact itself, so committing the same fact twice (a retried
 * batch, two runtimes racing) yields the same id and the outbox keeps one row.
 */
export async function deriveEventId(type: EventType, owner: string, ...parts: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([type, owner, ...parts]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `evt_${Array.from(hash.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

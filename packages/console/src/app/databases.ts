import type { ConnectionView, ToolDetail } from '@agentkit-mcp/core/console-api';
import type { DatabaseDetails } from './api.js';
import { href } from './router.js';

/** The views the Advanced part of a database page holds. */
export const ADVANCED = { schema: 'Schema', permissions: 'Permissions', activity: 'Activity & traces' } as const;

export type Advanced = keyof typeof ADVANCED;
/** What a database link opens: the tools (the default), trying one of them, or an Advanced view. */
export type Section = 'connections' | 'tools' | 'playground' | Advanced;

const SECTIONS: readonly string[] = ['connections', 'tools', 'playground', ...Object.keys(ADVANCED)];

export function databaseSection(value: string | null): Section {
  return value && SECTIONS.includes(value) ? (value as Section) : 'connections';
}

export const isAdvanced = (section: Section): section is Advanced => Object.hasOwn(ADVANCED, section);

export function databaseLink(database?: string, tab: Section = 'connections', tool?: string) {
  return href('/databases', { database, tab, tool });
}

/** Direct connections must never be treated as a writable HTTP credential. */
export function isManaged(connection: Pick<ConnectionView, 'url' | 'kind'>) {
  return connection.kind === 'database' && connection.url === 'https://managed-database.invalid/mcp';
}

export function engineLabel(engine: string | undefined) {
  switch (engine) {
    case 'postgres':
      return 'PostgreSQL';
    case 'mysql':
      return 'MySQL';
    case 'mongodb':
      return 'MongoDB';
    case 'sqlite':
      return 'SQLite';
    case 'supabase':
      return 'Supabase';
    case 'd1':
      return 'Cloudflare D1';
    default:
      return 'Database';
  }
}

/** Do not silently switch the target of a saved link after removal or revocation. */
export function databaseSelection(items: ConnectionView[], id: string | null) {
  return items.find((item) => item.kind === 'database' && (id === null || item.id === id));
}

export function canRun(tool: ToolDetail) {
  return (
    tool.enabled &&
    tool.state === 'active' &&
    !tool.hold &&
    tool.approvedFingerprint === tool.fingerprint &&
    tool.risk === 'read'
  );
}

export function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Labels arrive from an untrusted server. Always render them as text. */
export function schemaFields(schema: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(objectOf(objectOf(schema).properties)).map(([name, field]) => {
      const type = objectOf(field).type;
      return [name, typeof type === 'string' ? type : strings(type).join(' / ') || 'value'];
    }),
  );
}

export function projectedFields(tool: ToolDetail): Record<string, string> {
  return schemaFields(objectOf(objectOf(tool.outputSchema?.properties).rows).items);
}

export type DbObject = NonNullable<DatabaseDetails['objects']>[number];

export function namedObjects(tools: ToolDetail[]): string[] {
  return [
    ...new Set(
      tools
        .filter((tool) => tool.name.startsWith('db_'))
        .flatMap((tool) => strings(objectOf(objectOf(tool.inputSchema.properties).object).enum)),
    ),
  ];
}

export function namedTypes(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(objectOf(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

export function operationNameValid(value: string) {
  return (
    /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value) &&
    !value.startsWith('db_') &&
    !Object.hasOwn(Object.prototype, value) &&
    value !== 'prototype'
  );
}

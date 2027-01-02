import type { ToolDetail } from '@agentkit-mcp/core/console-api';
import type { ApiResult, ConsoleClient, DatabaseDetails } from './api.js';
import { policiesFor } from './exposure.js';

/** What agents may do with a database: look, change the picked tables, or anything the login can. */
export type Level = 'read' | 'write' | 'full';

const WRITE_TOOLS = ['db_insert', 'db_update', 'db_delete', 'db_execute'];
export const writeTools = (tools: readonly string[]) => tools.filter((tool) => WRITE_TOOLS.includes(tool));

export function accessOf(tools: readonly string[]): Level {
  if (tools.includes('db_query') || tools.includes('db_execute')) return 'full';
  return tools.includes('db_insert') ? 'write' : 'read';
}

/** The levels a saved connection can move to, by the same limits the gateway applies. */
export function levelsOf({ engine, tenantField, allTables, tools = [] }: DatabaseDetails): Level[] {
  const structured = allTables || tools.includes('db_select') || tools.includes('db_find');
  const levels: Level[] = ['read'];
  if (engine !== 'sqlite' && structured) levels.unshift('write');
  if (!tenantField) levels.unshift('full');
  return levels;
}

export function levelText(level: Level, engine: string | undefined) {
  const noun = engine === 'mongodb' ? 'collections' : 'tables';
  if (level === 'read') return { title: 'Read only', detail: 'Look up data. Nothing can change.' };
  if (level === 'write')
    return {
      title: `Read and change the ${noun} I pick`,
      detail: `Add, change and delete data in the shared ${noun}.`,
    };
  return engine === 'sqlite'
    ? { title: 'Every table, with their own queries', detail: 'Read every table. Nothing can change.' }
    : {
        title: 'Full access',
        detail: `Read, add, change and delete data, change or remove ${noun}, and write their own queries, over every one of the ${noun}.`,
      };
}

export const FULL_WARNING =
  'Full access reads every column this login can, including password and token columns, and can change or delete whole tables.';

/** Whether a rule of the owner already asks before each of these tools. */
export function asksBefore(
  policies: Parameters<typeof policiesFor>[0],
  connectionId: string,
  tools: readonly string[],
): boolean {
  return (
    tools.length > 0 &&
    tools.every((tool) =>
      policiesFor(policies, connectionId, tool).some((rule) => rule.action === 'invoke' && rule.effect === 'approve'),
    )
  );
}

/** Adds "ask first" rules for the tools that change data. False when one could not be added. */
export async function askFirst(client: ConsoleClient, connectionId: string, tools: readonly string[]) {
  for (const tool of writeTools(tools)) {
    const result = await client.post('POST /permissions/tighten', {}, { connectionId, tool, mode: 'ask' });
    if (!result.ok) return false;
  }
  return true;
}

export type TurnedOn = 'on' | 'off' | 'empty' | 'unasked';

/**
 * Turns on the tools the owner just chose. Asking is set up first: when it cannot be, the tools that
 * change data stay off instead of running without the question.
 */
export async function turnOn(
  client: ConsoleClient,
  id: string,
  { ask, only }: { ask: boolean; only?: readonly string[] },
): Promise<TurnedOn> {
  const listed = await client.get('GET /connections/{id}/tools', { id }, { limit: 100 });
  if (!listed.ok) return 'off';
  // An empty catalog means the refresh after saving failed; there is nothing to approve yet.
  if (!listed.data.items.length) return 'empty';
  const wanted = (name: string) => !only || only.includes(name);
  const names = listed.data.items.map((tool) => tool.name).filter(wanted);
  const asked = !ask || (await askFirst(client, id, names));
  // A tool the gateway should list by now and does not is still off.
  let allOn = !only || only.every((name) => listed.data.items.some((tool) => tool.name === name));
  for (const { name, fingerprint, state } of listed.data.items) {
    if (state !== 'quarantined' || !wanted(name) || (!asked && writeTools([name]).length)) continue;
    const approved = await client.patch(
      'PATCH /connections/{id}/tools/{name}',
      { id, name },
      { approve: true, fingerprint },
    );
    allOn &&= approved.ok;
  }
  if (!asked) return 'unasked';
  return allOn ? 'on' : 'off';
}

const isApproved = (tool: ToolDetail) => tool.state === 'active' && tool.approvedFingerprint === tool.fingerprint;

/**
 * Moves a saved connection to another level. The gateway holds every tool after the change, so the
 * ones that were on and the ones the new level adds are turned on again.
 */
export async function changeAccess(
  client: ConsoleClient,
  id: string,
  change: { revision: string; access: Level; ask: boolean; before: readonly string[] },
): Promise<ApiResult<TurnedOn>> {
  const { revision, access, ask, before } = change;
  const listed = await client.get('GET /connections/{id}/tools', { id }, { limit: 100 });
  if (!listed.ok) return listed;
  const approved = listed.data.items.filter(isApproved).map((tool) => tool.name);
  const saved = await client.post('POST /databases/{id}/access', { id }, { revision, access });
  if (!saved.ok) return saved;
  const detail = await client.get('GET /databases/{id}', { id });
  // Saved, but what to turn on is unknown: everything stays held for the owner to approve.
  if (!detail.ok) return { ok: true, data: 'off', status: saved.status, receivedAt: saved.receivedAt };
  const only = (detail.data.tools ?? []).filter((name) => approved.includes(name) || !before.includes(name));
  const data = await turnOn(client, id, { ask, only });
  return { ok: true, data, status: saved.status, receivedAt: saved.receivedAt };
}

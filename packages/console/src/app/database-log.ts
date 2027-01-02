import type { DatabaseCall } from './api.js';
import { codeLabel, type Tone } from './format.js';

/** A stored call as a person reads it: the statement first, then whatever else was sent. */
export function statementText(statement: Record<string, unknown> | null): string {
  if (!statement) return '';
  const { sql, ...rest } = statement;
  const lines = typeof sql === 'string' ? [sql] : [];
  const other = typeof sql === 'string' ? rest : statement;
  for (const [key, value] of Object.entries(other)) {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    lines.push(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
  return lines.join('\n');
}

export function callOutcome(outcome: string): { tone: Tone; text: string } {
  if (outcome === 'success') return { tone: 'ok', text: 'Done' };
  if (outcome === 'sent') return { tone: 'unknown', text: 'Waiting for an answer' };
  if (outcome === 'no_answer') return { tone: 'warn', text: 'No answer: it may or may not have run' };
  return { tone: 'error', text: codeLabel(outcome) };
}

export function rowsText({ rows, tool }: Pick<DatabaseCall, 'rows' | 'tool'>): string {
  if (rows === null) return '';
  const changes = ['db_insert', 'db_update', 'db_delete', 'db_execute'].includes(tool);
  return `${rows} ${rows === 1 ? 'row' : 'rows'}${changes ? ' changed' : ''}`;
}

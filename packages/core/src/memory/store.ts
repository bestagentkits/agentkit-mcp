/** The rows behind an owner's memory (migration 0097). Every statement names the owner. */
import type { SqlDatabase } from '../store/sql.js';
import { MAX_MEMORY_FACTS, MAX_SAVED_SKILLS } from './model.js';

export interface MemoryFact {
  id: string;
  text: string;
  /** The OAuth client that saved it. */
  client: string;
  savedAt: number;
}

interface FactRow {
  id: string;
  text: string;
  client_id: string;
  created_at: number;
}

const factOf = (row: FactRow): MemoryFact => ({
  id: row.id,
  text: row.text,
  client: row.client_id,
  savedAt: Number(row.created_at),
});

const FACT_COLUMNS = 'id, text, client_id, created_at';

/** The owner's facts, newest first; never more than the cap. */
export async function listFacts(db: SqlDatabase, owner: string): Promise<MemoryFact[]> {
  const { results } = await db
    .prepare(`SELECT ${FACT_COLUMNS} FROM memory_facts WHERE owner = ? ORDER BY created_at DESC, id LIMIT ?`)
    .bind(owner, MAX_MEMORY_FACTS)
    .all<FactRow>();
  return results.map(factOf);
}

export async function findFactByText(db: SqlDatabase, owner: string, text: string): Promise<MemoryFact | null> {
  const row = await db
    .prepare(`SELECT ${FACT_COLUMNS} FROM memory_facts WHERE owner = ? AND text = ?`)
    .bind(owner, text)
    .first<FactRow>();
  return row ? factOf(row) : null;
}

/** Insert in one statement that also holds the cap; false when the text is stored already or memory is full. */
export async function insertFact(db: SqlDatabase, owner: string, fact: MemoryFact): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO memory_facts (owner, id, text, client_id, created_at) SELECT ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM memory_facts WHERE owner = ?) < ?
       ON CONFLICT (owner, text) DO NOTHING`,
    )
    .bind(owner, fact.id, fact.text, fact.client, fact.savedAt, owner, MAX_MEMORY_FACTS)
    .run();
  return result.meta.changes === 1;
}

export async function deleteFact(db: SqlDatabase, owner: string, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM memory_facts WHERE owner = ? AND id = ?').bind(owner, id).run();
  return result.meta.changes === 1;
}

/** One version of a saved skill: what it says, who saved it and when. */
export interface SkillText {
  description: string;
  instructions: string;
  client: string;
  savedAt: number;
}

export interface SavedSkill {
  name: string;
  /** The version agents are served, or null while the first one waits for the owner. */
  active: SkillText | null;
  /** A version waiting for the owner, or null. */
  waiting: SkillText | null;
  revision: number;
}

interface SkillRow {
  name: string;
  description: string | null;
  instructions: string | null;
  client_id: string | null;
  saved_at: number | null;
  pending_description: string | null;
  pending_instructions: string | null;
  pending_client_id: string | null;
  pending_at: number | null;
  revision: number;
}

const textOf = (
  description: string | null,
  instructions: string | null,
  client: string | null,
  savedAt: number | null,
): SkillText | null =>
  instructions === null
    ? null
    : { description: description ?? '', instructions, client: client ?? '', savedAt: Number(savedAt) };

const skillOf = (row: SkillRow): SavedSkill => ({
  name: row.name,
  active: textOf(row.description, row.instructions, row.client_id, row.saved_at),
  waiting: textOf(row.pending_description, row.pending_instructions, row.pending_client_id, row.pending_at),
  revision: Number(row.revision),
});

const SKILL_COLUMNS =
  'name, description, instructions, client_id, saved_at, pending_description, pending_instructions, pending_client_id, pending_at, revision';

export async function listSavedSkills(db: SqlDatabase, owner: string): Promise<SavedSkill[]> {
  const { results } = await db
    .prepare(`SELECT ${SKILL_COLUMNS} FROM memory_skills WHERE owner = ? ORDER BY name LIMIT ?`)
    .bind(owner, MAX_SAVED_SKILLS)
    .all<SkillRow>();
  return results.map(skillOf);
}

export async function findSavedSkill(db: SqlDatabase, owner: string, name: string): Promise<SavedSkill | null> {
  const row = await db
    .prepare(`SELECT ${SKILL_COLUMNS} FROM memory_skills WHERE owner = ? AND name = ?`)
    .bind(owner, name)
    .first<SkillRow>();
  return row ? skillOf(row) : null;
}

const values = (text: SkillText | null) =>
  text ? [text.description, text.instructions, text.client, text.savedAt] : [null, null, null, null];

/** Insert in one statement that also holds the cap; false when the name is taken or the library is full. */
export async function insertSavedSkill(
  db: SqlDatabase,
  owner: string,
  skill: Omit<SavedSkill, 'revision'>,
  at: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO memory_skills (owner, ${SKILL_COLUMNS}, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?
       WHERE (SELECT COUNT(*) FROM memory_skills WHERE owner = ?) < ?
       ON CONFLICT (owner, name) DO NOTHING`,
    )
    .bind(owner, skill.name, ...values(skill.active), ...values(skill.waiting), at, owner, MAX_SAVED_SKILLS)
    .run();
  return result.meta.changes === 1;
}

/** Replace both versions only if the row is still at `revision`. */
export async function updateSavedSkill(
  db: SqlDatabase,
  owner: string,
  next: SavedSkill,
  revision: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE memory_skills SET description = ?, instructions = ?, client_id = ?, saved_at = ?,
         pending_description = ?, pending_instructions = ?, pending_client_id = ?, pending_at = ?, revision = revision + 1
       WHERE owner = ? AND name = ? AND revision = ?`,
    )
    .bind(...values(next.active), ...values(next.waiting), owner, next.name, revision)
    .run();
  return result.meta.changes === 1;
}

export async function deleteSavedSkill(
  db: SqlDatabase,
  owner: string,
  name: string,
  revision: number,
): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM memory_skills WHERE owner = ? AND name = ? AND revision = ?')
    .bind(owner, name, revision)
    .run();
  return result.meta.changes === 1;
}

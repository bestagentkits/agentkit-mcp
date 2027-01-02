/**
 * The changes and reads behind the memory tools and the management API. Who may call each is the
 * caller's check; every operation here acts on the principal's own rows and audits what it changed,
 * by id or name, never with the stored text.
 */
import type { AuditSink } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { builtinSkillFiles } from '../skills/builtin-skills.js';
import type { SqlDatabase } from '../store/sql.js';
import {
  cleanBlock,
  cleanLine,
  DEFAULT_RECALL_LIMIT,
  fold,
  MAX_FACT_LENGTH,
  MAX_MEMORY_FACTS,
  MAX_SAVED_SKILLS,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_INSTRUCTIONS_LENGTH,
  MemoryError,
  needsReview,
  refuseSecret,
  skillName,
} from './model.js';
import {
  deleteFact,
  deleteSavedSkill,
  findFactByText,
  findSavedSkill,
  insertFact,
  insertSavedSkill,
  listFacts,
  type MemoryFact,
  type SavedSkill,
  type SkillText,
  updateSavedSkill,
} from './store.js';

export interface MemoryDeps {
  db: SqlDatabase;
  audit: AuditSink;
  now: () => number;
}

export const FACT_ACTIONS = {
  remember: 'gateway.memory.remember',
  recall: 'gateway.memory.recall',
  forget: 'gateway.memory.forget',
} as const;
/** Under `gateway.skill.`, so saved skills count as library changes in usage views. */
export const SKILL_ACTIONS = {
  save: 'gateway.skill.save',
  approve: 'gateway.skill.approve',
  remove: 'gateway.skill.delete',
  discard: 'gateway.skill.discard',
} as const;

/** Names of the skills the gateway itself ships, with every module on: a saved skill never takes one. */
export const BUILTIN_SKILL_NAMES = new Set(
  Object.keys(builtinSkillFiles({ swarmEnabled: true, enabledModules: ['gateway', 'ssh'] })).map((path) =>
    path.slice(0, path.indexOf('/')),
  ),
);

function bounded(value: string, what: string, max: number): string {
  if (!value) throw new MemoryError('invalid_request', `The ${what} is empty`, 400);
  if (value.length > max) {
    throw new MemoryError(
      'invalid_request',
      `The ${what} is ${value.length} characters; the limit is ${max}`,
      400,
      'Shorten it, or save it as several shorter entries.',
    );
  }
  return value;
}

/** Store one fact. The same text again changes nothing and answers the stored entry. */
export async function remember(
  deps: MemoryDeps,
  principal: Principal,
  input: string,
): Promise<{ fact: MemoryFact; saved: boolean }> {
  const text = bounded(cleanLine(input), 'fact', MAX_FACT_LENGTH);
  refuseSecret(text);
  const owner = principal.subject;
  const fact = { id: crypto.randomUUID(), text, client: principal.clientId, savedAt: deps.now() };
  if (await insertFact(deps.db, owner, fact)) {
    await deps.audit.record(principal, { action: FACT_ACTIONS.remember, outcome: 'success', target: fact.id });
    return { fact, saved: true };
  }
  const existing = await findFactByText(deps.db, owner, text);
  if (existing) return { fact: existing, saved: false };
  throw new MemoryError(
    'limit_reached',
    `Memory holds at most ${MAX_MEMORY_FACTS} facts`,
    409,
    'Forget facts that are out of date (memory: recall, then forget), then save this one.',
  );
}

/**
 * The owner's facts matching `query`, best match first and then newest; all of them, newest first,
 * without a query. Matching ignores case and diacritics.
 */
export async function recall(
  db: SqlDatabase,
  owner: string,
  query: string | undefined,
  limit = DEFAULT_RECALL_LIMIT,
): Promise<{ facts: MemoryFact[]; matched: number; total: number }> {
  const all = await listFacts(db, owner);
  const terms = [...new Set(fold(query ?? '').split(/[^\p{L}\p{N}]+/u))].filter((term) => term.length > 1);
  const matches =
    terms.length === 0
      ? all
      : all
          .map((fact) => {
            const text = fold(fact.text);
            return { fact, score: terms.filter((term) => text.includes(term)).length };
          })
          .filter((entry) => entry.score > 0)
          // The sort is stable, so equal scores stay newest first.
          .sort((a, b) => b.score - a.score)
          .map((entry) => entry.fact);
  return { facts: matches.slice(0, limit), matched: matches.length, total: all.length };
}

export async function forget(deps: MemoryDeps, principal: Principal, id: string): Promise<void> {
  if (!(await deleteFact(deps.db, principal.subject, id))) {
    throw new MemoryError(
      'not_found',
      'No remembered fact has this id',
      404,
      'Find the id with the recall action of memory.',
    );
  }
  await deps.audit.record(principal, { action: FACT_ACTIONS.forget, outcome: 'success', target: id });
}

export interface SaveSkillInput {
  name: string;
  description: string;
  instructions: string;
}

export interface SaveSkillResult {
  name: string;
  /** `usable`: agents are served this version. `waiting`: the owner has to approve it first. */
  status: 'usable' | 'waiting';
  /** Whether an earlier version is served while the new one waits. */
  earlierVersionInUse: boolean;
  changed: boolean;
}

const sameText = (a: SkillText | null, b: SkillText) =>
  a !== null && a.description === b.description && a.instructions === b.instructions;

const changedMeanwhile = () =>
  new MemoryError('conflict', 'The skill changed while this request ran; read it again and retry', 409);

/**
 * Save a way of working. With `automatic` it is served at once, unless its text reads like an attempt
 * to lift rules; otherwise it waits for the owner, while any version already approved stays in use.
 */
export async function saveSkill(
  deps: MemoryDeps,
  principal: Principal,
  input: SaveSkillInput,
  automatic: boolean,
): Promise<SaveSkillResult> {
  const name = skillName(input.name);
  if (!name) throw new MemoryError('invalid_request', 'The name needs at least one letter or digit', 400);
  const description = bounded(cleanLine(input.description), 'description', MAX_SKILL_DESCRIPTION_LENGTH);
  const instructions = bounded(cleanBlock(input.instructions), 'instructions', MAX_SKILL_INSTRUCTIONS_LENGTH);
  refuseSecret(input.name, description, instructions);
  if (BUILTIN_SKILL_NAMES.has(name)) {
    throw new MemoryError('conflict', `"${name}" is the name of a built-in skill`, 409, 'Save it under another name.');
  }

  const owner = principal.subject;
  const text: SkillText = { description, instructions, client: principal.clientId, savedAt: deps.now() };
  const existing = await findSavedSkill(deps.db, owner, name);
  const usable = (changed: boolean): SaveSkillResult => ({
    name,
    status: 'usable',
    earlierVersionInUse: false,
    changed,
  });
  if (existing && sameText(existing.active, text) && !existing.waiting) return usable(false);
  const serve = automatic && !needsReview(description, instructions);
  const active = serve ? text : (existing?.active ?? null);
  // Saving the version in use again withdraws whatever waited.
  const waiting = serve || sameText(active, text) ? null : text;
  const result: SaveSkillResult = waiting
    ? { name, status: 'waiting', earlierVersionInUse: active !== null, changed: true }
    : usable(true);
  if (existing && waiting && sameText(existing.waiting, text)) return { ...result, changed: false };

  if (existing) {
    const next = { name, active, waiting, revision: existing.revision };
    if (!(await updateSavedSkill(deps.db, owner, next, existing.revision))) throw changedMeanwhile();
  } else if (!(await insertSavedSkill(deps.db, owner, { name, active, waiting }, deps.now()))) {
    if (await findSavedSkill(deps.db, owner, name)) throw changedMeanwhile();
    throw new MemoryError(
      'limit_reached',
      `At most ${MAX_SAVED_SKILLS} skills can be saved from chat`,
      409,
      'Ask the owner to delete one they no longer use (console, Memory), or save over an existing name.',
    );
  }
  await deps.audit.record(principal, {
    action: SKILL_ACTIONS.save,
    outcome: 'success',
    target: name,
    detail: { status: result.status },
  });
  return result;
}

async function current(deps: MemoryDeps, owner: string, name: string, revision?: number): Promise<SavedSkill> {
  const skill = await findSavedSkill(deps.db, owner, name);
  if (!skill) throw new MemoryError('not_found', 'No saved skill has this name', 404);
  if (revision !== undefined && skill.revision !== revision) throw changedMeanwhile();
  return skill;
}

/** Start serving the waiting version the owner reviewed (`revision`), from another client than its author. */
export async function approveSkill(
  deps: MemoryDeps,
  principal: Principal,
  name: string,
  revision: number,
): Promise<SavedSkill> {
  const owner = principal.subject;
  if (principal.kind !== 'user') {
    throw new MemoryError('principal_not_allowed', 'Only the owner, signed in directly, approves a skill', 403);
  }
  const skill = await current(deps, owner, name, revision);
  if (!skill.waiting) throw new MemoryError('conflict', 'No version of this skill waits for approval', 409);
  if (skill.waiting.client === principal.clientId) {
    throw new MemoryError('self_approval', 'The client that wrote this version cannot approve it', 403);
  }
  const next = { ...skill, active: skill.waiting, waiting: null };
  if (!(await updateSavedSkill(deps.db, owner, next, revision))) throw changedMeanwhile();
  await deps.audit.record(principal, { action: SKILL_ACTIONS.approve, outcome: 'success', target: name });
  return { ...next, revision: revision + 1 };
}

/**
 * Delete a saved skill, or with `waitingOnly` only the version that waits for approval. `title` is the
 * saved name or any title that gives it; answers the saved name.
 */
export async function removeSkill(
  deps: MemoryDeps,
  principal: Principal,
  title: string,
  options: { revision?: number | undefined; waitingOnly?: boolean } = {},
): Promise<string> {
  const owner = principal.subject;
  const name = skillName(title);
  const skill = await current(deps, owner, name, options.revision);
  if (options.waitingOnly && !skill.waiting) {
    throw new MemoryError('conflict', 'No version of this skill waits for approval', 409);
  }
  const keep = options.waitingOnly && skill.active;
  const done = keep
    ? await updateSavedSkill(deps.db, owner, { ...skill, waiting: null }, skill.revision)
    : await deleteSavedSkill(deps.db, owner, name, skill.revision);
  if (!done) throw changedMeanwhile();
  await deps.audit.record(principal, {
    action: keep ? SKILL_ACTIONS.discard : SKILL_ACTIONS.remove,
    outcome: 'success',
    target: name,
  });
  return name;
}

/**
 * The owner's memory in the management API (ADR 0089): remembered facts and skills saved from chat,
 * read, approved and deleted. Mounted behind the `mcp:manage` gate, so an agent's token that can
 * invoke tools approves and deletes nothing here. Every route answers 404 `memory_unavailable` with
 * GATEWAY_MEMORY_ENABLED off.
 */
import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { fold, hasMemory, MemoryError } from '../../memory/model.js';
import { approveSkill, forget, type MemoryDeps, removeSkill } from '../../memory/service.js';
import { savedSkillUri } from '../../memory/skills.js';
import { findSavedSkill, listFacts, listSavedSkills, type MemoryFact, type SavedSkill } from '../../memory/store.js';
import type { ModuleServices } from '../module.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, paginate, readBody } from './rest-helpers.js';

export const ApproveSavedSkillBody = z
  .object({
    revision: z.number().int().min(1).describe('The revision reviewed; refused with 409 when it changed since'),
  })
  .strict();

/** Error codes these routes answer with besides the shared gate errors. */
export const MEMORY_CODES = ['memory_unavailable', 'secret_refused', 'self_approval', 'principal_not_allowed'] as const;

export const memoryFactView = (fact: MemoryFact) => ({
  id: fact.id,
  text: fact.text,
  savedBy: fact.client,
  savedAt: fact.savedAt,
});

const textView = (text: SavedSkill['active']) =>
  text && {
    description: text.description,
    instructions: text.instructions,
    savedBy: text.client,
    savedAt: text.savedAt,
  };

export const savedSkillView = (skill: SavedSkill) => ({
  name: skill.name,
  uri: savedSkillUri(skill.name),
  active: textView(skill.active),
  waiting: textView(skill.waiting),
  revision: skill.revision,
});

export function registerMemoryRoutes(api: Hono<ApiEnv>, services: ModuleServices): void {
  async function run(c: ApiContext, work: (deps: MemoryDeps, owner: string) => Promise<Response>): Promise<Response> {
    if (!services.config.memoryEnabled) {
      return apiError(c, 404, 'memory_unavailable', 'Memory is turned off on this instance');
    }
    const { gateway, principal } = c.var;
    if (!hasMemory(principal)) {
      return apiError(c, 403, 'principal_not_allowed', 'Memory is personal: only the owner, or their app, reaches it');
    }
    try {
      return await work(gateway, principal.subject);
    } catch (error) {
      if (!(error instanceof MemoryError)) throw error;
      return apiError(c, error.status, error.code, error.message);
    }
  }

  api.get('/memory/facts', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const query = fold(c.req.query('q') ?? '').trim();
    return run(c, async ({ db }, owner) => {
      const facts = (await listFacts(db, owner)).filter((fact) => !query || fold(fact.text).includes(query));
      return c.json({ ...paginate(facts.map(memoryFactView), page), total: facts.length });
    });
  });

  api.delete('/memory/facts/:factId', (c) =>
    run(c, async (deps) => {
      await forget(deps, c.var.principal, c.req.param('factId') ?? '');
      return c.body(null, 204);
    }),
  );

  api.get('/memory/skills', (c) =>
    run(c, async ({ db }, owner) => c.json({ items: (await listSavedSkills(db, owner)).map(savedSkillView) })),
  );

  api.post('/memory/skills/:name/approve', async (c) => {
    const body = await readBody(c, ApproveSavedSkillBody);
    if (body instanceof Response) return body;
    return run(c, async (deps) => {
      const skill = await approveSkill(deps, c.var.principal, c.req.param('name') ?? '', body.revision);
      return c.json({ skill: savedSkillView(skill) });
    });
  });

  api.delete('/memory/skills/:name', async (c) => {
    const raw = c.req.query('revision');
    if (raw !== undefined && !/^[1-9]\d{0,8}$/.test(raw)) {
      return apiError(c, 400, 'invalid_request', 'revision must be a positive integer');
    }
    return run(c, async (deps, owner) => {
      const name = c.req.param('name') ?? '';
      await removeSkill(deps, c.var.principal, name, {
        revision: raw === undefined ? undefined : Number(raw),
        waitingOnly: c.req.query('waiting') === 'true',
      });
      // What is left: the approved version, when only the waiting one was discarded.
      const left = await findSavedSkill(deps.db, owner, name);
      return left ? c.json({ skill: savedSkillView(left) }) : c.body(null, 204);
    });
  });
}

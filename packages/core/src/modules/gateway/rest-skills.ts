import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { durableCommit } from '../../audit/audit.js';
import { KitSkillsError } from '../../skills/kit-skills.js';
import {
  type InstallationView,
  installationView,
  type SkillLibrary,
  SkillLibraryError,
} from '../../skills/skill-library.js';
import { DIGEST_PATTERN } from '../../skillx/schema-fields.js';
import type { ModuleServices } from '../module.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, paginate, readBody } from './rest-helpers.js';

const Identity = z
  .string()
  .min(3)
  .max(130)
  .regex(/^@[^@/\s]+\/[^@/\s]+$/)
  .describe('The SkillX package, `@publisher/slug`');
const Version = z.string().min(1).max(64).describe('An exact SemVer version; omitted, the latest stable release');
const Revision = z
  .number()
  .int()
  .min(1)
  .describe('The revision last read; the change is refused with 409 `conflict` when the package changed since');

const ExpectedDigest = z
  .string()
  .regex(DIGEST_PATTERN)
  .describe('Refuse with 409 if the verified release digest differs from the one reviewed')
  .optional();

export const InstallSkillBody = z
  .object({
    identity: Identity,
    version: Version.optional(),
    createOnly: z.boolean().describe('Refuse with 409 if the package is already installed').optional(),
    expectedDigest: ExpectedDigest,
  })
  .strict();
export const SkillPatchBody = z.object({ enabled: z.boolean(), revision: Revision.optional() }).strict();
export const SkillUpdateBody = z
  .object({ version: Version.optional(), revision: Revision.optional(), expectedDigest: ExpectedDigest })
  .strict();
export const SkillRollbackBody = z.object({ revision: Revision.optional() }).strict();
export const KitSelectionBody = z
  .object({
    revision: z.number().int().min(0),
    enabled: z.boolean(),
    kit: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
      .optional(),
    identity: z
      .string()
      .regex(/^@agentkit\/[a-z0-9][a-z0-9._-]{0,63}$/)
      .optional(),
  })
  .strict();

/** Error codes the library routes answer with besides the shared gate errors. */
export const SKILL_LIBRARY_CODES = [
  'skill_library_unavailable',
  'conflict',
  'entitlement_required',
  'registry_unavailable',
  'release_unusable',
  'kit_skills_unavailable',
] as const;

/** `@publisher/slug` from the two path segments; the leading `@` may be given or left out. */
function identityOf(c: ApiContext): string {
  const publisher = (c.req.param('publisher') ?? '').replace(/^@/, '');
  return `@${publisher}/${c.req.param('slug') ?? ''}`;
}

/**
 * The owner's skill library: SkillX releases served to the token subject's own MCP sessions next to
 * the instance's skills. Mounted behind the `mcp:manage` gate; changes need a token without
 * `mcp:invoke`. Every route answers 404 `skill_library_unavailable` while SKILL_LIBRARY_ENABLED is off.
 */
export function registerSkillLibraryRoutes(api: Hono<ApiEnv>, services: ModuleServices): void {
  const base = '/skills/library';
  const item = `${base}/:publisher/:slug`;

  async function run(
    c: ApiContext,
    action: string | null,
    work: (library: SkillLibrary, owner: string) => Promise<Response>,
  ): Promise<Response> {
    const library = services.skillLibrary;
    if (!library) {
      return apiError(c, 404, 'skill_library_unavailable', 'The skill library is not enabled on this instance');
    }
    const { gateway, principal } = c.var;
    try {
      return await work(library, principal.subject);
    } catch (error) {
      if (!(error instanceof SkillLibraryError)) throw error;
      if (action) {
        await gateway.audit.record(principal, {
          action,
          outcome: 'denied',
          target: identityOf(c),
          detail: { reason: error.code },
        });
      }
      return apiError(c, error.status, error.code, error.message);
    }
  }

  async function audited(c: ApiContext, action: string, view: InstallationView) {
    await c.var.gateway.audit.record(c.var.principal, {
      action,
      outcome: 'success',
      target: view.identity,
      detail: { version: view.version, releaseDigest: view.releaseDigest },
    });
  }

  api.get(base, async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    return run(c, null, async (library, owner) => {
      const installations = await library.list(owner);
      const result = paginate(installations.map(installationView), page);
      const shown = new Set(result.items.map((item) => item.identity));
      const info = await library.describe(installations.filter((i) => shown.has(i.identity)));
      return c.json({ ...result, items: result.items.map((item) => ({ ...item, ...info.get(item.identity) })) });
    });
  });

  api.get('/skills/kits', async (c) => {
    const kits = services.kitSkills;
    if (!kits) return apiError(c, 404, 'kit_skills_unavailable', 'Kit skills are not enabled on this instance');
    try {
      return c.json(await kits.catalog(c.var.principal));
    } catch (error) {
      if (!(error instanceof KitSkillsError)) throw error;
      return apiError(c, error.status, error.code, error.message);
    }
  });

  api.patch('/skills/kits', async (c) => {
    const kits = services.kitSkills;
    if (!kits) return apiError(c, 404, 'kit_skills_unavailable', 'Kit skills are not enabled on this instance');
    const body = await readBody(c, KitSelectionBody);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    const action = body.enabled ? 'gateway.skill.kits_install' : 'gateway.skill.kits_remove';
    const target = body.identity ?? body.kit ?? 'kits';
    try {
      const commit = durableCommit(gateway.db, gateway.audit, principal, { action, outcome: 'success', target });
      return c.json(await kits.select(principal, body, commit));
    } catch (error) {
      if (!(error instanceof KitSkillsError)) throw error;
      await gateway.audit.record(principal, { action, outcome: 'denied', target, detail: { reason: error.code } });
      return apiError(c, error.status, error.code, error.message);
    }
  });

  // The caller's synced paid kit skills: answered before the `:publisher/:slug` routes.
  api.get(`${base}/kits`, async (c) => {
    const kits = services.kitSkills;
    if (!kits) return apiError(c, 404, 'kit_skills_unavailable', 'Kit skills are not enabled on this instance');
    // Kits are a person's own: other principal kinds never sync and see none.
    const { principal } = c.var;
    if (principal.kind !== 'user') return c.json({ kits: [] });
    const problems = await kits.problems(principal);
    return c.json({ kits: await kits.status(principal.subject), ...(problems.length ? { problems } : {}) });
  });

  api.post(`${base}/kits`, async (c) => {
    const kits = services.kitSkills;
    if (!kits) return apiError(c, 404, 'kit_skills_unavailable', 'Kit skills are not enabled on this instance');
    const { gateway, principal } = c.var;
    try {
      const view = await kits.sync(principal);
      await gateway.audit.record(principal, {
        action: 'gateway.skill.kits_sync',
        outcome: 'success',
        target: 'kits',
        detail: { kits: view.length, skills: view.reduce((n, k) => n + k.skills.length, 0) },
      });
      const problems = await kits.problems(principal);
      return c.json({ kits: view, ...(problems.length ? { problems } : {}) });
    } catch (error) {
      if (!(error instanceof KitSkillsError)) throw error;
      await gateway.audit.record(principal, {
        action: 'gateway.skill.kits_sync',
        outcome: 'denied',
        target: 'kits',
        detail: { reason: error.code },
      });
      return apiError(c, error.status, error.code, error.message);
    }
  });

  api.post(base, async (c) => {
    const body = await readBody(c, InstallSkillBody);
    if (body instanceof Response) return body;
    return run(c, 'gateway.skill.install', async (library, owner) => {
      const { installation, changed } = await library.install(owner, body.identity, body.version, {
        createOnly: body.createOnly,
        expectedDigest: body.expectedDigest,
      });
      const view = installationView(installation);
      if (changed) await audited(c, 'gateway.skill.install', view);
      return c.json({ skill: view }, changed ? 201 : 200);
    });
  });

  api.get(item, (c) =>
    run(c, null, async (library, owner) =>
      c.json({ skill: installationView(await library.get(owner, identityOf(c))) }),
    ),
  );

  api.patch(item, async (c) => {
    const body = await readBody(c, SkillPatchBody);
    if (body instanceof Response) return body;
    const action = body.enabled ? 'gateway.skill.enable' : 'gateway.skill.disable';
    return run(c, action, async (library, owner) => {
      const { installation, changed } = await library.setEnabled(owner, identityOf(c), body.enabled, body.revision);
      const view = installationView(installation);
      if (changed) await audited(c, action, view);
      return c.json({ skill: view });
    });
  });

  api.post(`${item}/update`, async (c) => {
    const body = await readBody(c, SkillUpdateBody);
    if (body instanceof Response) return body;
    return run(c, 'gateway.skill.update', async (library, owner) => {
      const { installation, changed } = await library.update(
        owner,
        identityOf(c),
        body.version,
        body.revision,
        body.expectedDigest,
      );
      const view = installationView(installation);
      // An update to the release already pinned changes nothing and records nothing.
      if (changed) await audited(c, 'gateway.skill.update', view);
      return c.json({ skill: view });
    });
  });

  api.post(`${item}/rollback`, async (c) => {
    const body = await readBody(c, SkillRollbackBody);
    if (body instanceof Response) return body;
    return run(c, 'gateway.skill.rollback', async (library, owner) => {
      const view = installationView(await library.rollback(owner, identityOf(c), body.revision));
      await audited(c, 'gateway.skill.rollback', view);
      return c.json({ skill: view });
    });
  });

  api.delete(item, async (c) => {
    const raw = c.req.query('revision');
    if (raw !== undefined && !/^[1-9]\d{0,8}$/.test(raw)) {
      return apiError(c, 400, 'invalid_request', 'revision must be a positive integer');
    }
    return run(c, 'gateway.skill.uninstall', async (library, owner) => {
      const view = installationView(
        await library.uninstall(owner, identityOf(c), raw === undefined ? undefined : Number(raw)),
      );
      await audited(c, 'gateway.skill.uninstall', view);
      return c.body(null, 204);
    });
  });
}

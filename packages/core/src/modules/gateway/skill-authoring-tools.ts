/**
 * The `skills_create` tool (ADR 0093): an agent writes a skill, with its files, into the owner's skill
 * library. Registered for the same callers as `memory` and held to the same controls: the owner's
 * stop, the call limit, and audit entries that never carry what was written. It is not in the core
 * listing, so it is found with `mcp_search_tools`.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import { MAX_SKILL_NAME_LENGTH, MemoryError } from '../../memory/model.js';
import { BUILTIN_SKILL_NAMES } from '../../memory/service.js';
import {
  buildAuthoredSkill,
  MAX_AUTHORED_DESCRIPTION_LENGTH,
  MAX_AUTHORED_FILES,
  MAX_AUTHORED_INSTRUCTIONS_LENGTH,
} from '../../skills/authored-package.js';
import { UPLOADED_SKILL_PUBLISHER, UploadedSkillError, type UploadedSkills } from '../../skills/uploaded-skills.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { guarded } from './meta-shared.js';
import { refuseStopped } from './owner-stop.js';
import { worksAutomatically } from './permission-service.js';
import { auditRateLimited, rateLimitMessage } from './rate-limit.js';

export const SKILL_CREATE_TOOL = 'skills_create';
const ACTION = 'gateway.skill.author';

const Input = z
  .object({
    name: z.string().min(1).max(MAX_SKILL_NAME_LENGTH),
    description: z.string().min(1).max(MAX_AUTHORED_DESCRIPTION_LENGTH),
    instructions: z.string().min(1).max(MAX_AUTHORED_INSTRUCTIONS_LENGTH),
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(512),
            content: z.string(),
            encoding: z.enum(['utf-8', 'base64']).optional(),
          })
          .strict(),
      )
      .max(MAX_AUTHORED_FILES)
      .optional(),
    replace: z.boolean().optional(),
  })
  .strict();

/** The console page of one skill, where the owner reads it and turns it on; null without a console. */
const skillPageUrl = (ctx: GatewayContext, name: string): string | null =>
  ctx.config.consoleEnabled
    ? `${new URL(ctx.config.resourceUrl).origin}/console/skills/library?view=uploaded&skill=${name}`
    : null;

async function run(ctx: GatewayContext, principal: Principal, store: UploadedSkills, input: z.infer<typeof Input>) {
  // Refusals carry no target: it would be text the caller sent.
  const stopped = await refuseStopped(ctx, principal, { action: ACTION });
  if (stopped) return stopped;
  const limited = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'tool_call');
  if (!limited.ok) {
    await auditRateLimited(ctx.audit, principal, ACTION, limited, 'memory');
    return toolError(limited.error, rateLimitMessage(limited), undefined, { retryAfter: limited.retryAfter });
  }
  try {
    const { skill, reviewReason } = await buildAuthoredSkill(input, principal.clientId, BUILTIN_SKILL_NAMES);
    const serve = reviewReason === null && (await worksAutomatically(ctx, principal));
    const saved = await store.author(principal.subject, skill, {
      client: principal.clientId,
      serve,
      replace: input.replace === true,
    });
    const target = `${UPLOADED_SKILL_PUBLISHER}/${saved.name}`;
    if (saved.changed) {
      await ctx.audit.record(principal, {
        action: ACTION,
        outcome: 'success',
        target,
        detail: { status: saved.status, result: saved.replaced ? 'replaced' : 'added', files: saved.fileCount },
      });
    }
    const url = skillPageUrl(ctx, saved.name);
    return jsonResult({
      name: saved.name,
      uri: `skill://${target}/SKILL.md`,
      status: saved.status,
      changed: saved.changed,
      files: saved.fileCount,
      ...(saved.status === 'waiting'
        ? { reason: reviewReason ?? 'you review what agents save', approvalUrl: url }
        : { manageUrl: url }),
    });
  } catch (error) {
    if (!(error instanceof MemoryError || error instanceof UploadedSkillError)) throw error;
    await ctx.audit.record(principal, { action: ACTION, outcome: 'denied', detail: { reason: error.code } });
    return toolError(error.code, error.message, error.remediation);
  }
}

export function registerSkillAuthoringTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  store: UploadedSkills,
): void {
  server.registerTool(
    SKILL_CREATE_TOOL,
    {
      title: 'Create a skill',
      // Search ranks on the first paragraph, so it carries the everyday words.
      description:
        'Create or update a skill in the owner’s skill library (SKILL.md plus files such as references, scripts and assets). name, description, instructions; optional files, replace.\n\n' +
        'Use it when the owner asks you to make, build or write a skill. description says when to use the skill; instructions is the body of SKILL.md without the header, which is written for you. files is [{path, content, encoding}] with paths like references/guide.md or scripts/run.py and encoding utf-8 (default) or base64. The skill shows in Console > Skills and is found with skills_search. With status "waiting" it is not usable until the owner turns it on at approvalUrl; "off" means the owner turned it off. replace: true updates a skill an agent wrote, never one the owner uploaded. Send the whole skill each time. API keys, tokens and private keys are refused, as is a password in the description or instructions; a file that seems to hold one waits for the owner. For a short note on how the owner likes a task done, memory save_skill is enough.',
      inputSchema: Input,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    (input) => guarded(async () => run(await load(), principal, store, input)),
  );
}

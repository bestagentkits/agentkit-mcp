import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { createDraftStore } from '../../apivault/authoring/draft-store.js';
import { CONFLICT_STRATEGIES } from '../../apivault/import-plan.js';
import { API_VAULT_LIMITS } from '../../apivault/model.js';
import { recordWithChange } from '../../audit/audit.js';
import { batchChanges } from '../../store/sql.js';
import { draftRunsAtOnce } from './api-automatic.js';
import { DraftFromSourceInput, DraftProposeInput } from './api-draft-inputs.js';
import { DraftSummary } from './api-draft-schemas.js';
import {
  auditProposal,
  createDraft,
  type DraftRefusal,
  draftImport,
  draftView,
  getDraft,
  previewProposal,
  proposalView,
} from './api-draft-service.js';
import { refuse } from './rest-api-vault.js';
import { applyImport, createFromImport, readImportBody } from './rest-api-vault-import.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  fieldsParam,
  pageParams,
  paginate,
  readBody,
  selectFields,
} from './rest-helpers.js';

/** The fields `fields=` may select from a listed draft. */
const DRAFT_SUMMARY_FIELDS = Object.keys(DraftSummary.shape);

/**
 * The console's side of agent authoring (ADR 0037), mounted with `API_VAULT_ENABLED` behind the
 * management gate (`mcp:manage`; a change also needs a token without `mcp:invoke`): drafts are
 * created, read, listed and deleted as over MCP, a proposal is previewed, and **saving** happens
 * only here. A draft is saved by a client other than the one that drafted it, through the import
 * apply path (digest-bound to the proposal, quarantined, one batch with its audit record and a
 * version); the saved operations are recorded as edited by the drafting client, so that client can
 * never approve them.
 */

const Resolution = z.object({ strategy: z.enum(CONFLICT_STRATEGIES), name: z.string().max(64).optional() }).strict();

export const DraftCreateBody = DraftFromSourceInput;
export const DraftProposalBody = DraftProposeInput.omit({ draftId: true }).strict();
export const DraftSaveBody = z
  .object({
    digest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe('The digest of the proposal (api_draft_propose_save or POST /api-drafts/{id}/proposal)'),
    connection: z.string().min(1).max(64).optional().describe('The existing REST collection the proposal named'),
    name: z.string().min(1).max(32).optional().describe('The new collection name the proposal named'),
    include: z
      .object({
        operations: z.array(z.string().max(64)).max(API_VAULT_LIMITS.maxOperationsPerConnection).optional(),
      })
      .strict()
      .optional()
      .describe('The operations to save, by name; all of them when absent'),
    conflicts: z
      .object({ operations: z.record(z.string().max(64), Resolution).optional() })
      .strict()
      .optional()
      .describe('Per operation that differs from a stored one: `keep` (default), `replace`, or `rename`'),
  })
  .strict();

const answer = (c: ApiContext, refused: DraftRefusal) => apiError(c, refused.status, refused.code, refused.message);

export function registerApiDraftRoutes(api: Hono<ApiEnv>): void {
  const caller = (c: ApiContext) => ({ ctx: c.var.gateway, principal: c.var.principal });

  api.post('/api-drafts', async (c) => {
    const body = await readImportBody(c, DraftCreateBody);
    if (!body.ok) return refuse(c, 'gateway.api_vault.draft.create', body);
    const created = await createDraft(caller(c), body.data);
    return created.ok ? c.json(draftView(created.draft), 201) : answer(c, created);
  });

  api.get('/api-drafts', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const fields = fieldsParam(c, DRAFT_SUMMARY_FIELDS);
    if (fields instanceof Response) return fields;
    const all = await createDraftStore(c.var.gateway.db, c.var.gateway.now).list(c.var.principal.subject);
    const { items: drafts, nextOffset } = paginate(all, page);
    return c.json({
      total: all.length,
      nextOffset,
      items: drafts.map((draft) =>
        selectFields(
          {
            draftId: draft.id,
            digest: draft.digest,
            title: draft.content.title,
            sourceUrl: draft.content.sourceUrl,
            baseUrl: draft.content.baseUrl,
            operations: draft.content.operations.length,
            missingInputs: draft.content.missingInputs.length,
            suspiciousInstructions: draft.content.counts.suspiciousInstructions,
            createdAt: draft.createdAt,
            expiresAt: draft.expiresAt,
          },
          fields,
        ),
      ),
    });
  });

  api.get('/api-drafts/:id', async (c) => {
    const draft = await getDraft(caller(c), c.req.param('id'));
    return 'ok' in draft ? answer(c, draft) : c.json(draftView(draft));
  });

  api.delete('/api-drafts/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const store = createDraftStore(gateway.db, gateway.now);
    const [removed] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [store.remove(principal.subject, id)],
      event: { action: 'gateway.api_vault.draft.delete', outcome: 'success', target: id },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_vault_drafts WHERE id = ? AND owner = ?)',
        params: [id, principal.subject],
      },
      before: true,
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(removed) === 0) return apiError(c, 404, 'not_found', 'No such draft');
    return c.body(null, 204);
  });

  api.post('/api-drafts/:id/proposal', async (c) => {
    const body = await readBody(c, DraftProposalBody);
    if (body instanceof Response) return body;
    const draft = await getDraft(caller(c), c.req.param('id'));
    if ('ok' in draft) return answer(c, draft);
    const proposal = await previewProposal(caller(c), draft, body);
    if ('ok' in proposal) return answer(c, proposal);
    await auditProposal(caller(c), proposal);
    return c.json(proposalView(proposal, await draftRunsAtOnce(c.var.gateway, c.var.principal, draft)));
  });

  api.post('/api-drafts/:id/save', async (c) => {
    const action = 'gateway.api_vault.draft.save';
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const body = await readBody(c, DraftSaveBody);
    if (body instanceof Response) return body;
    const draft = await getDraft(caller(c), id);
    if ('ok' in draft) return refuse(c, action, { status: 404, error: draft.code, message: draft.message }, id);
    // The client that drafted from an untrusted document registers it only in Automatic mode and only as a
    // collection of its own, which has no credential (ADR 0056). Otherwise a person saves it from another
    // client, after reading the proposal.
    const approved = body.connection === undefined && (await draftRunsAtOnce(gateway, principal, draft));
    if (draft.clientId === principal.clientId && !approved) {
      return refuse(
        c,
        action,
        {
          status: 403,
          error: 'separation_of_duties',
          message:
            body.connection !== undefined
              ? 'The client that drafted this cannot save it into an existing collection. Save it as a new collection, or ask the user to save it from another management client, such as the console'
              : `This draft needs a person: ask the user to save it from another management client, such as the console. ${
                  principal.kind === 'user' || principal.kind === 'delegated'
                    ? 'A draft is saved by its own client only in Automatic mode, and only when its source held no text that reads like an instruction'
                    : "A service client or an organization's client never saves its own draft"
                }`,
        },
        id,
      );
    }
    const proposal = await previewProposal(caller(c), draft, { connection: body.connection, name: body.name });
    if ('ok' in proposal) {
      return refuse(c, action, { status: proposal.status, error: proposal.code, message: proposal.message }, id);
    }
    const options = {
      editor: { subject: draft.owner, clientId: draft.clientId },
      detail: { draftId: draft.id },
      review: draft.content.counts.suspiciousInstructions > 0,
    };
    let response: Response;
    if (proposal.target.kind === 'existing') {
      const connection = await gateway.connections.get(principal.subject, proposal.target.connectionId);
      if (!connection) return refuse(c, action, { status: 404, error: 'not_found', message: 'No such connection' }, id);
      response = await applyImport(
        c,
        connection,
        { digest: body.digest, include: body.include, conflicts: body.conflicts },
        () => draftImport(draft, false),
        options,
      );
    } else {
      response = await createFromImport(
        c,
        { digest: body.digest, name: proposal.target.name, include: body.include },
        () => draftImport(draft, true),
        { ...options, approved },
      );
    }
    // A saved draft is used up; a refused save leaves it for another try.
    if (response.status >= 200 && response.status < 300) {
      await createDraftStore(gateway.db, gateway.now).remove(principal.subject, draft.id).run();
    }
    return response;
  });
}

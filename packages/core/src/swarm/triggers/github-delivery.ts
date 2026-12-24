import * as z from 'zod/v4';
import { constantTimeEqual } from '../../events/webhook-signature.js';

/**
 * What a GitHub webhook delivery may say to the gateway. Only ids, times and the match of fixed words
 * leave this file: the title, body and comment text of an issue are other people's data and are
 * neither returned nor logged. The run reads the issue itself through the GitHub App, as quoted text.
 */

/** GitHub allows far larger payloads; no issue or comment event needs more. */
export const MAX_DELIVERY_BYTES = 1024 * 1024;
export const TRIGGER_LABEL = 'ai-handle';
export const TRIGGER_COMMAND = '/agentkit run';
export const TRIGGER_KINDS = ['assigned', 'labeled', 'comment'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export interface GitHubDelivery {
  kind: TriggerKind;
  repositoryId: number;
  installationId: number;
  issue: number;
  sender: { id: number; login: string };
  /** Only for `assigned`: who the issue was assigned to, lower case. */
  assignee: string | null;
  /** When it happened, from the signed body. */
  occurredAt: number;
}
export type IgnoredDelivery =
  | 'unsupported_event'
  | 'unsupported_action'
  | 'bot'
  | 'pull_request'
  | 'issue_closed'
  | 'no_command'
  | 'other_label';
export type ParsedDelivery = { ok: true; delivery: GitHubDelivery } | { ok: false; ignored: IgnoredDelivery };

/** Whether `header` has the form of a signature at all; anything else is refused without reading a body. */
export const isSignatureHeader = (header: string | null): header is string =>
  header !== null && /^sha256=[0-9a-f]{64}$/.test(header);

/** Whether `header` (`sha256=<hex>`) signs exactly these bytes with `secret`. */
export async function verifyGitHubSignature(
  secret: string,
  header: string | null,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (!header) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
  const expected = `sha256=${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  return constantTimeEqual(header, expected);
}

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const time = z.iso.datetime({ offset: true }).transform((value) => Date.parse(value));
const account = z.object({ id, login: z.string().min(1).max(100), type: z.string().max(40) });
const payload = z.object({
  action: z.string().max(40),
  repository: z.object({ id }),
  installation: z.object({ id }),
  sender: account,
  issue: z.object({
    number: id,
    state: z.string().max(20),
    updated_at: time,
    pull_request: z.unknown().optional(),
  }),
  assignee: account.nullish(),
  label: z.object({ name: z.string().max(200) }).nullish(),
  comment: z.object({ body: z.string(), created_at: time, performed_via_github_app: z.unknown().optional() }).nullish(),
});

const ignored = (reason: IgnoredDelivery): ParsedDelivery => ({ ok: false, ignored: reason });

/** A signed body as one of the three triggers, or why it is none. Throws on a body of another shape. */
export function parseGitHubDelivery(event: string | null, text: string): ParsedDelivery {
  // Pull request events, also those of forks, never start work.
  if (event !== 'issues' && event !== 'issue_comment') return ignored('unsupported_event');
  const data = payload.parse(JSON.parse(text));
  const { action, issue, comment, sender } = data;
  // An edit never counts: the text a person triggered must not become another request later.
  const kind: TriggerKind | null =
    event === 'issue_comment'
      ? action === 'created'
        ? 'comment'
        : null
      : action === 'assigned' || action === 'labeled'
        ? action
        : null;
  if (!kind) return ignored('unsupported_action');
  // Bot accounts and comments made through an App, this one included, never start work, so no answer of
  // ours can start the next run. Automation with a person's own token looks like that person.
  if (sender.type !== 'User' || (kind === 'comment' && comment?.performed_via_github_app)) return ignored('bot');
  if (issue.pull_request) return ignored('pull_request');
  if (issue.state !== 'open') return ignored('issue_closed');
  if (kind === 'labeled' && data.label?.name !== TRIGGER_LABEL) return ignored('other_label');
  if (kind === 'comment' && comment?.body.trim().split(/\r?\n/)[0]?.trim() !== TRIGGER_COMMAND) {
    return ignored('no_command');
  }
  return {
    ok: true,
    delivery: {
      kind,
      repositoryId: data.repository.id,
      installationId: data.installation.id,
      issue: issue.number,
      sender: { id: sender.id, login: sender.login.toLowerCase() },
      assignee: kind === 'assigned' ? (data.assignee?.login.toLowerCase() ?? null) : null,
      occurredAt: kind === 'comment' && comment ? comment.created_at : issue.updated_at,
    },
  };
}

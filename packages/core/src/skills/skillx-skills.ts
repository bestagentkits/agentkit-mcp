import type { SkillxConfig } from '../config.js';
import { SkillxClient } from '../skillx/client.js';
import { SkillxError } from '../skillx/errors.js';
import { createSkillxSkillProvider } from '../skillx/skillx-skill-provider.js';
import { createCompositeSkillProvider } from './composite-skill-provider.js';
import type { SkillProvider } from './skill-provider.js';

/**
 * Per-attempt SkillX timeout. A refresh makes several requests in a row, so one refresh can outlast
 * the composite's 5 s listing budget; that request then serves the built-ins, and the refresh keeps
 * running (under `onRefresh` where the runtime needs it) so a later request finds the package loaded.
 */
export const SKILLX_TIMEOUT_MS = 4_000;
const WARN_INTERVAL_MS = 60_000;

export interface SkillxSkillsOptions {
  /**
   * Receives each background refresh so the runtime keeps it alive after the response (on Cloudflare
   * Workers, `ctx.waitUntil`). Long-lived processes such as the Node adapter can omit it.
   */
  onRefresh?: (refresh: Promise<void>) => void;
  /**
   * Fetch for SkillX registry requests; defaults to the global `fetch`. The Node adapter passes one
   * that pins each connection to a public address.
   */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Warning sink; defaults to `console.warn`. Messages never carry a credential. */
  warn?: (message: string, ...detail: string[]) => void;
}

/**
 * Serves the configured SkillX pins next to the built-in skills. Built-ins come first, so they win
 * every URI collision, and SkillX failures degrade to the built-ins with a rate-limited warning.
 * Returns `builtin` unchanged when SkillX is not configured.
 */
export function withSkillxSkills(
  builtin: SkillProvider,
  settings: SkillxConfig | undefined,
  options: SkillxSkillsOptions = {},
): SkillProvider {
  if (!settings) return builtin;
  const sink = options.warn ?? ((message: string, ...detail: string[]) => console.warn(message, ...detail));
  const lastWarned = new Map<string, number>();
  /** Names what failed but never a credential; a repeated cause is reported once a minute. */
  const warnOnce = (key: string, message: string, error?: unknown): void => {
    const at = Date.now();
    if (at - (lastWarned.get(key) ?? Number.NEGATIVE_INFINITY) < WARN_INTERVAL_MS) return;
    lastWarned.set(key, at);
    const detail = error instanceof SkillxError ? error.message : error instanceof Error ? error.name : undefined;
    sink(message, ...(detail ? [detail] : []));
  };
  const client = new SkillxClient({
    baseUrl: settings.baseUrl,
    timeoutMs: SKILLX_TIMEOUT_MS,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const remote = createSkillxSkillProvider({
    client,
    packages: settings.packages,
    onRefresh: options.onRefresh,
    onError: (identity, error) => warnOnce(`package:${identity}`, `SkillX package ${identity} is unavailable`, error),
  });
  return createCompositeSkillProvider({
    providers: [builtin, remote],
    onError: (_index, error) =>
      warnOnce('source', 'SkillX skills are unavailable; serving built-in skills and retrying later', error),
    onShadowed: (uri) => warnOnce(`shadow:${uri}`, `SkillX skill ${uri} is hidden by a built-in skill`),
  });
}

import type { Hono } from 'hono';
import { type ApiEnv, apiError } from './rest-helpers.js';
import { MAX_SETUP_SERVERS, readSetupView } from './run-setup.js';

/** What named servers need before a run (ADR 0058), for the console's setup page. */
export function registerSetupRoutes(api: Hono<ApiEnv>): void {
  api.get('/setup', async (c) => {
    const names = [...new Set((c.req.query('servers') ?? '').split(',').filter(Boolean))];
    if (names.length === 0 || names.length > MAX_SETUP_SERVERS || names.some((name) => name.length > 64)) {
      return apiError(
        c,
        400,
        'invalid_request',
        `servers takes 1 to ${MAX_SETUP_SERVERS} server names, comma separated`,
      );
    }
    return c.json(await readSetupView(c.var.gateway, c.var.principal.subject, names));
  });
}

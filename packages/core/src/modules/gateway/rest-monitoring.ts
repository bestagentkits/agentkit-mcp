import type { Hono } from 'hono';
import { connectionImpact } from './monitoring-view.js';
import { notFound, ownedConnection } from './rest-connections.js';
import type { ApiEnv } from './rest-helpers.js';

/**
 * Connection monitoring routes (ADR 0031), mounted only with `GATEWAY_MONITORING_ENABLED`. Read-only
 * and owner-scoped like every management route: another owner's connection answers 404.
 */
export function registerMonitoringRoutes(api: Hono<ApiEnv>): void {
  api.get('/connections/:id/impact', async (c) => {
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    return c.json({ impact: await connectionImpact(c.var.gateway, connection) });
  });
}

import { describe, expect, it } from 'vitest';
import { createEditLog } from '../../src/apivault/edit-log.js';
import { createGatewayHarness } from './gateway-harness.js';

describe('who may approve a REST operation', () => {
  it('lets the owner on the console approve their own change, and nobody else theirs', async () => {
    const h = await createGatewayHarness({ API_VAULT_ENABLED: 'true' });
    await h.api('GET', '/connections', await h.token('mcp:manage'));
    const edits = createEditLog(h.db);
    await h.db.batch(edits.record('o', 'c', { subject: 'o', clientId: 'console' }, ['operation:x']));
    await h.db.batch(edits.record('o', 'c', { subject: 'o', clientId: 'agent' }, ['operation:x']));
    const may = (subject: string, clientId: string) =>
      edits.mayApprove('o', 'c', 'x', { subject, clientId, consoleClientId: 'console' });
    expect(await may('o', 'console')).toBe(true);
    expect(await may('o', 'agent')).toBe(false);
  });
});

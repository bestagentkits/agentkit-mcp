import { describe, expect, it } from 'vitest';
import { API_KEY_HEADER } from '../upstream/fake-upstream.js';
import { createGatewayHarness } from './gateway-harness.js';

const MANAGE = 'mcp:manage';

/** A connection whose scheduled refreshes have failed `failures` times in a row. */
async function failingConnection(failures: number) {
  const h = await createGatewayHarness();
  const manager = await h.token(MANAGE);
  const added = await h.addConnection(manager, 'up');
  expect(added.status).toBe(201);
  const id = added.json.connection.id as string;
  await h.db
    .prepare(
      `INSERT INTO catalog_refresh_state (connection_id, owner, attempted_at, failures) VALUES (?, 'user-1', 0, ?)
       ON CONFLICT (connection_id) DO UPDATE SET failures = excluded.failures`,
    )
    .bind(id, failures)
    .run();
  const failuresNow = async () =>
    (
      await h.db
        .prepare('SELECT failures FROM catalog_refresh_state WHERE connection_id = ?')
        .bind(id)
        .first<{ failures: number }>()
    )?.failures;
  expect(await failuresNow()).toBe(failures);
  return { h, manager, id, failuresNow };
}

describe('gateway: an owner fixing a connection clears its refresh backoff', () => {
  it('resets the failures when the connection is re-enabled', async () => {
    const { h, manager, id, failuresNow } = await failingConnection(5);
    expect((await h.api('PATCH', `/connections/${id}`, manager, { enabled: false })).status).toBe(200);
    // Disabling alone is not a fix.
    expect(await failuresNow()).toBe(5);
    expect((await h.api('PATCH', `/connections/${id}`, manager, { enabled: true })).status).toBe(200);
    expect(await failuresNow()).toBe(0);
  });

  it('resets the failures when the credential is replaced, even before the upstream accepts it', async () => {
    const { h, manager, id, failuresNow } = await failingConnection(4);
    const wrong = { type: 'api_key', headers: { [API_KEY_HEADER]: 'wrong-synthetic-key' } };
    const replaced = await h.api('PATCH', `/connections/${id}`, manager, { credential: wrong });
    expect(replaced.status).toBe(200);
    expect(replaced.json.connection.status).toBe('auth_required');
    expect(await failuresNow()).toBe(0);
  });

  it('leaves the failures of another owner connection alone', async () => {
    const { h, id, failuresNow } = await failingConnection(3);
    const intruder = await h.token(MANAGE, 'user-2');
    expect((await h.api('PATCH', `/connections/${id}`, intruder, { enabled: true })).status).toBe(404);
    expect(await failuresNow()).toBe(3);
  });
});

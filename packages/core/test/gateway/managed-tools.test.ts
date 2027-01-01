import { expect, it } from 'vitest';
import { ToolCatalogList } from '../../src/openapi/schemas.js';
import { countingDatabase, createGatewayHarness } from './gateway-harness.js';

it('searches only owned schemas in one bounded query without contacting upstreams', async () => {
  let counted!: ReturnType<typeof countingDatabase>;
  let requests = 0;
  const h = await createGatewayHarness(
    {},
    {},
    {
      wrapDb(db) {
        counted = countingDatabase(db);
        return counted.db;
      },
      async intercept() {
        requests++;
        return undefined;
      },
    },
  );
  const manager = await h.token('mcp:manage');
  const other = await h.token('mcp:manage', 'other');
  await h.addConnection(manager, 'beta');
  const id = (await h.addConnection(manager, 'alpha')).json.connection.id;
  await h.addConnection(other, 'another');
  await h.api('PATCH', `/connections/${id}/tools/fails`, manager, { quarantine: true });
  await h.api('PATCH', `/connections/${id}`, manager, { enabled: false });
  const before = counted.counter.calls;
  const network = requests;
  const response = await h.api('GET', '/tools?q=PROPERTIES&limit=3', manager);
  expect(response.status).toBe(200);
  expect(counted.counter.calls - before).toBe(1);
  const first = ToolCatalogList.parse(response.json);
  expect(first.nextOffset).toBe(3);
  expect(first.items.map((item) => item.connection)).toEqual(['alpha', 'alpha', 'alpha']);
  expect(first.items[1]).toMatchObject({ name: 'fails', connectionIndex: 1, connectionEnabled: false, hold: 'tool' });
  expect(response.json.items[0]).not.toHaveProperty('owner');
  const second = await h.api('GET', '/tools?limit=3&offset=3', manager);
  expect(second.json.nextOffset).toBeNull();
  expect(second.json.items[0].connection).toBe('beta');
  const match = await h.api('GET', `/tools?risk=unknown&state=quarantined&connectionId=${id}`, manager);
  expect(match.json.items).toEqual([first.items[1]]);
  // An API collection's operations are left out of the servers' tools, never of a list that names no kind.
  const ofKind = async (kind: string) =>
    (await h.api('GET', `/tools?connectionId=${id}${kind}`, manager)).json.items.length;
  expect(await ofKind('')).toBeGreaterThan(0);
  expect(await ofKind('&kind=mcp')).toBe(await ofKind(''));
  await h.db.prepare("UPDATE upstream_connections SET kind = 'rest' WHERE id = ?").bind(id).run();
  expect(await ofKind('&kind=mcp')).toBe(0);
  expect(await ofKind('&kind=rest')).toBe(await ofKind(''));
  expect((await h.api('GET', '/tools?kind=other', manager)).status).toBe(400);
  await h.db.prepare("UPDATE upstream_connections SET kind = 'mcp' WHERE id = ?").bind(id).run();
  expect((await h.api('GET', '/tools?q=%25', manager)).json.items).toEqual([]);
  expect((await h.api('GET', `/tools?connectionId=${id}`, other)).json.items).toEqual([]);
  expect(requests).toBe(network);
});

it('requires management scope and validates filters and page bounds', async () => {
  const h = await createGatewayHarness();
  expect((await h.api('GET', '/tools')).status).toBe(401);
  expect((await h.api('GET', '/tools', await h.token('mcp:discover mcp:invoke'))).status).toBe(403);
  const manager = await h.token('mcp:manage');
  for (const query of ['limit=26', 'limit=0', 'offset=-1', 'risk=any', 'state=retired', `q=${'a'.repeat(129)}`]) {
    expect((await h.api('GET', `/tools?${query}`, manager)).status).toBe(400);
  }
});

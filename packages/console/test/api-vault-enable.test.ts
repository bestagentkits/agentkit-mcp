import { describe, expect, it } from 'vitest';
import type { OperationRow } from '../src/app/api-vault-views.js';
import { askedFor } from '../src/app/pages/api-vault-enable.js';
import { parseRoute } from '../src/app/router.js';

const row = (name: string, risk: string, on = false, state = 'quarantined') =>
  ({ name, risk, on, state }) as OperationRow;
const rows = [
  row('list', 'read'),
  row('create', 'write'),
  row('off', 'write', false, 'active'),
  row('gone', 'write', false, 'stale'),
];

describe('the link that switches operations on', () => {
  it('offers only what waits, never one the owner switched off', () => {
    expect(askedFor('create~off~gone', rows).map((r) => r.name)).toEqual(['create']);
    expect(askedFor('_waiting', rows).map((r) => r.name)).toEqual(['list', 'create']);
  });

  it('is a console page', () => {
    expect(parseRoute('/console/api-vault/c1/enable/create~drop')).toEqual({
      page: 'api_collection',
      id: 'c1',
      enable: 'create~drop',
    });
  });
});

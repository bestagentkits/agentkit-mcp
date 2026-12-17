import { describe, expect, it } from 'vitest';
import { permissionModeLabel } from '../src/app/pages/permission-mode.js';

describe('permission mode panel', () => {
  it('names each mode and says what still applies under allow-all', () => {
    expect(permissionModeLabel('default')).toMatchObject({ text: 'Ask before risky calls', tone: 'ok' });
    const allowAll = permissionModeLabel('allow_all');
    expect(allowAll).toMatchObject({ text: 'Allow all', tone: 'warn' });
    expect(allowAll.detail).toMatch(/quarantined/);
    expect(allowAll.detail).toMatch(/audited/);
    expect(permissionModeLabel('custom')).toMatchObject({ text: 'Custom', tone: 'unknown' });
  });
});

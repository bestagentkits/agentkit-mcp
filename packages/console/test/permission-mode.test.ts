import { describe, expect, it } from 'vitest';
import { permissionModeLabel } from '../src/app/pages/permission-mode.js';

describe('permission mode panel', () => {
  it('names each mode and says what still applies in Automatic mode', () => {
    expect(permissionModeLabel('default')).toMatchObject({ text: 'Review risky actions', tone: 'ok' });
    const automatic = permissionModeLabel('allow_all');
    expect(automatic).toMatchObject({ text: 'Automatic', tone: 'ok' });
    expect(automatic.detail).toMatch(/quarantined/);
    expect(automatic.detail).toMatch(/audited/);
    expect(permissionModeLabel('custom')).toMatchObject({ text: 'Custom', tone: 'unknown' });
  });
});

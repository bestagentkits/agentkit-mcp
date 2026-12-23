import { describe, expect, it } from 'vitest';
import { permissionModeLabel, reviewAction, stricterModes } from '../src/app/pages/permission-mode.js';

describe('permission mode panel', () => {
  it('names each mode and says what still applies in Automatic mode', () => {
    expect(permissionModeLabel('default')).toMatchObject({ text: 'Review risky actions', tone: 'ok' });
    const automatic = permissionModeLabel('allow_all');
    expect(automatic).toMatchObject({ text: 'Automatic', tone: 'ok' });
    expect(automatic.detail).toMatch(/quarantined/);
    expect(automatic.detail).toMatch(/audited/);
    expect(permissionModeLabel('custom')).toMatchObject({ text: 'Custom', tone: 'unknown' });
  });

  it('offers only what makes calls ask more', () => {
    expect(reviewAction({ mode: 'allow_all', source: 'chosen' })).toMatch(/^Review/);
    expect(reviewAction({ mode: 'default', source: 'preset' })).toMatch(/^Keep/);
    expect(reviewAction({ mode: 'default', source: 'chosen' })).toBeNull();
    expect(reviewAction({ mode: 'custom', source: 'chosen' })).toBeNull();
    expect(stricterModes('auto')).toEqual(['ask', 'deny']);
    expect(stricterModes('ask')).toEqual(['deny']);
    expect(stricterModes('deny')).toEqual([]);
  });
});

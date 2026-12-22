import { describe, expect, it } from 'vitest';
import { holdsObviousSecret } from '../src/audit/audit.js';

/** Shaped like credentials without one ever being in the source. */
const mixed = (length: number) => 'A1b2C3d4'.repeat(Math.ceil(length / 8)).slice(0, length);
const jwt = (header = mixed(20)) => [`ey${'J'}${header}`, mixed(24), mixed(30)].join('.');
const LARGEST = 10 * 1024 * 1024;

describe('Finding a credential by its shape', () => {
  it.each([
    ['a private key', `-----BEGIN RSA PRIVATE ${'KEY'}-----`],
    ['a GitHub token', ['ghp', mixed(36)].join('_')],
    ['a payment key', ['sk', 'live', mixed(24)].join('_')],
    ['an access key id', `AK${'IA'}${'A1B2C3D4'.repeat(2)}`],
    ['a model key', `sk${'-'}${mixed(32)}`],
    ['a model key with a project prefix', `sk${'-'}proj-${mixed(20)}_${mixed(20)}`],
    ['a model key in lower case', `sk${'-'}${'0a1b2c3d'.repeat(4)}`],
    ['a JSON Web Token', jwt()],
    ['a JSON Web Token after a dash', `session-${jwt()}`],
    ['a JSON Web Token after a dotted name', `name.${jwt()}`],
  ])('finds %s', (_name, credential) => {
    expect(holdsObviousSecret(credential)).toBe(true);
    expect(holdsObviousSecret(`one line\nkey: "${credential}"\nanother`)).toBe(true);
  });

  it.each([
    'sk-spinner-double-bounce-child',
    'sk-loading-indicator-wrapper',
    'sk-three-bounce-child-2',
    'task-force-for-the-second-quarter',
    'https://example.test/a.b.c/eyJ',
    'eyJhbGciOi.x.y',
  ])('leaves %s alone', (harmless) => {
    expect(holdsObviousSecret(harmless)).toBe(false);
    expect(holdsObviousSecret(`.${harmless} { color: red }`)).toBe(false);
  });

  it.each([
    ['letters', 'a'],
    ['one key prefix', `sk${'-'}`],
    ['token headers', 'eyJ'],
    ['token headers after dashes', '-eyJ'],
    ['short segments', 'eyJ.'],
    ['a key start for every vendor', `gh${'p'}_`],
  ])('reads the largest file without a break in it: %s', (_name, unit) => {
    const filler = unit.repeat(Math.ceil(LARGEST / unit.length)).slice(0, LARGEST);
    const started = performance.now();
    expect(holdsObviousSecret(filler)).toBe(false);
    // Linear work: a quadratic scan of this size would take hours.
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('finds a credential at the very end of the largest file', () => {
    for (const credential of [['ghp', mixed(36)].join('_'), jwt(), `sk${'-'}${mixed(40)}`]) {
      const filler = 'a'.repeat(LARGEST - credential.length - 1);
      expect(holdsObviousSecret(`${filler}-${credential}`)).toBe(true);
    }
    // Also inside one long run that starts like a harmless name.
    const name = `sk${'-'}${'spinner-'.repeat(200)}`;
    expect(holdsObviousSecret(`${name}sk${'-'}${mixed(40)}`)).toBe(true);
  });
});

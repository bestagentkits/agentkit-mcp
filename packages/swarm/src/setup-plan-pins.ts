/** Versions in the build-capable sandbox. The executor also checks the running image. */
export const SETUP_VERSIONS = {
  node: '24.24.0',
  npm: '11.21.3',
  pnpm: '9.15.5',
  yarn: '1.22.22',
  yarn4: '4.12.0',
  bun: '1.3.11',
  python3: '3.13.5',
  pip: '25.1.1',
  uv: '0.11.1',
} as const;

/**
 * Deliberately small grammar for stable pins, engine ranges and requires-python.
 * A pin the image cannot prove it satisfies is never interpreted as "latest".
 */
export function fitsPin(pin: string, installed: string, pythonRequirement = false): boolean {
  if (!pin || pin.length > 128) return false;
  const actual = installed.split('.').map(Number);
  return pin.split('||').some((range) => {
    const terms = range
      .trim()
      .replaceAll(/([<>=^~])\s+/g, '$1')
      .split(/[\s,]+/);
    return terms.every((term) => {
      if (term === '*' || term === 'x') return true;
      const match = /^(>=|<=|==|=|>|<|\^|~)?v?(\d{1,5}(?:\.\d{1,5}){0,2})(?:\.[*x])?$/.exec(term);
      if (!match?.[2]) return false;
      const parts = match[2].split('.').map(Number);
      const op = match[1];
      const wildcard = /[*x]$/.test(term);
      if (parts.length > actual.length || (wildcard && op && op !== '==')) return false;
      // PEP 440 zero-pads release segments in comparisons, but ==3.13.* matches every 3.13 patch.
      if (pythonRequirement && !wildcard) while (parts.length < actual.length) parts.push(0);
      const index = parts.findIndex((part, i) => part !== actual[i]);
      const delta = index < 0 ? 0 : Number(actual[index]) - Number(parts[index]);
      switch (op) {
        case '>=':
          return delta >= 0;
        case '<=':
          return delta <= 0;
        case '>':
          return delta > 0;
        case '<':
          return delta < 0;
        case '^':
          return delta >= 0 && parts[0] === actual[0] && actual[0] !== 0;
        case '~':
          return delta >= 0 && parts[0] === actual[0] && (parts.length === 1 || parts[1] === actual[1]);
        default:
          return delta === 0;
      }
    });
  });
}

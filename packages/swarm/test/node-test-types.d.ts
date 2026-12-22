/** The few Node APIs the tests use. The package itself stays free of runtime-specific types. */
declare module 'node:fs' {
  export function readdirSync(path: URL): string[];
  export function readFileSync(path: URL, encoding: 'utf8'): string;
}

/** The few Node APIs the tests use. The package itself stays free of runtime-specific types. */
declare module 'node:fs' {
  export function readdirSync(path: URL): string[];
  export function readFileSync(path: URL, encoding: 'utf8'): string;
}
declare module 'node:v8' {
  export function setFlagsFromString(flags: string): void;
  export function getHeapStatistics(): { used_heap_size: number };
}
declare module 'node:vm' {
  export function runInNewContext(code: string): unknown;
}

// Minimal ambient types for the Node built-ins the tests use, so the core package keeps `types: []`
// and never pulls Node globals into code that must also run on Workers. Only what the tests call.
declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function readdirSync(path: string, options?: { recursive: true; encoding: 'utf8' }): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function writeFileSync(path: string, data: string): void;
  export function symlinkSync(target: string, path: string): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function statSync(path: string): { mode: number; isDirectory(): boolean };
}

declare module 'node:url' {
  export function fileURLToPath(url: URL | string): string;
  export function pathToFileURL(path: string): URL;
}

declare module 'node:module' {
  export function createRequire(path: string): { resolve(id: string): string };
  export function stripTypeScriptTypes(code: string): string;
}

declare const process: {
  env: Record<string, string | undefined>;
  execPath: string;
  version: string;
  memoryUsage(): { heapUsed: number; arrayBuffers: number };
};

declare module 'node:child_process' {
  export function execFileSync(file: string, args: string[], options?: { stdio?: 'pipe' }): unknown;
}

declare module 'node:os' {
  export function tmpdir(): string;
  export function cpus(): { model: string }[];
}

declare module 'node:path' {
  export function join(...segments: string[]): string;
}

declare module 'node:v8' {
  export function setFlagsFromString(flags: string): void;
}

declare module 'node:vm' {
  export function runInNewContext(code: string, context?: object, options?: { timeout?: number }): unknown;
}

declare module 'node:worker_threads' {
  export class Worker {
    constructor(source: string, options: { eval: true; workerData: unknown });
    once(event: 'message', listener: (value: number) => void): this;
    once(event: 'error', listener: (error: Error) => void): this;
  }
}

declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}

// Vite's raw import, as `apps/worker/test/wrangler-config.ts` reads the hosted settings.
declare module '*?raw' {
  const text: string;
  export default text;
}

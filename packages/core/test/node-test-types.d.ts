// Minimal ambient types for the Node built-ins the tests use, so the core package keeps `types: []`
// and never pulls Node globals into code that must also run on Workers. Only what the tests call.
declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:path' {
  export function join(...segments: string[]): string;
}

declare module 'node:worker_threads' {
  export class Worker {
    constructor(source: string, options: { eval: true; workerData: unknown });
    once(event: 'message', listener: (value: number) => void): this;
    once(event: 'error', listener: (error: Error) => void): this;
  }
}

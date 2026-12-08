// Minimal ambient types for the Node built-ins fs-storage.ts uses, so the core package keeps
// `types: []` and never pulls Node globals into code that must also run on Workers.
declare module 'node:fs' {
  export const constants: {
    readonly O_RDONLY: number;
    readonly O_WRONLY: number;
    readonly O_CREAT: number;
    readonly O_EXCL: number;
    readonly O_NOFOLLOW: number;
  };
}

declare module 'node:fs/promises' {
  export interface FileHandle {
    writeFile(data: Uint8Array): Promise<void>;
    readFile(): Promise<Uint8Array>;
    sync(): Promise<void>;
    stat(): Promise<{ size: number }>;
    close(): Promise<void>;
    createReadStream(options?: { autoClose?: boolean }): unknown;
  }
  export function open(path: string, flags: number, mode?: number): Promise<FileHandle>;
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  export function realpath(path: string): Promise<string>;
  export function rename(from: string, to: string): Promise<void>;
  export function rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
  export function stat(path: string): Promise<{ isDirectory(): boolean; mode: number }>;
}

declare module 'node:path' {
  export const sep: string;
}

declare module 'node:stream' {
  export const Readable: { toWeb(stream: unknown): ReadableStream<Uint8Array> };
}

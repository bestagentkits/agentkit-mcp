// The part of the Workers runtime this app uses. `wrangler types` writes the complete set, about
// 17,000 lines; the repository keeps `types: []` and small ambient declarations instead.
interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface ExecProcess {
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly exitCode: Promise<number>;
}

interface Container {
  readonly running: boolean;
  readonly images: Record<string, string>;
  start(
    options: {
      entrypoint: string[];
      enableInternet: boolean;
      instance?: 'standard-1' | 'standard-3' | 'standard-4';
    } & ({ image: string } | { containerSnapshot: { id: string } }),
  ): void;
  destroy(reason?: string): Promise<void>;
  /** Reaches a port in the container also without a public address or internet access. */
  getTcpPort(port: number): { fetch(input: string, init?: RequestInit): Promise<Response> };
  exec(
    argv: string[],
    options: {
      cwd: string;
      user: string;
      env: Record<string, string>;
      stdin?: ReadableStream<Uint8Array>;
      stderr: 'ignore' | 'combined';
    },
  ): Promise<ExecProcess>;
  setInactivityTimeout(milliseconds: number): Promise<void>;
  interceptOutboundHttps(host: string, handler: Fetcher): Promise<void>;
  snapshotContainer(options: { name: string }): Promise<{ id: string; size: number }>;
}

interface DurableObjectStorage {
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  list(): Promise<Map<string, unknown>>;
  /** Waits until everything put so far is on disk. */
  sync(): Promise<void>;
  /** Null also while the alarm itself runs. */
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  deleteAll(): Promise<void>;
}

interface DurableObjectState {
  readonly container?: Container;
  readonly storage: DurableObjectStorage;
  readonly exports: {
    OutboundGateway(options: { props: import('./egress.js').EgressPolicy }): Fetcher;
  };
  readonly id: { readonly name?: string; toString(): string };
  waitUntil?(work: Promise<unknown>): void;
  blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T>;
  /** Ends this object and every call to it. The next call starts it again. */
  abort(reason?: string): void;
}

/** Two ends of one WebSocket: index 0 is handed out, index 1 is used here. */
declare const WebSocketPair: { new (): [unknown, unknown] & { 0: unknown; 1: unknown } };

declare module 'cloudflare:workers' {
  export class DurableObject<Env> {
    fetch?(request: Request): Response | Promise<Response>;
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
  export class WorkerEntrypoint<Env, Props = unknown> {
    protected ctx: { props: Props };
    protected env: Env;
  }
}

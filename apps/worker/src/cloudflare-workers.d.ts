/** The part of the `cloudflare:workers` module that this Worker uses; `tsconfig.json` loads no Workers types. */
declare module 'cloudflare:workers' {
  export abstract class WorkerEntrypoint<Env = unknown> {
    protected readonly env: Env;
    protected readonly ctx: { waitUntil(promise: Promise<unknown>): void };
  }
}

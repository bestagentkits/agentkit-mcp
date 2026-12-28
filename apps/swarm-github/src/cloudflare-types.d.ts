// The part of the Workers runtime this app uses. `wrangler types` writes the complete set, about
// 17,000 lines; the repository keeps `types: []` and small ambient declarations instead.
declare module 'cloudflare:workers' {
  export class WorkerEntrypoint<Env> {
    protected env: Env;
    constructor(ctx: unknown, env: Env);
  }
}

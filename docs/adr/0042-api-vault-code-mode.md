# ADR 0042: Code Mode (API Vault, P5)

Status: accepted for the API Vault epic's Code Mode slice (#172) on 2026-12-17 by the owner-directed
run that implemented it. It builds on [ADR 0033](0033-api-vault-rest-execution.md) to
[ADR 0041](0041-api-vault-device-route.md) and ships behind its own flag,
`GATEWAY_CODE_MODE_ENABLED`, off by default and refused at startup without the `gateway` module.
The owner may revise any decision below before an operator turns the flag on.

## Context

An agent that aggregates over several calls (list, then read each item, then combine) pays for every
intermediate result in its context, although it only needs the aggregate. Letting the agent write a
short program that makes the calls and returns the aggregate moves that work out of the context
([Cloudflare's Code Mode](https://blog.cloudflare.com/dynamic-workers) is the public reference).
The program is untrusted: written by a model, possibly steered by injected upstream text. It must
not reach the network, the host, a credential or another run, and every call it makes must stay a
governed gateway call. The gateway runs on Cloudflare Workers and on Node, so the sandbox must run
on both.

## Options considered

| Option                                                 | Workers                                                                                     | Node                                                                     | Verdict                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------- |
| Dynamic Worker Loader (V8 isolate per run)             | Open beta since March 2026, Workers Paid only; strongest isolation and native speed         | Not available; would need a second sandbox                               | Later option for Workers, not the portable one |
| QuickJS compiled to WebAssembly (`quickjs-emscripten`) | Runs as a precompiled module (Workers forbids compiling WebAssembly from bytes at run time) | Runs unchanged                                                           | **Chosen**                                     |
| Node `vm` / `vm2` / `isolated-vm`                      | Not available                                                                               | `vm` and `vm2` are no security boundary; `isolated-vm` is a native addon | Rejected                                       |
| Containers or a separate sandbox service               | Separate infrastructure, cold starts                                                        | Separate infrastructure                                                  | Rejected: the epic allows no separate service  |

## Decision

1. **One portable interpreter.** QuickJS-ng 0.32.0 (`quickjs-emscripten-core` with the
   `@jitl/quickjs-ng-wasmfile-release-sync` variant, pinned) runs every run in a **fresh
   WebAssembly instance**: no heap, prototype or interpreter defect of one run reaches another. The
   compiled module is shared, so an instance costs only instantiation (a few milliseconds). The
   Worker imports the `.wasm` as a `CompiledWasm` module (a wrangler rule, since the package's
   `./wasm` export has no suffix); the Node bundle embeds the bytes (esbuild `binary` loader). Both
   load it only on the first run (`provideQuickJSWasm`). The Worker upload grew from 1,132 KiB to
   1,484 KiB gzipped, well under the 3 MiB (Free) and 10 MiB (Paid) limits.
2. **TypeScript first, Python deferred.** Sucrase 3.35.1 strips type syntax on the host (no other
   transform, so what runs is the caller's code); the source is capped at 64 Ki characters before
   the transform. The runtime sits behind a `CodeRuntime` interface
   ([`sandbox-model.ts`](../../packages/core/src/codemode/sandbox-model.ts)), so a Python runtime
   can be added when there is demand.
3. **A broker is the only way out.** The sandbox has ECMAScript built-ins, `console` (captured,
   capped) and the SDK: `tools.<server>.<tool>(args, options)` and `call(server, tool, args,
   options)`. No `fetch`, sockets, timers, modules, `process`, `performance`, WebAssembly or host
   objects exist inside. Values cross only as JSON text through three private bridges (call, log and
   the work charge of decision 6) that the prelude captures and deletes from the global object, so
   the host never reads a sandbox object as anything but a string
   ([`quickjs-sandbox.ts`](../../packages/core/src/codemode/quickjs-sandbox.ts),
   [`sandbox-prelude.ts`](../../packages/core/src/codemode/sandbox-prelude.ts)). The arguments and
   options of one call are capped at 256 Ki characters of JSON while the prelude stringifies them, so
   shared references cannot expand into megabytes the host would copy and parse
   (`arguments_too_large`, a `ToolError` the code may catch); the host also checks every string's
   length before it copies it out. The `tools` proxies are not thenables (`then` is never a tool), and
   once the code's promise settles, a call made from a getter or `toJSON` the host reads is refused
   before any work.
4. **Every SDK call is a governed call.** The broker
   ([`code-mode-broker.ts`](../../packages/core/src/modules/gateway/code-mode-broker.ts)) sends each
   call through `invokeTool` exactly as an `api_call_batch` item: call limit, profile and discover
   policy, fingerprint, `invoke` policy (environment rules included), argument validation, share
   checks and limits, the stored credential, result scrubbing, audit and history, with the run's id
   (`codeRun`) on each audit row. Code Mode adds no authority; the code sees what `mcp_call_tool`
   would show the model, never more.
5. **No waiting for people.** A call carries no `approvalId` or continuation state. A call that needs
   approval ends the whole run with `approval_required` and that call's `approvalId`, `approvalUrl`,
   index, server and tool; after a person approves, the agent sends that one call with
   `mcp_call_tool`. A device-routed connection is refused (`device_route_unsupported`), as in a
   batch. There is no schedule, saved state or resume: this is not a workflow engine.
6. **Bounded on both runtimes.** Per run: interpreter work in **counted interrupt ticks** (8,000,
   about two to three seconds of plain computation on a current core; counted because on Workers the
   clock does not advance while code runs). QuickJS polls its interrupt handler only about every
   10,000 interpreter polls and never inside a native call, so a loop whose body is one expensive
   built-in (`JSON.stringify` of a large graph, `replaceAll` on a long string, a default `sort`) would
   run thousands of such calls between two checks. The prelude therefore **meters the built-ins**
   whose one call does work proportional to its input (the `String`, `Array`, typed array and
   `RegExp` methods, `JSON`, `Array.from`, `Object.keys` and friends, `apply`): each is wrapped in a
   script function that charges the run by the size of its receiver, arguments and result, in ticks
   (16 Ki units a tick; JSON 4 units a character, pattern methods 2, a sort `2 n log2 n`), calibrated
   so a tick of charged work takes about as long as a tick of interpreted code. Then a wall-clock
   deadline (15 s default, 30 s at most and 10 minutes in the background
   ([ADR 0067](0067-code-and-functions-go-on-in-the-background.md)), broker waits
   included), a 32 MiB heap, a 256 KiB native stack (below the WebAssembly stack, so deep recursion
   is a catchable `RangeError`), a 64 KiB JSON result (and never above `UPSTREAM_MAX_RESULT_BYTES`),
   16 KiB of logs, 8 MiB of tool results received, at most 4 calls in flight (the rest queue in
   order) and a total call cap derived from the per-request budget (`SCHEDULED_RUN_BUDGET`): each call
   is charged 15 D1 queries and 12 subrequests after a fixed 2 queries, so `free` allows 2 calls and
   `paid` the cap of 50. A run of two reads measured 31 D1 queries for the whole request.
   **Admission** ([`run-admission.ts`](../../packages/core/src/codemode/run-admission.ts)): one owner
   holds at most `GATEWAY_SANDBOX_RUNS_PER_OWNER` runs at once on an instance (default 1); a run past
   it is refused at once. The instance holds two runs at once on Workers (each holds its own
   WebAssembly memory and an isolate has 128 MB) and one per sandbox thread on Node (decision 11); a
   run past that waits up to one second in a first-in, first-out queue (one waiting run per owner at
   most, since an owner past their share is refused first). Every refusal is the retryable
   `runtime_busy`; nothing of the run has started, so its `tool_call` charge is given back and it is
   audited as `denied` with reason `runtime_busy`. Function runs (decision 10) share the same
   admission.
   A run that stops (approval, timeout, call limit, cancellation) answers, besides its logs and usage,
   `calls`: one report per call it handed to the broker (index, server, tool, `ok`, `error` with its
   code, `approval_required` with its approval id, or `unknown` for a call still in flight after a
   one-second grace, which may have reached the upstream), never arguments or results. A second call
   held for approval in the same run is reported there, so no approval request is left unnamed.
7. **Cancellation reaches everything.** The caller's request signal (MCP cancellation by closing the
   request, or a disconnect) aborts the run: the interrupt handler stops the interpreter (on Node the
   sandbox thread is terminated if it has not stopped within 250 ms), and the run's own signal aborts
   every broker call in flight, which aborts its upstream request.
8. **Types from the catalog the caller may see.** `mcp_code_types` (`mcp:discover`) declares the
   tools the caller could find with search and listing (profile, discover policy, holds, shares),
   optionally narrowed to servers or tool names, as TypeScript: argument types from input schemas,
   result types from output schemas (a type several tools share, such as the REST envelope, is
   declared once). Conversion is bounded (depth 6, 64 members, capped literals and comments); names
   are quoted, and descriptions can never close their comment. The answer's text is the TypeScript
   itself, capped at 48 Ki characters.
9. **Accounting.** The run is charged once on the per-owner `tool_call` limit before any code runs,
   and audited as `gateway.code.run` with its id, source length, call count, wall time, ticks and
   error code; the source is recorded only where the deployment opts into audit payloads.
10. **Reusable functions run on this runtime.** [ADR 0043](0043-api-vault-functions.md) functions
    run in the same QuickJS sandbox through an adapter
    ([`quickjs-runtime.ts`](../../packages/core/src/functions/quickjs-runtime.ts)) that calls the
    version's `main(input, tools)` and hands every SDK call to the functions broker instead of the
    Code Mode one; that broker adds the version's declared tools, call cap and revocation checks and
    still sends each call through `invokeTool`. The runtime is a library: `GATEWAY_CODE_MODE_ENABLED`
    gates only `mcp_run_code` and `mcp_code_types`, and functions run with it off. Both features
    share the admission of decision 6, because they spend the same memory; a function run past it
    answers the retryable `runtime_busy`.
11. **On Node, a thread per run.** The Node entry point provides a worker-thread runtime
    ([`sandbox-threads.ts`](../../apps/node/src/sandbox-threads.ts), `provideCodeRuntime`): each run
    executes on a `worker_threads` thread of its own (the compiled module is handed to it, so it
    never compiles again), broker calls cross as messages and are made on the gateway thread, and the
    gateway thread terminates the sandbox thread 250 ms after the run's deadline whatever the
    interpreter is doing, including one native call that never polls. So no run ever blocks the
    gateway's event loop, and terminating the thread frees the run's WebAssembly memory at once
    instead of at the next collection. One spare thread is kept started; at most the machine's
    parallelism (2 to 8) run at once. The thread script is built next to `main.js`
    (`dist/sandbox-thread.js`).

## Measured

On the beta's fake APIs (`packages/core/test/bench/code-mode-benchmark.test.ts`): CloudHarness spend
per profile plus DeWee credits, eight calls. Both arms give the same aggregate and no canary.
Tokens are characters / 4 over what crosses the model's context.

| Arm                      | Calls the model makes | Tokens (calls and results) | With discovery of the 4 operations |
| ------------------------ | --------------------- | -------------------------- | ---------------------------------- |
| Separate `mcp_call_tool` | 8                     | 763                        | 2,071 (4 × `mcp_get_tool`)         |
| One `mcp_run_code`       | 1 (8 SDK calls)       | 400 (−47.6 %)              | 1,117 (`mcp_code_types`, −46 %)    |

The saving grows with the number of intermediate results and their size; a single call gains
nothing. Discovery dominates a small task: declaring both whole servers costs 1,188 tokens and all
five beta APIs 2,382 (the first version, before the shared result type and plain-text answer,
cost 3,326 for the two servers and lost to separate calls), so the tool description points to
narrowing by server or tool name.

## Consequences

- Code Mode never widens what a token can do; every refusal a call would get alone, it gets inside a
  run, where the code may catch it as a `ToolError` with its `code`.
- **Residual risk on Workers.** Workers has no threads, so the interpreter runs on the request's
  thread and the tick budget, metered built-ins included, is the only computation bound the gateway
  enforces. It is approximate: one native call still runs to its end before it is charged (bounded
  by the 32 MiB heap, since its input and output live there, so up to about a second), the
  calibration is per character rather than per object, allocation-heavy loops cost more time per tick
  than plain ones (in local `workerd`, 300 ticks of string building took up to 8 s), and built-ins
  not wrapped are not charged: spread of a huge array into a call, `Map` and `Set` construction from
  a huge iterable, `Object.assign` of a huge object, `String.raw`-style tag calls. Such a run holds
  the isolate, and the requests it serves, until the platform's own CPU limit (`limits.cpu_ms`, 30 s
  by default on Paid) ends it; an operator enabling Code Mode or functions on Workers should keep that
  limit low. The strong bound on Workers would be a Dynamic Worker (`worker_loaders` binding) per run
  with its own `limits.cpuMs`, which throws in that isolate only; it needs the broker to cross an RPC
  boundary and is not built. Rebuilding QuickJS with a smaller interrupt counter is not possible
  with the prebuilt variant and would not reach inside native calls either.
- On Node the sandbox thread is the hard bound: a probe with 40 `JSON.stringify` calls of 6 MB each,
  an endless one, and 2,000 `replaceAll` calls on 800 Ki characters all stopped at the deadline with
  the gateway's event loop never blocked more than a few milliseconds
  ([`sandbox-threads.test.ts`](../../apps/node/test/sandbox-threads.test.ts)); with the tick budget in
  place they stop on `cpu_limit` in about two seconds on either runtime
  ([`sandbox-bounds.test.ts`](../../packages/core/test/codemode/sandbox-bounds.test.ts)).
- On Workers Free a run may make only two calls; Code Mode is meant for Workers Paid or Node.
- Rollback: unset `GATEWAY_CODE_MODE_ENABLED`. Nothing is stored besides audit rows. Functions keep
  running on the sandbox; to stop them, unset `GATEWAY_FUNCTIONS_ENABLED` (ADR 0043).

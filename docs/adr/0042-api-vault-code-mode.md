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
   objects exist inside. Values cross only as JSON text through two private bridges that the
   prelude captures and deletes from the global object, so the host never reads a sandbox object as
   anything but a string ([`quickjs-sandbox.ts`](../../packages/core/src/codemode/quickjs-sandbox.ts)).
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
   about three seconds of plain computation on a current core; counted because on Workers the clock
   does not advance while code runs), a wall-clock deadline (15 s default, 30 s at most, broker waits
   included), a 32 MiB heap, a 256 KiB native stack (below the WebAssembly stack, so deep recursion
   is a catchable `RangeError`), a 64 KiB JSON result (and never above `UPSTREAM_MAX_RESULT_BYTES`),
   16 KiB of logs, 8 MiB of tool results received, at most 4 calls in flight (the rest queue in
   order) and a total call cap derived from the per-request budget (`SCHEDULED_RUN_BUDGET`): each call
   is charged 15 D1 queries and 12 subrequests after a fixed 2 queries, so `free` allows 2 calls and
   `paid` the cap of 50. A run of two reads measured 31 D1 queries for the whole request. At most
   two runs execute at once per isolate or process (each holds its own WebAssembly memory and a
   Workers isolate has 128 MB); a third is refused as retryable `unavailable`. Function runs
   (decision 10) count toward the same two.
7. **Cancellation reaches everything.** The caller's request signal (MCP cancellation by closing the
   request, or a disconnect) aborts the run: the interrupt handler stops the interpreter, and the
   run's own signal aborts every broker call in flight, which aborts its upstream request.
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
    share the per-instance cap of two concurrent runs (decision 6), because they spend the same
    isolate memory; a function run past it answers the retryable `runtime_busy`.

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
- On Workers the tick budget is the computation bound, and allocation-heavy loops cost more time per
  tick than plain ones: in local `workerd`, 300 ticks of string building took up to 8 s. The
  platform's own CPU limit (`limits.cpu_ms`, 30 s by default on Paid) remains the backstop for such a
  run; an operator enabling Code Mode on Workers should keep it. On Node the wall-clock deadline
  also stops it.
- On Workers Free a run may make only two calls; Code Mode is meant for Workers Paid or Node.
- Rollback: unset `GATEWAY_CODE_MODE_ENABLED`. Nothing is stored besides audit rows. Functions keep
  running on the sandbox; to stop them, unset `GATEWAY_FUNCTIONS_ENABLED` (ADR 0043).

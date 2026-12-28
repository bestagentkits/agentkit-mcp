# ADR 0074: Swarm runs use read-only connected tools through the gateway

Status: accepted on 2026-12-25. It extends [ADR 0049](0049-swarm-execution-contracts.md).
`SWARM_TOOLS_ENABLED` is on in staging and off in production. On 2026-12-26 the owner allowed what connected
tools answer to reach the model provider, and asked that agents work without a further question, so a run
with tools is no longer always asked about.

## Context

A run could read the web and its own files but not the systems its owner connected. Those hold the answers
people ask agents for, and their credentials and their permission rules live in the gateway. The runtime has
to stay a party that receives an authorized request and holds nothing that can be widened.

## Decision

1. **Named, pinned, approved.** `swarm_preview` and `swarm_start` take `tools`, at most ten
   `{connection, tool}` of the caller's own connections. The caller needs `mcp:discover` and `mcp:invoke`.
   Each is resolved as a call would be and pinned by its fingerprint. A run with tools is asked about
   only where the spending limits require it; its plan and any approval request name the tools and say that
   their answers go to the model provider and into the run's storage. Trigger rules cannot name tools.
   For approved cloud API Vault reads, a preview also returns an optional `grantRef`. It binds a deadline
   to the owner, client, grant, delegation chain, connection, active environment, operation and fingerprint.
   Supplying it at start narrows the request to the previewed operation. The gateway resolves all permissions
   again. Clients that name tools alone keep the previous behavior. The reference cannot start work by itself
   or use an AK Vault device lease.
2. **Only reads.** A tool is taken when both its risk and its effect are `read` and the policy lets the
   caller invoke it without asking. Built-in modules, shared connections, device routes, code mode,
   workflows, functions, batches and service principals cannot be used.
3. **No web tools beside them.** A research run with tools has no web
   capability. Untrusted pages together with private data would let a page decide where the data goes. A
   tool of an MCP server whose annotations say `openWorldHint: true` is refused. That is only what the server
   says about itself: agents have no web tools, but a connected server itself may reach outside. A REST
   operation carries the hint by construction and is taken: it calls only the host its owner configured.
   ADR 0075 restricts coding reads to checks without arguments and delivery by patch.
4. **The gateway calls.** The runtime has `tool_describe(alias)` and `tool_call(alias, arguments)`. It calls
   the gateway's `SwarmGatewayTools` entrypoint over a service binding with the run id, the assignment, an
   alias and the arguments. Owner, client, connection and tool come from the gateway's run row, where who
   asked is kept sealed. Each call checks again: the run is running and before its deadline, nobody stopped
   it or revoked its client, the connection is enabled, the tool is unchanged and still only reads, policy
   allows it, and the run has made fewer than 100 calls.
   With a reference, the gateway seals the pins and deadlines for that run. Only the caller receives the
   reference, and only at preview. The spending request and each referenced read expire no later than the
   preview token or two hours from preview, whichever is earlier. A gateway rolled back to the old format
   cannot open these pins, so calls on that run fail closed.
5. **Unattended.** The call goes through the governed `invokeTool` path with a narrowed principal. No
   permission mode applies, so `automatic` cannot let a write through; nothing is held for approval, moved
   to the background or answered by elicitation; nothing is read from or written to the response cache; and
   history keeps no payload. No artifact is stored: a REST answer that is binary or over the result
   cap is left out or refused, since a download URL would reach the model and outlive the run. Answers that
   hold a credential are withheld; answers and arguments are capped
   at 50,000 characters. The audit names the run, never arguments or answers.
6. **The binding is not committed.** The runtime binds the gateway and the gateway binds the runtime, so
   neither could be deployed first from committed configuration. `scripts/deploy-swarm.mjs` adds the
   binding only while the serving gateway has the entrypoint. A runtime without it refuses a run with tools,
   and a runtime from before this contract refuses its unknown fields. The Node gateway has no binding and
   refuses `tools`.

## Consequences

- Revoking the OAuth grant or key of the client that asked does not stop the calls of a run. The gateway
  verifies access tokens offline and holds nothing about a grant to read again, so a run keeps calling until
  it ends, is stopped, or has made its 100 calls. To end them, stop the run or revoke the client in Swarm,
  disable the connection, or turn the flag off.
- Turning tools on takes: deploy the gateway, run `pnpm deploy:swarm:staging` again, then set the flag.
- Turning the flag off stops new runs with tools and every later call of a running one.
- Text a tool returns can still mislead the agent. It can then only call the approved tools again, with other
  arguments, so a connected server can learn what another one answered when both are in one run. The request
  lists every tool of the run so the owner can decide.
- The model provider receives what the tools answer.
- Write tools remain out of scope. [ADR 0075](0075-connected-coding-reads.md) covers coding reads.

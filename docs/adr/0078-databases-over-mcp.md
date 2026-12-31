# ADR 0078. Keep database grants and query execution on a dedicated runner

Status: proposed in [#518](https://github.com/bestagentkits/agentkit-mcp/issues/518).

## Decision

Use a database connection in the existing gateway catalog and a separate, operator-managed Node runner. The runner is a constrained MCP server backed by native drivers. Both the Worker and Node gateway use the existing outbound HTTPS transport. Neither loads customer drivers into its request runtime. The database and its login stay behind the runner. Authorized rows cross the gateway and reach the requesting client.

We considered three routes for the same order lookup.

| Route                                 | What the gateway can enforce                                                     | What must be trusted                                                                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary upstream MCP tool            | Existing discovery, scopes, policies, approval, transport and request budgets    | Upstream implementation for tenant scope, read limits, schema and read-only behavior. A hint alone gives no database guarantee.                 |
| Native drivers in the gateway         | Direct checks on projections and predicates                                      | The gateway process would need source credentials, driver support and network or file access for every customer environment.                    |
| Registered runner with native drivers | Gateway policy and review plus an exact operation revision checked by the runner | Operator-managed runner, database role, HTTPS service boundary and reporting view semantics. Provider-side cancellation depends on the adapter. |

The gateway harness uses a compatible MCP fixture for transport, review and fail-closed behavior. The runner tests exercise typed reads on two tenants sharing A123. The driver conformance suite tests live local engines and the D1 HTTP contract against Miniflare. A mock or local provider does not establish that a hosted credential, provider permissions or production route work. Qualify each deployment independently.

## Boundaries

1. A trusted operator binds a fixed source, tenant field, objects, allowed projections, equality filters and versioned operations. A scoped bearer selects exactly one grant. The gateway verifies the caller and resolves an owner-scoped connection. All authorized clients under that owner can use the same grant. There is no per-user database impersonation or cross-workspace delegation. Use separate owners for distinct tenants. Direct access to the grant bypasses the gateway, so restrict access to the runner and its secret mount.
2. A database connection requires a fixed HTTPS endpoint and a sealed grant. The runner marker, server identity and annotations are compatibility checks. Trust comes from the configured TLS destination and operator control. Only a reviewed read tool may run, including in automatic mode. A keyed binding covers the registered source, grant and definitions. The published description commits to that binding and the tool schemas. The gateway sends the reviewed revision on a single dispatch. Changed bindings reject stale clients until refresh and review. A credential replacement also invalidates approval state.
3. The gateway re-reads the owner stop, exposure profile, grant generation, policies and catalog before dispatch. Authorization and a durable audit write precede the network send. Revocation stops later reads. A distributed revocation cannot undo an in-flight call. The runner validates the live binding again and uses the grant's tenant, never one in the input. A separate read-only role and narrow reporting views limit the impact of mistakes. D1 permissions and view semantics need independent operator verification.
4. Nothing is stored. Skip result caches, replay, jobs, workflows, functions and approval argument storage; [ADR 0090](0090-database-reads-in-batch-and-code-mode.md) allows a batch and a waited code run, which store nothing. A reviewer sees an invocation digest. The client repeats an approved request. Preserve the normal audit and trace correlation without persisting values or source errors. The decision digest identifies matched policy IDs and reasons. The tool revision identifies the declared schema. Validate live schema compatibility on reads. The runner returns bounded counters and timings. There is no persistent cursor or retry on uncertain dispatch.
5. Discovery reflects the configured projection. Live source checks happen on a data read. Incompatible fields fail that operation. Same-type changes to business meaning require synthetic validation. A five-second deadline and concurrency, row and byte caps bound the response path. They cannot bound all provider work or preclude data retention by the client, database or proxy.

## Verification and recovery

See the [operator guide](../databases.md), [connector matrix and contributor tests](../database-adapters.md) and [portable definition format](../db-runner-portability.md). Keep engine qualification, hosted enrollment and staging evidence separate in the epic. Disable the grant and connection before rollback. Deployment uses existing storage and requires no data migration.

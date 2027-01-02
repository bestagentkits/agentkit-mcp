# Database adapters

Use this guide to choose a source for the [database runner](databases.md), check what a read can do and add a driver. The runner is a separate Node process. The gateway can run on Node or Workers. Both call the runner over the same MCP interface. Database sockets, provider credentials and local files stay on the runner side. Authorized results pass through the gateway to the MCP host.

## Choose a source

Each runner loads one `source` from the protected file named by `DATABASE_RUNNER_CONFIG` at startup. Restart it after changing the file. Separate development and production by running separate instances with separate grants and credentials. Keep database files and secrets outside the gateway data volume.

| `source.engine` | `source.url` shape                                                                           | Read interface                                                                             | Limits and cancellation                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `postgres`      | `postgresql://reader@host:5432/database` or `postgres://…`                                   | Saved reads and `db_select` on objects in `public`                                         | Read-only repeatable-read transaction, 5 s statement timeout and 1 s lock timeout. Abort closes the client                   |
| `supabase`      | SQL URL from the project's Connect panel with a dedicated reporting user                     | Same PostgreSQL adapter, including unnamed parameterized reads for transaction poolers     | Same limits, verified TLS unless the URL says otherwise                                                                      |
| `mysql`         | `mysql://reader@host:3306/database`                                                          | Saved reads and `db_select` in the named database                                          | Read-only transaction, 5 s server execution limit on applicable SELECTs. Abort destroys the client                           |
| `sqlite`        | Absolute path to a registered, consistent snapshot                                           | Saved reads and `db_select` on snapshot objects                                            | Read-only one-shot child process with a SQLite heap limit. Abort kills the process                                           |
| `d1`            | `https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}/query` | Saved reads and `db_select` through the D1 API                                             | Separate schema check and parameterized read. No redirects. Abort stops the HTTP request. Server cancellation is unconfirmed |
| `mongodb`       | `mongodb://reader@host:27017/database` or `mongodb+srv://reader@host/database`               | Saved reads, `db_find` and `db_aggregate` with one approved group field and document count | `maxTimeMS`, no disk spill, no driver retries. Abort signals the operation and the driver closes the cursor and client       |

### Register the least privilege needed

- **Credentials.** The URL shapes omit passwords. Supply any required username and password as percent-encoded URL user information in the local secret file only. Use `source.token` only for D1. Keep the file readable only by the runner account. Never paste a connection URL into the gateway connection form, a tool argument, a ticket or an agent session. The gateway needs the protected runner endpoint and its scoped grant credential.
- **Network.** Require a trusted HTTPS front end for the runner. Restrict runner egress to registered targets at the network boundary, including any discovered replica hosts. SQL and MongoDB use verified TLS away from numeric loopback unless the URL turns it off or relaxes it. Use DNS names matching the server certificates. SQL URLs take any `sslmode` ([what each one does](database-direct-adapters.md#connection-urls)); `require` verifies TLS even on loopback. Other URL options are ignored. Supply a private CA through the Node trust store if needed. Scope the process environment to that instance.
- **PostgreSQL and Supabase.** Grant only schema usage and SELECT on the intended reporting views. Avoid table owners, superusers, roles with `BYPASSRLS` and privileged functions. Verify the view owner's effective access and row policies with two tenants. The runner uses one database role and a grant-bound tenant filter. It does not impersonate a Supabase end user. Do not use a service-role API credential for this adapter. See [Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres).
- **MySQL.** Grant SELECT on the approved views only. Check definer privileges and avoid file, routine and temporary-table privileges. Use MySQL 8. The adapter disables multi-statements and local file loading.
- **SQLite.** Create a consistent snapshot using a database backup or an offline copy after checkpointing. Mount it read-only in an isolated runner. Avoid live WAL files, user uploads and paths shared with the gateway. Extension loading is disabled. The runner accepts no SQL or filename from the caller.
- **D1.** Pin the Cloudflare account ID and database UUID locally. Use a narrowly scoped [D1 Read token](https://developers.cloudflare.com/api/d1/methods/query/) and verify the actual provider permissions on a disposable source. Account-level permissions may extend beyond one database. Isolate the source if needed. Never grant write access to fix a failed read. This route uses the customer's D1 database, separate from gateway state.
- **MongoDB.** Grant read access only to the chosen collection or view. The URI options `authSource`, `authMechanism` (SCRAM), `replicaSet`, `directConnection` and the TLS flags apply; others are ignored. Configure a single seed host or use SRV. No operator objects, user-supplied pipelines or cross-collection stages are accepted. Use a view to convert ObjectId, embedded documents or arrays into supported scalar fields before exposing them.

## What a read guarantees

The catalog exposes only locally declared objects and operations permitted by the grant. `db_list_objects` and `db_describe` read those definitions and do not enumerate the live database. A saved read requires every declared parameter. Structured reads take an explicit projection or group field and optional equality filters. Conditions are combined with AND. The runner adds its own exact tenant match.

- Use unqualified ASCII identifiers of up to 63 characters, starting with a letter or underscore. Avoid names reserved by JavaScript objects and names that differ only in case. Use a text tenant column, separate from all fields and filters.
- Declare `string`, `number` or `boolean`. A projected value can also be null. Fixed decimals in PostgreSQL and MySQL require `string` to preserve precision. SQLite and D1 use numeric affinity. For values outside JavaScript's safe integer range, expose text through a view. Object projections and predicates each allow up to 32 fields. A string argument is limited to 4,096 UTF-16 code units.
- Each read checks the live SQL declarations for referenced fields, then validates returned values. Untyped view expressions can be refused. MongoDB validates the returned values, so an empty result cannot prove schema compatibility. Changes to business meaning with identical types require separate fixture tests. D1 has no transactional snapshot across its schema and data requests.
- The default result limit is 50 rows, maximum 200. The runner allows two simultaneous data reads per source per process, a 5 s deadline and up to 128 KiB for the complete tool response. Results can be truncated or rejected when oversized. No cursor or guaranteed ordering is provided. Narrow the query if incomplete. A row limit does not bound scans or provider charges.
- The driver opens a new client for each read. A timeout or disconnect is not proof that a remote engine stopped. Do not automatically replay an uncertain call. Map failures to safe codes and use the invocation ID for diagnostics.

## Run the conformance tests

From the repository root, after installing the workspace dependencies with the pinned pnpm version, run the following.

```sh
pnpm --filter @agentkit-mcp/node exec vitest run test/databases test/database-runner
```

The tests use a real SQLite snapshot, a local Miniflare D1 database behind an intercepted HTTPS transport, and synthetic plans. They require no external database or cloud credentials. The three network database cases are opt-in. On a local Docker host, run all driver cases with disposable PostgreSQL 16, MySQL 8.4 and MongoDB 8.0 containers.

```sh
bash apps/node/test/databases/fixtures.sh
```

The script creates a separate Docker network, publishes loopback-only ports, seeds synthetic orders and removes its containers and network on exit. Use an isolated development machine. These disposable fixtures allow local connections without passwords. Do not point them at a shared environment. The suite verifies exact tenant isolation, projection, bound values, aggregation, truncation, type mismatches and error handling. Local D1 tests do not verify Cloudflare token permissions. The Supabase preset has TLS and option checks and shares the PostgreSQL execution path. Validate the target provider's actual pooler, TLS and permissions separately before enabling a new deployment.

## Add a connector

1. Define its engine and trusted source settings in [plan.ts](../apps/node/src/databases/plan.ts) and [the runner config parser](../apps/node/src/database-runner/config.ts). Validate the endpoint, allowed options and TLS requirements. Keep portable exports free of targets and credentials.
2. Select only supported tools in [the catalog](../apps/node/src/database-runner/catalog.ts). Use the grant-bound `DatabaseRead` plan. Accept raw statements only in `db_query` and `db_execute` ([ADR 0094](adr/0094-agents-change-databases.md)); never target selection or tenant values.
3. Implement one read path and register it in [driver.ts](../apps/node/src/databases/driver.ts). Bind values natively, restrict identifiers, check schema compatibility, limit resource use before buffering, propagate cancellation and close clients on every outcome. Map driver failures to fixed codes. Never log a query or result.
4. Add synthetic fixtures and negative cases to [drivers.test.ts](../apps/node/test/databases/drivers.test.ts). Run both MCP client tests, verify the bundled runner, document unsupported behavior and update the capability matrix before exposing a new tool.

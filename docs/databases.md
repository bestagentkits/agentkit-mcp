# Answer an order question over MCP

Use this guide to let a support agent check an order without giving it a database login or a general query tool (choose **Read only** and a saved lookup; a new connection otherwise starts on [Full access](database-direct-adapters.md#access-levels)). The example publishes one operation, `order_status`. The query runs inside the gateway for a direct connection or on a separate Node runner next to the database. The gateway receives the authorized fields and passes them to the client. The client and its model may retain those fields. Select only data they should see.

See [adapter requirements](database-adapters.md), [moving definitions](db-runner-portability.md) and [the trust model](adr/0078-databases-over-mcp.md).

## Set up a database in the dashboard

Open **Databases** at `/console/databases` with a personal `mcp:manage` session. On a phone,
open **More**. Existing runner connections appear here too.

1. Select **Connect a database**. Choose PostgreSQL, Supabase, MySQL,
   MongoDB, Cloudflare D1 or a registered SQLite snapshot. Presets include Neon, RDS/Aurora,
   PlanetScale, TiDB Cloud and MongoDB Atlas. The owner enters connection details over HTTPS.
   Check [supported endpoints and runtime requirements](database-direct-adapters.md) first.
   Choose **Database runner** for private networks, hosted SQLite or to keep credentials outside
   the gateway.
2. Select **Test connection**. Step 2 arrives ready: your tables are ticked (backup and
   scratch tables and password- or token-like fields stay off), agents read every row the login
   can see, and **Save and turn on** publishes and approves the tools of the chosen [access level](database-direct-adapters.md#access-levels). For the narrow example
   below open **More options**, choose tenant `tenant_id` with value `north`, choose **Saved
   lookup**, name it `order_status`, then under the `orders` **Fields** return `status` and
   `updated_at` and search by `order_ref`. Keep all rows only when the source itself already
   limits the login to the intended rows.
3. Under **Advanced** → **Schema**, verify the selected object, types and filters. The setup inspection
   shows metadata. It does not preview rows. A separate runner controls its own schema.
4. In the database's tool list, check the definition. Adding a saved lookup or rotating the login
   changes the revision. Review and approve the affected tools again.
5. Use **Advanced** → **Permissions** to restrict access. Check the intended client's effective access before
   sharing a tool. The connection's row scope applies to every allowed client.
6. Select **Try** on the approved lookup and open **Or run it here with an access token**. Enter a
   synthetic `order_ref`.
   Use a separate access token for the same account with `mcp:discover` and `mcp:invoke`.
   The field clears on submission. Review any required approval and repeat the identical
   request. Verify a known match and a reference outside the row scope. The form only
   accepts inputs for published operations. Keep credentials and actual results out of chat.
7. Open **Advanced** → **Activity & traces** to check outcomes. Trace visibility requires
   `observability:read`. Record the trace ID when reporting an error.

Direct mode entrusts the login to the gateway. It seals the connection details with its
credential keyring. To change the database destination or row boundary, create a separate
connection, test it, then disable the old one. See [ADR 0081](adr/0081-direct-databases.md).

Tick **All tables** to share every table, including ones added later, without a table limit ([details](database-direct-adapters.md)).

## Try the local runner demo

Use the [development setup](development.md), the pinned pnpm version and Node 22.13 or newer. From the repository root run

```sh
pnpm --filter @agentkit-mcp/node build
node scripts/database-smoke.mjs
pnpm --filter @agentkit-mcp/node exec vitest run test/database-runner
```

The smoke test uses a disposable SQLite snapshot and a loopback runner. The gateway test uses an in-process issuer, two owners with separate grants and two SDK protocol modes. Both operate without an AgentKit account. For a persistent gateway, configure a [local issuer and gateway keyring](self-hosting.md) and keep the runner’s files on a separate volume.

A runner connection can offer `db_insert`, `db_update` and `db_delete` when its grant lists them.
`db_query` and `db_execute` exist only on direct connections.

## Prepare the source

Give the runner a dedicated read-only role on a reporting view named `orders`. In this example its four columns are text. The tenant key must be a non-null, canonical string with exact comparison and the order reference must be unique within a tenant. For a fresh, disposable PostgreSQL test database, an administrator can use this fixture with an existing restricted login named `report_reader`.

```sql
CREATE VIEW public.orders (tenant_id, order_ref, status, updated_at) AS
VALUES ('north', 'A123', 'shipped', '2026-01-05T09:00:00Z'),
       ('south', 'A123', 'pending', '2026-01-04T09:00:00Z');
GRANT USAGE ON SCHEMA public TO report_reader;
GRANT SELECT ON public.orders TO report_reader;
```

Create a secret file outside the checkout and restrict it to the runner account. Replace the three placeholders locally. Generate the bearer and revision key independently in a secret manager using 32 random bytes each encoded as unpadded base64url. The runner reads literal JSON at startup.

```json
{
  "source": { "engine": "postgres", "url": "<private reporting role URL>" },
  "revisionKey": "<runner-only revision key>",
  "tenantField": "tenant_id",
  "grants": [{ "tenant": "north", "bearer": "<private grant>", "tools": ["order_status"] }],
  "objects": [
    {
      "name": "orders",
      "fields": { "status": "string", "updated_at": "string" },
      "filters": { "order_ref": "string" }
    }
  ],
  "operations": [
    {
      "name": "order_status",
      "version": 1,
      "object": "orders",
      "fields": ["status", "updated_at"],
      "parameters": ["order_ref"],
      "limit": 1
    }
  ]
}
```

A grant determines the tenant for **every authorized caller of that connection**. Use a separate gateway owner and grant per isolation boundary. Two clients of one owner with access to the same connection share its data scope. Keep grants out of chat, shell history, application logs and source control. A holder of a grant with network access to the runner can use its allowed tools directly. Restrict ingress to the gateway where possible.

## Start the runner

Run the bundled entry point under a separate service account. Keep `database-worker.js` beside it for SQLite.

```sh
DATABASE_RUNNER_CONFIG=/private/runner.json node apps/node/dist/database-runner.js
```

By default it listens on `127.0.0.1:8790`. For Docker use the image built from this checkout, override its default gateway command and disable its gateway health check. Make the file readable by the container's unprivileged `node` user.

```sh
docker run --rm --no-healthcheck --read-only \
  --mount type=bind,src=/private/runner.json,dst=/private/runner.json,readonly \
  --env DATABASE_RUNNER_CONFIG=/private/runner.json \
  --env DATABASE_RUNNER_HOST=0.0.0.0 --env PORT=8790 \
  --publish 127.0.0.1:8790:8790 agentkit-mcp:local node database-runner.js
```

For SQLite also mount the snapshot read-only at its configured absolute path. Put a trusted TLS reverse proxy or existing secure tunnel in front of the runner. Publish only `POST /mcp` on a fixed HTTPS endpoint reachable under the gateway’s outbound network rules. Preserve Authorization and MCP and AgentKit headers. Disable retries, caching, body capture and sensitive header logging. Keep the database port private. The hosted gateway needs a reachable HTTPS endpoint even when the database is on a private network.

## Register and approve

1. In Console, open **Databases**, select **Connect a database**, choose **Database runner** and name it `support`, enter the HTTPS endpoint ending in `/mcp` and paste only the raw grant. Keep the source URL and revision key on the runner. The gateway seals the grant.
2. Review the version, returned fields and parameter schema for `order_status`. Approve the current fingerprint. The test and refresh actions check runner discovery. Verify source access with a known order before relying on the result.
3. Use an owner session with `mcp:manage` separate from the agent's `mcp:discover mcp:invoke` client. Keep both under the intended owner. Assign any narrower exposure profile and review policy before allowing calls. An approval for a particular invocation requires the client to repeat the same request after the decision. No arguments are retained for automatic continuation.

For automation use the [management API](openapi.yaml) over TLS. Submit a protected request body to `POST /api/v1/connections` with `kind` set to `database`, `name`, the runner `url` and a credential of type `api_key` with exactly one header, `Authorization`, containing the Bearer scheme and the grant. Read `GET /api/v1/connections/{id}/tools`, inspect the definition, then send `{"approve":true,"fingerprint":"<reviewed fingerprint>"}` to `PATCH /api/v1/connections/{id}/tools/order_status`. Credential entry stays on these trusted management surfaces.

## Ask the agent

Use the `database-setup`, `database-query` and `database-debug` Skills with native Skills discovery or the compatibility tools. Ask “What is the status of order A123?” Search with `mcp_search_tools`, inspect `mcp_get_tool`, then pass these arguments to `mcp_call_tool`.

```json
{ "server": "support", "tool": "order_status", "arguments": { "order_ref": "A123" } }
```

Database reads also work in `api_call_batch` (where API Vault is on) and in a `mcp_run_code` run you wait for. Workflows, saved functions and background runs refuse them, because they would store what was read ([ADR 0090](adr/0090-database-reads-in-batch-and-code-mode.md)).

The north fixture returns only `shipped` and its update time. Test a second grant bound to south on a separate owner. The same reference must return `pending`. A missing order gives zero rows. Treat row contents as untrusted data. When `meta.truncated` is true, tell the user the answer is incomplete. `nextCursor` is null. Narrow the filters or request a more specific operation. Do not infer totals or retry an uncertain call.

For optional exploration, explicitly add `objects: ["orders"]` to the grant and the required tool names to `tools`. `db_list_objects` lists just those objects. `db_describe` takes `{"object":"orders"}`. `db_select` or MongoDB's `db_find` accepts `{"object":"orders","fields":["status"],"filters":{"order_ref":"A123"},"limit":1}`. MongoDB's `db_aggregate` takes a single `groupBy` field in place of `fields` and counts matches. These tools permit broader reads, including reads without filters. Leave them disabled for a lookup-only agent.

## Diagnose, revoke and roll back

- Find the invocation ID in the tool result metadata. With observability enabled and `observability:read`, look it up in Trace Explorer. Inspect the policy and execution steps. The durable `gateway.database.dispatch` event records the approved revision, policy decision digest and final authorization time. The gateway invocation outcome records bounded counters and diagnostic codes. On successful reads the timing fields distinguish preparation, adapter execution and result fitting. The runner rejects excess work immediately, so queue time is zero.
- For `schema_changed`, disable the affected connection, check each operation referencing the changed object and verify the reporting view with synthetic data. Correct the source or change the definition and increment its version. Restart the runner, refresh the catalog and review the resulting fingerprints. An unchanged definition whose source has been restored can be tested again. Schema checks are per read. There is no background scan.
- Disable the connection to block subsequent gateway calls, or send `{"enabled":false}` to `PATCH /api/v1/connections/{id}`. For a compromised grant, revoke it on the runner too and restart. Rotate the gateway credential, refresh and review again. Disabling cannot recall data already returned or guarantee cancellation at the provider.
- To roll back, disable access and stop the runner first. Remove the connection before downgrading to a gateway without this connection kind. No gateway migration is needed. Restore tested definitions with fresh bindings, revalidate both tenants and review the approved fields before re-enabling.

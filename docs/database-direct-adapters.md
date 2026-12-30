# Direct database connections

Open **Databases** in the dashboard and choose a connector. Use a dedicated read-only account. The owner enters connection details in the setup form, inspects the available fields, selects a row scope and chooses which reads to expose. A preset fills in connection defaults. The database provider still controls login, TLS, network access and grants.

A direct connection runs the [database runner](databases.md) protocol inside the gateway. The gateway stores the source and its credentials in the encrypted credential record. Use the [isolated runner](database-adapters.md) when the credentials must stay outside the gateway, the source is private, or the gateway restricts destinations to an explicit list of hosts. Keep secrets out of MCP tool arguments, agent sessions, screenshots and logs.

## Connection requirements

| Connector     | Direct target                                                                      | Recommended grant                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL    | Public DNS name on 5432, 5433 or 6543                                              | Schema usage and SELECT on chosen reporting views in `public`                                                                                                               |
| Supabase      | PostgreSQL database or pooler on a supported PostgreSQL port                       | Dedicated reporting role with access to the intended rows. Avoid the service role, owners and roles with `BYPASSRLS`                                                        |
| MySQL         | Public DNS name on 3306, 3307 or 4000                                              | SELECT on chosen tables or views in the named database. The adapter uses MySQL 8 read-only transactions and execution limits                                                |
| MongoDB       | Single server on 27017, or Atlas `mongodb+srv` under `.mongodb.net` without a port | Read access to selected collections or views and permission to list authorized collection names                                                                             |
| Cloudflare D1 | Cloudflare account ID and database UUID                                            | [D1 Read](https://developers.cloudflare.com/api/d1/methods/query/) token scoped to the intended account. Verify whether the token can reach other databases in that account |
| SQLite        | Node only, with a registered snapshot filename                                     | Read access to an operator-prepared snapshot containing only the intended data                                                                                              |

SQL and MongoDB require a username, password, database name and verified TLS. When pasting a URL, percent-encode reserved characters in the username and password. SQL accepts only the optional `sslmode=require` setting. MongoDB accepts only `authSource`. The single-server form uses a direct connection. Atlas discovery uses SRV records. Numeric IPs, local destinations and arbitrary driver options are refused. Node checks addresses during socket resolution. Workers rely on the platform's public socket restrictions. D1 uses the fixed Cloudflare HTTPS query endpoint and rejects redirects.

For a provider that requires private networking, special driver options, client certificates or a fixed source IP, deploy the isolated runner in an appropriate network. Keep inbound and outbound access limited to the required services. Avoid widening a provider firewall just to make a preset work.

## Inspect and scope reads

Inspection returns object names, field names and scalar types to the owner. SQL inspection reads the schema. MongoDB computes field names and BSON types on the server from up to eight documents in each of up to 32 collections, considering the first 64 keys per document. It omits ambiguous, unsupported and all-null fields. Empty collections or fields absent from this sample may be missing. Document values stay at the source during inspection.

Discovery considers up to 512 metadata rows and returns up to 64 objects with 32 fields each. The owner can select up to 32 objects per connection. Use ASCII names of up to 63 characters starting with a letter or underscore. Avoid reserved JavaScript property names and case collisions. Supported types are string, number and boolean. Use a reporting view to expose nested data, ObjectIds or large integers as text. SQL fixed decimals in PostgreSQL and MySQL stay as text.

Choose a row scope before publishing reads.

- **Tenant field** applies an exact, fixed text match to every read. The field must exist on every selected object. It cannot be returned or overridden by a caller.
- **Database role only** exposes every row that the configured login can read in the selected objects. Use this only after checking grants, view ownership and row-level policies. All callers use the same database identity. A Supabase connection does not impersonate a signed-in Supabase user. This option is available only for a direct connection with one grant.

Save only the required fields, filters and operations. Review tool permissions separately and test with an agent that has the intended access. Reads use bound values and fixed operations. SQL declarations and returned value types are checked at execution. Incompatible schema changes require owner review. Each driver call has a five-second deadline and shares a limit of two active calls per source per process or Worker isolate. A read returns at most 200 rows and a 128 KiB MCP response. A client timeout cannot confirm that a remote provider stopped processing. Check the invocation trace before retrying.

## Register SQLite snapshots on Node

1. Create a dedicated directory outside the gateway state volume. Set `DATABASE_SNAPSHOT_ROOT` to its absolute path and restart the Node gateway. Keep this tree read-only for the gateway process. Only the operator should be able to change it.
2. Identify the exact authenticated gateway owner subject. Hash its UTF-8 bytes with SHA-256, without a trailing newline. Use the lowercase hexadecimal digest as the subdirectory name. On Linux, the following command prints the digest when `OWNER_SUBJECT` holds the subject.

   ```sh
   printf '%s' "$OWNER_SUBJECT" | sha256sum | cut -d ' ' -f 1
   ```

3. Place a consistent, checkpointed backup under `<root>/<digest>/orders.sqlite`. Use a regular file and a real directory. Symlinks are refused. Keep active databases, WAL files, uploads and gateway secrets outside this tree.
4. In the dashboard, supply only `orders.sqlite`. A filename consists of 1–64 ASCII letters, digits, underscores or hyphens followed by `.db`, `.sqlite` or `.sqlite3`. The gateway resolves it within that owner's directory for each inspection and read. SQLite runs in a separate, read-only child process with extensions disabled.

Workers and Node deployments without an absolute snapshot root can use SQLite through the isolated runner.

## Validate a deployment

Run the [adapter conformance tests](database-adapters.md#run-the-conformance-tests) for local fixtures. Before relying on a hosted provider, test its real certificate chain, connection mode, metadata permissions and row policies with a disposable read-only account. Confirm that an authorized read returns only the intended fields and rows, that a second tenant cannot read them and that revoked credentials stop working. Local D1 emulation cannot verify a provider API token or account permissions.

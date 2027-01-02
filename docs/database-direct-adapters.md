# Direct database connections

Open **Databases** in the dashboard and choose a connector. A dedicated read-only account is safest; a read-write login also works (see [connection URLs](#connection-urls)). The owner enters connection details in the setup form, and saves. Step 2 is preset: tables are ticked without fields that look like secrets, every row the login can read is in scope, and **Save and turn on** approves the tools of the [access level](#access-levels) you chose. Check the list, because the name filter cannot know every sensitive column. The database provider still controls login, TLS, network access and grants.

A direct connection runs the [database runner](databases.md) protocol inside the gateway. The gateway stores the source and its credentials in the encrypted credential record. Use the [isolated runner](database-adapters.md) when the credentials must stay outside the gateway, the source is private, or the gateway restricts destinations to an explicit list of hosts. Keep secrets out of MCP tool arguments, agent sessions, screenshots and logs.

## Connection requirements

| Connector     | Direct target                                                                         | Recommended grant                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL    | Public DNS name or IPv4 address, any port                                             | Schema usage and SELECT on chosen reporting views in `public`                                                                                                               |
| Supabase      | PostgreSQL database or pooler, any port                                               | Dedicated reporting role with access to the intended rows. Avoid the service role, owners and roles with `BYPASSRLS`                                                        |
| MySQL         | Public DNS name or IPv4 address, any port                                             | SELECT on chosen tables or views in the named database. The adapter uses MySQL 8 read-only transactions and execution limits                                                |
| MongoDB       | Single server on any port, or Atlas `mongodb+srv` under `.mongodb.net` without a port | Read access to selected collections or views and permission to list authorized collection names                                                                             |
| Cloudflare D1 | Cloudflare account ID and database UUID                                               | [D1 Read](https://developers.cloudflare.com/api/d1/methods/query/) token scoped to the intended account. Verify whether the token can reach other databases in that account |
| SQLite        | Node only, with a registered snapshot filename                                        | Read access to an operator-prepared snapshot containing only the intended data                                                                                              |

SQL needs a username and database name; a password is optional for servers that allow that. MongoDB needs a database name and accepts a server without authentication. Numeric IPv6, private and local destinations are refused. Node checks addresses during socket resolution (literal IPv4 addresses are checked before connecting). Workers rely on the platform's public socket restrictions. D1 uses the fixed Cloudflare HTTPS query endpoint and rejects redirects.

## Connection URLs

Percent-encode reserved characters such as `#`, `/` and `?` in the username and password. Options the gateway does not use (`channel_binding`, `pgbouncer`, `retryWrites`, `appName` and so on) are accepted and never passed to a driver.

| SQL URL says                                          | Transport                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------- |
| nothing, `sslmode=require`, `verify-full`             | TLS with a verified certificate and host name                       |
| `sslmode=verify-ca`                                   | TLS with a verified certificate chain                               |
| `sslmode=no-verify`, `sslaccept=accept_invalid_certs` | TLS without a certificate check                                     |
| `sslmode=prefer`, `allow`                             | TLS without a certificate check, then no TLS if that cannot connect |
| `sslmode=disable`, `ssl-mode=DISABLED`, `ssl=false`   | No TLS                                                              |

Without TLS, MySQL accounts using `caching_sha2_password` receive the password encrypted with a key the server sends. A MySQL server addressed by IP cannot pass `require` or `verify-full`: use its host name or `verify-ca`.

`require` stays verified, as node-postgres reads it, so saved connections keep their protection. For MongoDB, TLS is on unless the URL says `tls=false` or `ssl=false`; `tlsInsecure` and `tlsAllowInvalidCertificates` are honored. Only `authSource`, `authMechanism` (SCRAM), `replicaSet`, `directConnection` and the TLS flags reach the MongoDB driver. A seed list with several hosts is not supported: use one host or an SRV URL.

Workers cannot skip certificate checks on an outbound socket. `sslmode=no-verify` always fails there, and `prefer` means a verified certificate or else no TLS. On the hosted gateway a self-signed server therefore works only with `sslmode=disable` or `prefer` against a server that also accepts plain connections. Use a self-hosted Node gateway or a runner otherwise.

Every read runs in a read-only transaction (PostgreSQL, MySQL) or as a fixed read operation (MongoDB, D1, SQLite), whatever the login may do. Changes go through `db_insert`, `db_update`, `db_delete` and `db_execute` only, which a connection has only at a level that allows them.

## Access levels

| Level                         | Agents can                                                                             | Needs                                    |
| ----------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------- |
| Full access (new connections) | Everything below on every table, change or remove tables, `db_query` and `db_execute`  | No tenant field. SQLite: `db_query` only |
| Read and change picked tables | `db_insert`, `db_update`, `db_delete` on the shared tables, refused past the row limit | Structured reads. Not SQLite             |
| Read only                     | Read                                                                                   |                                          |

Change the level on the database page under **What agents can do**. Connections made before this
existed stay read-only until you do. Tick **Ask me before any change** to approve each write; an
account that is not in automatic mode is asked anyway. A read-only database login blocks changes
whatever the level.

Full access reads every column the login can, including password and token columns (results mask
columns with secret-looking names, which a renamed column evades), and can drop tables. D1
statements and schema changes are not rolled back. MySQL counts only the rows a statement itself
reports, not those of procedures, triggers or cascades. Custom reads run in a read-only transaction,
but a login with rights to call functions that act outside the data (ending sessions, `dblink`) can
still do so: the obvious ones are refused by name, and a least-privilege login is the real limit.
MongoDB custom commands refuse `$out` and `$merge`. Lowering a connection from Full access keeps
every table readable. Keep backups.

**What agents ran** on the database page lists each call with its statement and parameters, kept
encrypted for 30 days; returned rows are not stored. **Saved queries** holds the statements an agent
saved with `save_as` and runs with `saved`. See [ADR 0094](adr/0094-agents-change-databases.md).

For a provider that requires private networking, special driver options, client certificates or a fixed source IP, deploy the isolated runner in an appropriate network. Keep inbound and outbound access limited to the required services. Avoid widening a provider firewall just to make a preset work.

## Inspect and scope reads

A failed test says which step failed (host name, connection, TLS, login, database, permission or time limit) from a fixed list. The audit trail keeps that word and the driver's short error code, never its message.

Inspection returns object names, field names and scalar types to the owner. SQL inspection reads the schema. MongoDB computes field names and BSON types on the server from up to eight documents in each of up to 32 collections, considering the first 64 keys per document, up to 2,048 fields in all. It omits ambiguous, unsupported and all-null fields. Empty collections or fields absent from this sample may be missing. Document values stay at the source during inspection.

SQL discovery considers up to 8,192 columns and returns up to 256 objects with 32 fields each. One connection can hold all 256. Use ASCII names of up to 63 characters starting with a letter or underscore. Avoid reserved JavaScript property names and case collisions. Supported types are string, number and boolean. Use a reporting view to expose nested data, ObjectIds or large integers as text. SQL fixed decimals in PostgreSQL and MySQL stay as text.

Every connection has a row scope. The console presets **All rows this login can see** (the database role only); change it under **More options**.

- **Tenant field** applies an exact, fixed text match to every read. The field must exist on every selected object. It cannot be returned or overridden by a caller.
- **Database role only** exposes every row that the configured login can read in the selected objects. Use this only after checking grants, view ownership and row-level policies. All callers use the same database identity. A Supabase connection does not impersonate a signed-in Supabase user. This option is available only for a direct connection with one grant.

Save only the required fields, filters and operations. Review tool permissions separately and test with an agent that has the intended access. Reads use bound values and fixed operations. SQL declarations and returned value types are checked at execution. Incompatible schema changes require owner review. Each driver call has a five-second deadline and shares a limit of two active calls per source per process or Worker isolate. A read returns at most 200 rows and a 128 KiB MCP response. A client timeout cannot confirm that a remote provider stopped processing. Check the invocation trace before retrying.

A connection can instead share **all tables**, which has no table count. It stores no object list: `db_list_objects` pages through table names (`search`, `after`), and `db_describe`, `db_select` and `db_find` read the named table's columns when called. Tables created later are included. Columns whose names look like passwords, tokens or keys are never returned or filtered on, a tenant scope still applies (only tables with the tenant column are read; SQL databases also list only those), and saved lookups are not available. Choose it only for a login that should read everything it can reach.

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

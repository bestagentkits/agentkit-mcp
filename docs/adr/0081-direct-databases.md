# ADR 0081 — Owner-managed database connections

Accepted. Extends [ADR 0078](0078-databases-over-mcp.md) for owners who trust the gateway with
a reporting login. Its isolated runner remains available.

## Context

A dashboard owner with a public reporting database should be able to publish a read without
running another service. An installation with a private database may need the credentials
and driver to stay in its own network.

## Decision

Expose a separate **Databases** area over the existing connection, catalog, policy and
observability models. The owner chooses the trust boundary. Direct setup seals source,
read definition, row scope and an internal grant in the owner-bound credential record.
A logical connection URL identifies this mode and is never fetched. Only the database
management routes can create or revise the sealed binding.

A runtime advertises the supported engines. Direct reads dispatch to the existing runner
protocol in the gateway. The driver checks the source, grant and selected fields. Preserve
the original network runner path for all other database connections. A database role can
enforce row visibility on its own only after an explicit choice during direct setup.
Otherwise the server binds the tenant and the caller cannot change it.

Review and invoke through the existing catalog. The playground calls MCP with an independent
access token for the signed-in subject. It cannot execute with the browser management cookie.
Rotate credentials only for the same destination. Guard updates against concurrent changes,
expire approvals, quarantine tools and refresh the catalog after changes.

## Consequences

The gateway and its credential keyring become trusted for direct logins. The gateway bundle
now includes driver code. Workers support public network targets and D1, while self-hosted
Node also supports administrator-registered owner-specific SQLite snapshots. The [adapter
guide](../database-direct-adapters.md) describes the limits. Returning to a release without
direct support requires disabling these connections first and keeping the isolated runner
for any reads that should remain available.

## Amendment: ports, TLS modes and logins

The first release limited ports to a few per engine, refused every URL option but
`sslmode=require` and required a password. Real provider strings failed on all three.
Any port and any `sslmode` are now accepted, unknown URL options are ignored without reaching
a driver, and the login is the owner's choice. A port list added little protection: the
destination must still be a public address, only the signed-in owner can inspect a source and
errors carry no network detail. An owner who asks for an unverified or unencrypted connection
gets one, with a warning in the console; a URL that says nothing stays verified. Reads remain
fixed, read-only operations, so a read-write login adds no write tool. It does raise what a
stolen keyring or a driver flaw could do, which is why a read-only login stays recommended.

## Amendment: a ready preset for direct setup

Ticking every field and then approving each tool kept owners from a first result. For direct
connections the console now preselects the tables, leaving out backup or scratch tables and
fields whose names look like passwords, tokens or keys, and preselects every row the login can
read. **Save and turn on** creates the connection and then approves its tools by fingerprint, with
the same owner session and route as a manual approval. The gateway rules do not change: new tools
still arrive quarantined, so API and MCP callers approve on their own, and a failed approval
leaves the tool off. Runner connections keep manual review, because their definitions come from
another machine. The name filter is a convenience, not a boundary: database grants and views are.

A connection holds up to 256 tables, as many as discovery returns, with a 1 MiB definition; the
earlier limit of 32 left most of a real schema out. **Select all** includes backup tables too.

## Amendment: sharing every table

A connection may store the scope "all tables" instead of an object list, because any stored list has a maximum size. The schema is read at call time, so tables added later are readable and the approved tool schema takes the table name as a string. The column-name filter for secrets is then applied at call time and is the only column restriction besides the database login. It stays opt-in, and only a sealed direct binding may use it.


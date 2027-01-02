# 0094. Agents change databases and run their own queries

Status: accepted (2027-01-02, [#625](https://github.com/bestagentkits/agentkit-mcp/issues/625)).
Amends the read-only rule of [ADR 0078](0078-databases-over-mcp.md),
[ADR 0081](0081-direct-databases.md) and [ADR 0090](0090-database-reads-in-batch-and-code-mode.md).

## Context

A database connection could only be read, with lookups the owner defined or structured reads of the
tables they picked. The owner asked for agents to add, change and delete data, to change or remove
tables, to write and run their own queries, with full logs and saved queries, on by default and with
approval when wanted.

## Decision

1. **Three access levels**, decided by the tools in the sealed binding. _Read only_; _read and
   change the picked tables_ (`db_insert`, `db_update`, `db_delete`); _Full access_ (every table,
   role-only scope, plus `db_query` and `db_execute`). New connections start on Full access. A
   connection that exists stays as it is until its owner changes the level in the console. A tenant
   scope rules out Full access, since a caller's statement cannot be held to one tenant. A SQLite
   snapshot is read-only.
2. **Structured writes** run in one transaction on base tables (MySQL: InnoDB), refuse password,
   token and key columns, and roll back when more rows match than `limit` (default 1, at most 200).
3. **Custom statements** are one statement each. `db_query` runs in a read-only transaction or an
   equivalent wrapper. `db_execute` may change data and structure; it rolls back past `maxRows`
   (default 100) where the engine can: PostgreSQL counts what the transaction really changed, MySQL the
   rows the statement reports, MongoDB the documents its filters match beforehand. D1 raw statements and schema changes cannot be rolled back.
   Columns whose names look secret are masked in answers, which a renamed column evades: Full access
   reads whatever the login can, and the console says so.
4. **Approval** uses the account's permission mode and policies; "ask before changes" adds a rule per
   write tool. The arguments of a held write are sealed so the person sees what they approve, and the
   agent repeats the call. A write that cannot be sealed, or that a code run makes after it read a
   database, is refused.
5. **A write is never replayed.** When the outcome is unknown the answer is `write_uncertain`.
6. **Call log and saved queries.** Each database call is logged before it is sent: tool, client,
   statement and parameters, outcome, row count and time. Statements are sealed under the owner,
   kept 30 days (a very long call is cut short; expired entries are deleted as database calls are made),
   and never include returned rows. An agent can save a statement that succeeded
   (`save_as`, up to 100 per connection) and run it again (`saved`); the gateway swaps it in before
   policy and approval see the call. Removing the connection removes both.

## Consequences

This replaces "database values are never stored" for arguments only: what an agent writes or filters
on is now kept, sealed, for 30 days. Rows returned are still never stored. A gateway or runner that
is compromised, or an agent that is misled by text in a row, can now destroy data within what the
login allows. The database's own grants and backups are the limit: use a read-only login to rule out
writes. `tools/list` does not grow (ADR 0091). A database call costs three more D1 queries.

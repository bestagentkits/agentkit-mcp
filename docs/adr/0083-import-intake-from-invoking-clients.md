# ADR 0083: an invoking client may bring a new collection in

Status: accepted (requested by the owner, 2026-12-31). Amends [ADR 0005](0005-separation-of-duties.md).

## Context

The usual assistant connector holds `mcp:invoke` and `mcp:manage`, so every change is refused,
including preview. An owner could not ask their assistant to add an API.

## Decision

Such a token (never a service principal) may `POST /connections/rest-import/preview` and
`/apply`, which create a **new** collection, from an inline document or a public OpenAPI URL.
Every operation starts quarantined until a person approves it from another client, credentials
are refused, and only one environment may be created: an approval covers every environment a call
may pick, so a second host could hide beside the one the owner checked. Previews are audited. Changes to an existing collection stay refused: they could retarget a credential.

## Consequences

An agent steered by untrusted content can add inert collections (within the connection cap and the
`api_mutation` limit) and make the gateway fetch a public URL it chooses. Before approving, the
owner should check the base URL, which is where a credential they add would be sent.

## Approving on the console

The owner signed in to the gateway's own console (the built-in sign-in's console, or `CONSOLE_OAUTH_CLIENT_ID`) may approve their own
imports and edits, one or up to 25 at a time (`POST /connections/{id}/tools/bulk`). In the console this is the
operation's on/off switch: turning it on approves what it shows. That client is
a person's hands: a token with `mcp:invoke` can approve nothing, and every other client still cannot
approve what it changed. The residual risk of ADR 0005 stands: whoever can mint a console token can
both edit and approve.

Update: [ADR 0084](0084-new-reads-run-without-review.md) switches on newly added read operations; the
rest still waits for approval.

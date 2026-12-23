# ADR 0056: An API an agent drafts runs at once in Automatic mode

Status: accepted for [#286](https://github.com/bestagentkits/agentkit-mcp/issues/286) on 2026-12-23
by the owner-directed run that implemented it, under the owner's direction that nothing waits for a
person unless the owner turns review on. It amends decisions 1 and 7 of
[ADR 0037](0037-api-vault-agent-authoring.md) and the first-credential rule of
[ADR 0034](0034-api-vault-collections-and-discovery.md). It is the API half of what
[ADR 0055](0055-agent-functions-in-automatic-mode.md) does for functions.

## Context

An agent that read an API's documentation could draft a collection, but a person had to save it from
another client, approve every operation, enter the key, and approve every operation again, because the
key's placement is part of each fingerprint. In an account in Automatic mode
([ADR 0050](0050-automatic-permission-preset.md)) the same agent can already connect an MCP server
whose tools run at once. The one step that needs a person is the key.

## Decision

1. **`api_draft_save` saves a draft as a new collection, and its operations run at once.** Only in an
   account in Automatic mode, for a person's or a delegated client, bound to the proposal's digest, with
   every check of an import: operation validation, destination policy, caps, one batch with its audit
   record and a version. The route the console uses decides, so both give the same answer. Exactly the
   definitions this save stored are approved, by fingerprint.
2. **Never into an existing collection.** Its key was entered for other operations. That save stays a
   person's, from another client, and what it adds waits in quarantine.
3. **Never from a source that held text which reads like an instruction.** Any entry in
   `suspiciousInstructions` brings back the whole flow of ADR 0037.
4. **Saving never attaches a credential.** The collection starts with none, and a call of an API that
   needs one answers `auth_required`, sends nothing, and names `api_credential_request`. A person types the
   key on a page that shows the destination.
5. **The first key keeps the operations running.** When a person sets the first credential of the active
   environment for the host it goes to in Automatic mode, an operation that runs at that moment exactly as
   stored stays approved under its new fingerprint. One that waits or that the owner holds stays so. Every other change
   (another destination, other header names, a removal) still quarantines, as does a first key in a
   collection shared with a workspace, whose approvers decide, or one routed to a device.
6. **Review mode is unchanged**: a person saves from another client and approves each operation, and a
   first credential quarantines.
7. **A test of a draft still asks.** `api_draft_test` may lend a stored credential to an operation nobody
   saved. In Automatic mode a new API does not need it: the collection is saved and an agent with
   `mcp:invoke` calls it.

## Rejected alternatives

- **Merging into an existing collection when nothing is overwritten.** One new operation under a stored
  key is enough for a hostile page to have that key used.
- **Approving whatever the collection holds when the key arrives.** An operation the owner held, or one
  edited after its approval, would run without the look it waits for.
- **Following every change of a binding in Automatic mode.** A moved destination gets no stored key
  ([ADR 0034](0034-api-vault-collections-and-discovery.md)), but the operations were approved for the old
  one. That stays a person's decision.

## Consequences

- An agent steered by a hostile page can register a destination of its choice and send it what the
  agent itself knows, as it can with an MCP server it adds. It reaches no stored credential. The pattern
  check of decision 3 is an aid and not a boundary; decisions 2 and 4 are the boundary.
- The person who enters a key decides for every operation of that collection that runs, including writes.
  The request page shows the destination. A `deny` or `approve` rule still binds each call.
- `approval: automatic` on the audit record of the save, and `keptApproved` on that of the key, say what ran
  without a person's approval. Both are recorded with the change, just before the catalog is rebuilt; an
  operation changed in between still waits for a person.

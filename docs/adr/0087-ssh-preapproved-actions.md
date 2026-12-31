# 0087. The owner may let a named SSH task or restart run without asking

Status: accepted (2026-12-31, [#570](https://github.com/bestagentkits/agentkit-mcp/issues/570)).
Narrows one rule of [ADR 0079](0079-ssh-over-mcp.md): a write waits for a person unless the owner
gave a standing approval for that exact action.

## Decision

The preset is still to ask. On the console's SSH page the owner may, per grant, mark a named
`task.*` or `service.restart` of one service as running without asking.

- **Only what the runner fully fixes.** A task takes no arguments and a restart takes one granted
  service. Uploads, replacements and downloads carry caller-chosen paths or bytes and can never be
  pre-approved. The API schema accepts no other action.
- **Only a person, only in the console.** Allowing it needs a person signed in directly on the
  pinned console client, holding `ssh:manage` and `ssh:approve` and no `mcp:invoke` or SSH
  execution or file scope. Agents and delegated, service or enterprise principals cannot, and the
  requester's own client can never be the console.
- **Bound to a definition.** The approval stores a digest over the runner identity, target, OS,
  pinned host key, action catalog version, action id, service and, for a task, the digest of its two
  programs. The console sends back the digest the owner looked at; a different one is refused
  (`definition_changed`). At request time a different one asks again. The grant is bound to one
  runner, so re-pairing also starts over.
- **A brake stays.** A person approving each change also stopped loops, so a pre-approved request
  waits for a person while a run of that action on that server is open, for 5 minutes after one that
  left the gateway, for an hour after one ended `outcome_unknown`, and for as long as the last one
  that left is unknown. The pause is per server and action, so restarting one service also holds the
  others. The job insert checks this, the grant's rights and the runner's targets again.
- **An explicit idempotency key.** With nobody looking, the caller's key is the only thing that says
  a retry is a retry, so a pre-approved request without one is refused.
- **Revocable and stoppable.** "Ask me every time" needs the same scopes to change, and cancels work queued under the approval that has
  not left. Dispatch checks again that it still stands. Revoking or expiry of the grant, revoking
  or suspending the runner and the owner stop apply as before; a stop keeps the choice, and nothing
  runs while it holds.
- **Audited.** `ssh.preapproval.create` and `ssh.preapproval.revoke`. A job queued under one records
  `ssh.approval.preapproved` next to its request, its dispatch names the approval, and its receipt
  says `decision: preapproved` with who allowed it.

Permission mode does not apply to SSH: neither Automatic nor "review risky actions" adds or removes
a standing approval.

## Consequences

A client with a standing approval, including one steered by injected text, can repeat that task or
restart without a person once every 5 minutes until the grant ends or the owner takes it back.
Keep grants short and pre-approve only actions that are safe to repeat.

A restart is bound to the service alias. What unit that alias names is local helper policy on the
target: protocol v1 sends the gateway aliases only, so a changed unit does not ask again. Whoever
can edit that policy already administers the server.

The loosening route is replayed by the console proxy, like granting access and approving a request,
because the decision is made on this page. A script injected into the console could make it with the
owner's session.

## Rollback

The `0096_ssh_preapproval` migration is additive. An older gateway ignores the table and asks every
time, except for a job already queued under an approval: stop all agents before rolling back.

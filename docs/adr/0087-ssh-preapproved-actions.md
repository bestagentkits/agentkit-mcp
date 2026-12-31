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
- **It steps aside.** The request waits for a person while another run of that action on that
  server is open, and after the last one ended `outcome_unknown`, until an approved run finishes.
- **An explicit idempotency key.** With nobody looking, the caller's key is the only thing that says
  a retry is a retry, so a pre-approved request without one is refused.
- **Revocable and stoppable.** "Ask me every time" cancels work queued under the approval that has
  not left. Dispatch checks again that it still stands. Revoking or expiry of the grant, revoking
  or suspending the runner and the owner stop apply as before; a stop keeps the choice, and nothing
  runs while it holds.
- **Audited.** `ssh.preapproval.create` and `ssh.preapproval.revoke`; each job queued under one
  names it in its audit record and receipt, with `decision: preapproved`.

Permission mode does not apply to SSH: neither Automatic nor "review risky actions" adds or removes
a standing approval.

## Consequences

A client with a standing approval, including one steered by injected text, can repeat that task or
restart, one at a time, within the tool rate limit until the grant ends or the owner takes it back.
Keep grants short and pre-approve only actions that are safe to repeat.

A restart is bound to the service alias. What unit that alias names is local helper policy on the
target, which the gateway cannot see; whoever can edit it already administers the server.

The loosening route is replayed by the console proxy, like granting access and approving a request,
because the decision is made on this page. A script injected into the console could make it with the
owner's session.

## Rollback

The `0096_ssh_preapproval` migration is additive. An older gateway ignores the table and asks every
time, except for a job already queued under an approval: stop all agents before rolling back.

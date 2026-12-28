# 0076. Personal model keys for Swarm

## Status

Accepted for #454. See [ADR 0029](0029-gateway-managed-opencode-go.md) for subscription ownership.

## Context

A person should be able to start a run using their own provider account on a hosted
gateway. Giving a key to an agent would expose it to tools and workspaces. A shared
subscription would let one person spend another person's quota.

## Decision

The console's management grant lets the owner verify, select, replace and remove
personal keys. Verification uses the fixed provider endpoint without following
redirects. A failed check leaves the old key in place. Saving changes both the key
and the selection in an audited transaction. Keys are sealed with the gateway
keyring and bound to owner, provider and a fresh random credential ID.

Only the configured OpenCode Go subscriber can use that provider. Subscription
device reports, Decision Layer credentials and Swarm keys have separate purposes.
No change to a quota report can authorize a model call.

The run pins the provider, model and credential ID. The runtime requests the
credential through a private Worker service binding at inference time. The gateway
checks the active run, owner, deadline, provider and pinned ID. The model client
needs the plaintext transiently. No agent prompt, sandbox, event or run record
receives it.

## Consequences

Changing the selected provider affects new work. Replacing or deleting a key
invalidates references held by existing runs. Requests already sent can finish.
There is no retry with an operator key on failure. A runtime without the private
binding cannot start work with a personal credential. Keep the encryption keyring
available until all dependent keys are replaced or removed.

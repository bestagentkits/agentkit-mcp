# ADR 0055: Functions an agent writes run at once in Automatic mode

Status: accepted for [#286](https://github.com/bestagentkits/agentkit-mcp/issues/286) on 2026-12-23
by the owner-directed run that implemented it, under the owner's direction that nothing waits for a
person unless the owner turns review on. It amends decisions 3 and 7 of
[ADR 0043](0043-api-vault-functions.md). API drafts keep
[ADR 0037](0037-api-vault-agent-authoring.md) until their own change.

## Context

Automatic is the preset ([ADR 0050](0050-automatic-permission-preset.md)): an agent may already make
every call the owner's rules do not hold or refuse. A function is a program over those same calls, yet
each version waited for a person on another client, so an agent could not write a small tool and use it
in the same run.

## Decision

1. **A valid version is callable when it is saved.** In an account in Automatic mode, on a deployment
   that also has Code Mode on (`GATEWAY_CODE_MODE_ENABLED`), `saveVersion`
   stores the version `approved`, in the same statement that writes it, whoever saves it: an agent with
   `mcp_propose_function`, or a management client. Every check of a save stays: the definition, the
   schema subset, credential-shaped values, the caps, and `breaking_change` within a major.
2. **A function adds no authority.** Each nested call stays a call of `invokeTool` with the rights of
   whoever runs the function, at that moment: rules, limits, scopes and audit. Rules and exposure
   profiles belong to the account, so what one of its agents wrote reaches nothing in another's hands
   that the writer could not reach itself. The exception is an organization's client
   ([ADR 0018](0018-enterprise-managed-authorization.md)), whose role narrows the servers: its versions always wait
   for a person, and it cannot roll back. A tool the owner holds or refuses stays held or refused.
3. **Undo is one step.** `mcp_rollback_function` (`mcp:invoke`) goes back to the previous approved
   version, or to a named one, and withdraws the later ones (the only one, when there is no earlier), which also stops their runs before the next
   nested call. It is charged as a change and audited, and a withdrawn version can be saved again.
4. **Review mode is unchanged.** A version waits for a person on another client, no tool approves, and
   an agent cannot roll back (`review_mode`), because that would withdraw what a person approved. Turning
   review on does not stop functions that already run; from then on each of their calls asks like any
   other call of that account.
5. **Who approved is visible.** `approval` on a version is `automatic` or `person`. It is derived from
   the recorded decider, which is the author only for an automatic one: a person can never approve a
   version from the client that wrote it.
6. **Service clients** follow their owner's setting in the token
   ([ADR 0052](0052-service-agent-access-in-the-token.md)): under Automatic they may save functions, in
   any other case saving stays refused, because no person could approve.
7. **Code Mode decides whether agents may run their own code.** An operator can offer functions with
   Code Mode off precisely so that only reviewed code runs (ADR 0043, decision 4). That promise stays:
   there every version still waits for a person, whatever the account's mode. The hosted gateway has both on.

## Rejected alternatives

- **Running an unreviewed version only for the client that wrote it.** The person's own agents share
  their rights, so it would protect nothing between them, and a function would vanish when an agent signs in again
  under a new client id.
- **A separate setting for functions.** One mode decides; a person who wants to see code first turns
  review on.
- **Withdrawing automatic versions when review is turned on.** It would break running work without
  making any call safer: the calls themselves ask from then on.

## Consequences

- An agent steered by untrusted content can store code and a description that another agent of the same
  account reads and runs later. It gains no rights by it, but it persists. The version list, the audit log,
  rollback and review mode are the answer; a `deny` or `approve` rule on a tool binds functions too.
- Proposals that waited before an account became automatic keep waiting for a person. Saving the same
  definition again makes it callable.

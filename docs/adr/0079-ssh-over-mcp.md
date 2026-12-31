# 0079. A paired runner carries out scoped SSH jobs

Status — on for the hosted gateway; self-hosted gateways opt in through `MODULES`. Rollout tracked in [#517](https://github.com/bestagentkits/agentkit-mcp/issues/517).

## Boundary

The gateway cannot route to a customer's private servers. The owner installs an outbound
[Linux runner](../../apps/ssh-runner/README.md) in each trust zone. Only its protected local
configuration contains the destination address, SSH identities, helper policy and SFTP accounts.
Every connection checks the independently pinned OpenSSH host key. A changed pin blocks the local
target and a signed mismatch report suspends the runner, revokes its grants and interrupts other
jobs on it. Verify the new identity out of band, revoke the suspended runner and pair a new
identity. Changes to the local configuration or credential public keys require new pairing.

The independent `ssh` module needs `gateway`, required OAuth, a pinned console client,
SQL audit evidence and data encryption keys. It shares the owner's stop switch and the scheduled
purge. The HTTP device adapter still accepts only `http.request`. SSH exposes neither a generic
shell nor forwarding, terminals, environment overrides, direct target URLs or fleet operations.
The runner trusts its gateway to authorize and describe jobs. Keep the gateway, deployment
identity, pinned issuer, target administrator and runner under separate operational controls.
The runner independently enforces its own narrower allowlist even if the gateway is compromised.

## Protocol v1

Transport is outbound HTTPS. Cleartext is limited to literal loopback for local development.
The [OpenAPI contract](../openapi.yaml) describes each `POST /api/v1/ssh/runner/{operation}`.
Use integer Unix seconds in `X-SSH-Time`, a fresh random 24-byte nonce in `X-SSH-Nonce`,
and the Ed25519 public key in `X-SSH-Key`. Sign the exact UTF-8 bytes of
`ak-ssh-v1\n{operation}\n{time}\n{nonce}\n{body}` and send the signature in
`X-SSH-Signature`. Key, signature and nonce use unpadded base64url. The time tolerance is less
than 60 seconds in either direction. Single-use registration consumes the hashed code and
subsequent operations reserve each nonce for 125 seconds. A retry signs a fresh proof.

1. `pair` submits a 10-minute one-use code and one to 64 locally verified targets. The person
   checks the SHA-256 digest of the runner identity independently in the console and activates it.
   Per owner, each active `targetId` resolves to only one runner. The manifest is immutable.
2. The owner selects a client, target, actions, service aliases, per-root rights and expiry.
   The [scope registry](../auth-contract.md#ssh-authorization) describes the second layer.
   Tool inputs accept only aliases and typed parameters. Search returns granted intersections,
   including last contact and the 90-second online indicator.
3. A proposal contains the effect, exact target and parameters. A preview needs no key. Without
   one, an approval-gated request that matches a job still open is that job, and after it finishes
   the gateway derives a new key; a pre-approved run requires the caller's own. The request hash includes issuer, subject, client, OAuth grant, grant row,
   runner, target, tool, arguments and version. The dispatch digest additionally binds job ID,
   creation instant and sealed plan contents, including host pin and any source digest.
   Reusing the same key with the same request returns that job. A changed request conflicts.
   Deduplication lasts through receipt retention. Never reuse a key for a different intent.
4. Diagnostics queue immediately. Exports, uploads, tasks and restarts wait for a different,
   console-bound client to approve the immutable job, even in automatic mode. The one exception is
   a task or restart the owner pre-approved ([ADR 0087](0087-ssh-preapproved-actions.md)), which
   still waits while a run of it is open and for a while after one, longer after an unknown outcome.
   A conditional transition consumes the decision once. Approval and queue time together are bounded
   by ten minutes and the grant expiry. The owner can deny or revoke at any stage. A pending job
   answers with `approvalUrl` and `expiresAt`, and `ssh_get_job` can wait up to 25 seconds.
   An app holds one grant per server. Granting again revokes it and creates the new one in one
   transaction, with exactly the rights chosen then: its unfinished jobs and standing approvals end
   as on a revoke, both changes are audited, and a refused replacement leaves the old grant.
5. `poll` offers just a job ID and digest. `confirm` rechecks state, grant, stop, deadline,
   decision and source, then commits dispatch and audit atomically before returning any plan.
   The runner also persists a local one-use marker before touching the target. Duplicate
   confirms cannot acquire another dispatch. A missing reply can leave an unexecuted job
   uncertain, an intentional cost of avoiding an automatic duplicate change.
6. `heartbeat` checks cancellation during execution. `result` binds evidence to the same
   identity, job and digest. Dispatch has at most 60 seconds. Cancelling before dispatch is
   definitive. Later requests may race an effect and cannot establish cancellation of a write.
   Loss of a result, expiry or revocation after dispatch leaves `outcome_unknown`. Ask for
   current status separately. A healthy service alone never proves who restarted it.

SQL batches enforce a conditional first write and durable evidence together. A failed state
guard aborts the batch. Interruption emits its own per-job event. Plans and answers are sealed
with the configured data key and owner/job context. Answers are readable for an hour and the
sweeper clears expired content. A durable receipt keeps only identifiers, the digest, times,
decision, certainty, trace correlation and bounded verification vocabulary through audit
retention. File objects have separate one-hour expiry, owner/grant checks and purge. Host
administrators must protect the object store and backups. Raw data can reach the requesting
agent and its provider. See the [threat model](../threat-model.md#ssh-over-mcp).

## Adapter contract and conformance

An adapter supplies an OS-specific `disk`, `status` and `restart` implementation for the
fixed helper, plus a typed action catalog. It must check read-only prerequisites before
pairing, enforce its allowlist locally and return bounded verified observations or a closed
failure code. The v1 services are `service.status` and `service.restart`, keyed by a local
service alias. `system.summary` and `disk.usage` take no service. A new operation requires an
input schema, versioned effect policy, preflight, deadline, recovery semantics and fixture.
Unsupported actions must stay unavailable. The owner can remove unavailable capabilities and
pair again. ACLs still govern every operation and a read-only probe cannot guarantee a write.

Linux SFTP requires an account per server-enforced jail and trusted parent directories.
Use a dedicated filesystem with no outside hard links, writable mount topology or untrusted
writers. Path checks alone cannot prevent an administrator racing a path replacement.
Reads are UTF-8 snippets up to 64 KiB from a regular file of at most 1 MiB. Listings return
at most 100 visible entries. Downloads and uploads use the authenticated transfer API, content
inspection and SHA-256 verification. Creates require the OpenSSH hard-link extension and an
absent destination. Standard SFTP stays create-only.

### Optional managed roots and local tasks

The optional `backend: "managed"` root works through a [dedicated forced file helper](../../apps/ssh-runner/managed-files.md)
on Linux and Windows. Windows roots require this backend. The operator ensures the helper
is the exclusive writer. A root lock protects the content check and same-directory rename.
Both read and write scopes and explicit read, write and replace rights are required.
The immutable approved plan binds the previous content SHA-256 and the source SHA-256.
A stale version fails before publication. A replacement receipt requires present → replaced
and the approved content digest. Old grants never acquire this right implicitly.

A [local task](../../apps/ssh-runner/tasks.md) has an exact `task.<alias>` action and a pin
in `taskDigests`. A read-only preflight checks both program digests. The server takes the
pin from the paired manifest. Agent input cannot set it. Every task is a write. The runner
checks the pin and the helper checks the installed programs before execution. Success
requires ready → verified after the independent post-check. Both additions are optional.
Deploy the gateway before pairing a new runner. Revoke new grants and runners before a
rollback, then restore the older configuration and pair again.

Run `node scripts/ssh-conformance.mjs` from the workspace. It exercises a synthetic issuer,
signed runner, Node HTTP, Worker handler and a trace-enabled payload-capture profile. The
[runner guide](../../apps/ssh-runner/README.md) covers the real OpenSSH fixtures. Every new
adapter needs evidence for identity changes, denied capabilities, link handling, bounded
output, revoked access, interrupted changes and verified postconditions. Keep the tested
platforms distinct from cross-compiled builds.

## Rollout and rollback

Apply the additive `0094_ssh` schema on startup. Enable SSH on staging with a compatible
issuer and a dedicated OAuth console client. Verify protected resource discovery, read-only
inspection, explicit approval, duplicate confirmation, revoke, owner stop and recovery on
disposable targets before promotion. For an incident, stop all agents first, revoke runners,
stop their daemons and remove `ssh` from `MODULES`. Restore the preceding gateway build if
needed. Retain audit and runner markers. Finish the scheduled purge of temporary objects
before planned deactivation or arrange equivalent deletion in the private store. Rotate
target credentials separately if the runner itself was compromised.

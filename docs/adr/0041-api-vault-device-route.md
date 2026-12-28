# ADR 0041: The device route for REST connections (API Vault, P4)

Status: accepted for the API Vault epic's device slice on 2026-12-17 by the owner-directed run that
implemented it. It builds on [ADR 0033](0033-api-vault-rest-execution.md) to
[ADR 0039](0039-api-vault-sharing-and-limits.md) and ships behind its own flag,
`API_VAULT_DEVICE_ENABLED`, off by default and refused at startup without `API_VAULT_ENABLED` and a
valid `API_VAULT_DEVICE_GRANT_KEY`. The device side (the `ak` runner) is a separate change in the
AgentKit CLI; this ADR is its specification, and
[`docs/conformance/api-vault-device-protocol.json`](../conformance/api-vault-device-protocol.json)
holds the byte-level vectors it must reproduce. The owner may revise any decision below before an
operator turns the flag on.

## Context

A cloud-routed REST connection keeps its credential sealed on the gateway
([ADR 0033](0033-api-vault-rest-execution.md)). Some credentials must never leave the person's
machine: the API is reachable only from it, the organization forbids storing the key in a hosted
service, or the person already keeps the key in AK Vault (`ak secrets`) and does not want a second
copy. The person still wants the gateway's governance (discovery, profiles, policy, quarantine,
approvals, limits, audit and history) for those calls, and the agent's tools, arguments and results
must be the same wherever the call runs. The route itself is no secret: a device call that cannot
run says so (`device_offline`, `timeout` with an unknown outcome), and its audit and history name
the device. A device that answers calls is also a new way in: it must not become a general remote shell,
a stolen device key must be revocable at once, and an offline device must never make the gateway
send the call itself.

## Decision

1. **One route per connection.** A REST connection runs either `cloud` (the default) or `device`,
   set with `PUT /api/v1/connections/{id}/route`
   ([`rest-api-devices.ts`](../../packages/core/src/modules/gateway/rest-api-devices.ts)). A device
   route names one active device of the owner, a secret scope and, per environment, an AK Vault
   reference (`akvault://NAME`, the form `ak` already parses in
   `runtime/deploypolicy/secretref.go`) and its placement (the declared header, the environment's
   credential query parameter, or none). The placement must match the environment as it is now: a
   header placement names the declared credential header (a header no cloud credential may use,
   such as `Host`, `Cookie` or `Content-Length`, is refused; `X-Api-Key` and other ordinary headers
   are allowed), and a query placement is allowed only while the environment declares a
   `credentialQuery` of the same name. A literal secret is refused (`invalid_route`): only a
   reference is ever stored. `?dryRun=true` validates the route and answers what it would do
   (`route_changed`, `approvals_voided`, `operations_quarantined`, `catalog_rebuilt`) with nothing
   written ([ADR 0038](0038-api-vault-interface-parity.md) §4); refusals name their cause
   (`device_unavailable`, `invalid_route`, `insufficient_scope`). There is no automatic choice and no fallback: a device-routed call that
   cannot reach its device fails with `device_offline` and nothing is sent anywhere.
2. **The route is part of the fingerprint.** The operation binding gains `route` (runtime, device,
   scope, workspace, vault, reference and placement) only for a device route, so every existing
   cloud fingerprint is unchanged. Changing the route, in either direction, commits in one batch
   with the same statements as an environment write ([ADR 0034](0034-api-vault-collections-and-discovery.md),
   #183): held calls are voided, the edit is recorded, approvals of the old values are forgotten, and
   the catalog rebuild quarantines every operation until a person on another client re-approves the
   new fingerprint. Switching back to a value used before needs a fresh review too.
3. **Enrollment: the person's own token, an owner-bound key, a person's approval.** The `ak` runner
   generates an Ed25519 key, then calls `POST /api/v1/api-vault-device/enrollments` with the
   person's own token holding the person-only scope `api-vault:device` and a proof signed by that
   key. The gateway stores the public key (`api_devices`, `pending`, 10 minutes) and answers the
   device id and an enrollment code, which is the key id (base64url SHA-256 of the raw public key).
   The person approves on another client (`POST /api/v1/api-devices/{deviceId}/decision` with
   `approve` and the code, `mcp:manage`, a `user` principal whose token does not hold
   `api-vault:device`, never the enrolling client: `separation_of_duties`, `self_approval`). The
   approval names the key id, so a substituted key cannot be approved (`key_mismatch`). At most 20
   devices in use (active or with an unexpired enrollment) and 5 pending enrollments per owner
   (`device_limit`); expired enrollments and revoked devices do not count. An enrollment charges the
   owner's budget of 10 per hour and 30 per day (`429 rate_limited` with `retryAfter`). Expired
   enrollments are forgotten when the owner enrolls again and by the scheduled maintenance, which
   also drops devices revoked more than 30 days ago; a person may delete a revoked device or an
   expired enrollment at once with `DELETE /api/v1/api-devices/{deviceId}` (`409 device_in_use` for
   an active or still-pending one). Decisions, revocation and deletion accept `?dryRun=true`.
4. **Every device request is proven.** Besides the bearer token, each runtime request carries
   `AK-Device-Proof: v1 kid=<keyId> ts=<ms> nonce=<nonce> sig=<sig>`, an Ed25519 signature of the
   proof string (§ Client specification). The gateway checks the key id against the device's
   current key, a clock skew of at most 120 s and a nonce never seen in the last 300 s
   (`api_device_nonces`, inserted with `INSERT OR IGNORE` in the request's one batch), so a captured
   request cannot be replayed and a token alone cannot act as a device. A poll by an active device
   writes no nonce: its `ts` must be greater than the device's last accepted poll `ts`
   (`api_devices.poll_ts`, migration `0053_api_vault_device_poll`), so a replayed poll is refused
   (`device_proof_replayed`) with one row written per poll.
5. **The grant is HTTP-specific, signed, short-lived, single-use and bound.** For each call the
   gateway signs (Ed25519, key from `API_VAULT_DEVICE_GRANT_KEY`) a grant whose capability is fixed
   to `http.request` (never a shell or exec grant) and binds: owner, subject, device id and current
   key id, connection, operation, the reviewed fingerprint, environment, destination (origin, base
   path, method and path template), the exact request (URL without the credential, sorted
   lower-case headers, body digest), the digest of the call's arguments, the credential reference,
   scope, vault, workspace and placement, and limits (timeout, response bytes). Its `jti` is the job
   id, used once, and the runner refuses a grant whose `jti` is not the job it claimed
   (`job_mismatch`), so a grant cannot be replayed under another job; it expires at the claim deadline plus the start window, the operation timeout and
   5 s of slack. The gateway's public keys are at `GET /api/v1/api-vault-device/keys`; the runner
   pins them.
6. **Pull transport with a strict job state machine.** The device long-polls
   (`POST .../devices/{id}/poll?waitMs=`, at most 20 s and 10 reads) for `pending` jobs
   (`api_device_jobs`), claims one atomically (`UPDATE … RETURNING`), verifies the grant, then
   confirms `start` before it resolves or sends anything, and finally posts `result` (or `refuse`).
   Every transition is a compare-and-set: `pending → claimed → started → done`, or `refused`,
   `expired` (never sent) and `lost` (may have run). A job not claimed within 10 s, or claimed but
   not started within 5 s, ends `expired` and the call answers `device_offline` with
   `outcome: "not_sent"`. A started job that does not answer before the grant expires ends `lost`
   and the call answers `timeout` with `outcome: "unknown"`: the request may have reached the API.
   A `result` or `start` that arrives after the grant expired is refused (`409 grant_unavailable`);
   a started job past its grant's expiry ends `lost` when the device next polls, and the scheduled
   maintenance ends any left over (and expires unclaimed ones) in bounded batches, deleting ended
   jobs after an hour. Each device holds one poll lease at a time (`poll_until`): a second poll while
   one is open answers `429 poll_in_progress`, polls start at most once every 2 s per device, and at
   most 10 devices of one owner poll at once (`429 poll_limit`), each with `pollAfterMs`.
   The waiting invocation reads the job row at most 14 times with adaptive sleeps; an in-process
   wake-up shortens the wait on Node and is only a shortcut. The transport needs nothing but HTTP
   requests from the device, so it runs on Workers and Node alike.
7. **Secrets resolve only on the device, in their own scope.** `personal` reads only the owner's
   personal AK Vault entries and serves only the owner's own calls (a `user` or `delegated`
   principal, not through a workspace share). `organization` names a workspace the owner
   administers (`API_VAULT_SHARING_ENABLED` required, `sharing_disabled` otherwise) and the shared
   vault id; it serves calls in that workspace only, and the runner reads only the shared vault its
   local policy maps to that workspace. Whether the owner still administers the workspace is
   checked again at every call, not only when the route is set: once the owner is no longer an admin
   there, nothing is queued. Any other combination is refused before anything is queued
   (`secret_scope_refused`). A route that no longer matches its environment (the environment's
   `credentialQuery` changed, or it moved to another host, after the route was set) is refused at
   call time (`device_route_stale`), listed in `staleEnvironments` by `GET …/route` and in
   readiness, until the route is set again; setting it again quarantines the operations. A secret
   thus goes only to the host its route was set for
   ([ADR 0034](0034-api-vault-collections-and-discovery.md)). The gateway never receives the secret: jobs, grants, results, audit and
   history hold the reference only.
8. **Results are scrubbed, capped and audited, and never trusted for health.** The device strips the
   credential from the answer (body, headers, error text) before posting it, keeps it under the
   grant's byte cap and follows no redirect. The gateway applies its own response shaping again
   (header allow-list, size cap, projection, binary notice), writes the call's audit and history as
   for a cloud call, and audits every device step
   (`gateway.api_vault.device.{enroll,start,refuse,result,rotate,revoke,proof}`). A 401 from a
   device call is reported as `auth_required` but never marks the connection's health. Device calls
   follow no pages and store no artifacts (`pagination_refused`), and an `api_call_batch` item on a
   device-routed connection is refused before anything is queued (`device_route_unsupported`): a
   batch charges its items' D1 cost up front and must not wait on a device.
9. **Rotation and revocation take effect at once.** `POST .../devices/{id}/key` rotates to a new key
   proven by the old key's request proof and the new key's signature of the rotation statement;
   pending and claimed jobs for the old key end `device_key_rotated` (not sent). Revocation (by the
   device itself or the owner) ends pending and claimed jobs `device_revoked` (not sent) and started
   ones `lost` (unknown outcome); a revoked device's later `result` is refused with `403`.
10. **Flag off fails closed.** With `API_VAULT_DEVICE_ENABLED` off, the runtime answers
    `404 device_route_disabled`, the management routes are not mounted, the scope is not advertised
    and a call on a connection still routed to a device is refused with `device_route_disabled`:
    the stored route stays and the cloud is never used in its place.
11. **Management over REST and MCP; approval only by a person.** The `api_devices` management tool
    (with the flag on) lists, reads and revokes devices and reads or sets a connection's route,
    with the same dry runs as REST, by dispatching to the REST routes in process. Approving or
    denying an enrollment and deleting a device are REST-only by design: they need a person on a
    separate client, and an agent's MCP session must never approve a key it may have enrolled. The
    [contract fixture](../conformance/api-vault-contract.json) records both as REST-only
    operations.

## Client specification (the `ak` device runner)

All encodings are unpadded base64url; JSON is canonical (keys sorted, no whitespace); times are
Unix milliseconds. Paths are under `/api/v1/api-vault-device`, each request sends the person's own
access token (`Authorization: Bearer`, scope `api-vault:device`) and, except `GET /keys`, the proof
header.

**Proof string**, newline-joined: `akdp-v1`, upper-case method, path with query, device id (`-` for
an enrollment), key id, `ts`, nonce (16 to 64 base64url characters, fresh per request) and the
SHA-256 of the exact body bytes. Header: `AK-Device-Proof: v1 kid=<keyId> ts=<ts> nonce=<nonce>
sig=<Ed25519 signature>`. A poll's `ts` must be greater than the previous poll's; on
`429 poll_in_progress` or `poll_limit` wait `pollAfterMs` before polling again.

**Messages.**

| Request                                | Body                                                                                                                     | Answer                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `GET /keys`                            | none                                                                                                                     | `{ keys: [{ kid, alg: "Ed25519", x }] }`                      |
| `POST /enrollments`                    | `{ name, publicKey }`                                                                                                    | `201 { device, enrollmentCode }`; approved elsewhere          |
| `POST /devices/{id}/poll?waitMs=`      | `{}`                                                                                                                     | `{ jobs: [{ jobId, grant, body }], pollAfterMs }`, or `429`   |
| `POST /devices/{id}/jobs/{job}/start`  | `{}`                                                                                                                     | `{ started: true }`, or `409 grant_unavailable`: send nothing |
| `POST /devices/{id}/jobs/{job}/refuse` | `{ reason }`                                                                                                             | `{ refused: true }`                                           |
| `POST /devices/{id}/jobs/{job}/result` | `{ result: { outcome: "sent", status, headers, contentType, body } }` or `{ result: { outcome: "failed", code, sent } }` | `{ accepted: true }`, or `409 grant_unavailable`              |
| `POST /devices/{id}/key`               | `{ publicKey, newKeySignature }` (proof by the old key)                                                                  | `{ device }`                                                  |
| `POST /devices/{id}/revoke`            | `{}`                                                                                                                     | `{ device }`                                                  |

`body` is base64url bytes (or `null`). The rotation's `newKeySignature` is the new key's signature
of `akdr-v1\n<deviceId>\n<oldKeyId>\n<newKeyId>`. A failure `code` is one of `timeout`, `transport_error`, `too_large`, `redirect_refused`,
`blocked_destination`, `cancelled`, with `sent` saying whether any byte may have
reached the API.

**Grant verification**, in this order, before reading any secret; the first failing step refuses
the job (`POST …/refuse`) with its reason:

1. `malformed`: two parts; the payload decodes as UTF-8 JSON and is byte-equal to its canonical form.
2. `unknown_key`: `kid` is a pinned gateway key; `bad_signature`: the signature verifies over
   `akgw-grant-v1.` + payload.
3. `wrong_type`: `v` is 1, `typ` is `akgw.http-grant`, `cap` is `http.request`.
4. `wrong_device`: `device.id` and `device.keyId` are this device and its current key;
   `wrong_owner`: `owner` is the signed-in person.
5. `expired` / `not_yet_valid` / `replayed` / `job_mismatch`: `exp` is in the future, `iat` not more
   than 60 s ahead, `jti` not used before on this device (kept until `exp`), and `jti` equals the
   `jobId` the grant came with.
6. `destination_mismatch`: the request URL is `https`, has the grant's origin, no user info or
   fragment, an allowed method, and its path is the base path followed by the path template with
   each `{name}` filled by one non-empty segment and nothing else.
7. `request_mismatch`: the job body hashes to `request.bodySha256`, and the request does not already
   carry the credential's header or query parameter.
8. `scope_mismatch`: a `personal` grant has `subject = owner` and no vault; an `organization` grant
   names a workspace and a vault; a placement other than `none` names a reference.

**Local resolution.** The runner resolves `credential.ref` through the `ak secrets` resolver in
process (never `ak secrets exec`, never a child environment or argv), under an HTTP grant purpose
bound to the grant's origin, so an `ak secrets` allow-host list applies. A `personal` grant reads
only the person's personal entries; an `organization` grant reads only the shared vault the runner's
local policy maps to the grant's workspace, and is refused (`secret_unavailable`) when the mapping
names another vault. A missing entry refuses the job; it never falls back to another scope.

**Send and scrub.** Call `start` first and send nothing unless it succeeds. Place the credential as
`placement` says, send with redirects off and the grant's timeout, read at most
`limits.maxResponseBytes`, then remove the credential (and its encodings) from the body, headers and
any error text before posting `result`. Never log the value, the request headers or the body.

## Measurements

Every REST call reads its route in the same D1 batch as its policies, so cloud calls cost exactly
what they did before. Measured with `countingDatabase` in the in-process tests: a device call issues
23 D1 queries on the calling invocation, each statement of a batch counted (governance, enqueue and the bounded wait); a poll that returns a job 6; `start`
plus `result` 12 across the two requests; an idle poll 5 and an idle 20 s long poll at most 14.
Each is well under the 50-query budget per invocation. An idle poll writes one row (the device's
lease), so an idle device polling every 20 s writes about 4,300 rows a day; on the Workers Free
plan's 100,000 rows written a day that is about 23 idle devices before anything else is written.
No live Workers/D1 latency benchmark was run.

## Rollback

Unset `API_VAULT_DEVICE_ENABLED`: device routes stop at once (`device_route_disabled`), nothing is
sent and stored devices, routes and jobs are kept but read by nothing. To return a connection to the
cloud, set its route to `cloud` (re-review required) or delete it. Migrations
`0051_api_vault_device_route` and `0053_api_vault_device_poll` are additive; their tables and
columns can stay. The route is not part of collection
versions, export or rollback: a version restore never changes where a connection runs.

## Rejected alternatives

- **A general `ak secrets exec` or shell grant on the device.** It would turn the gateway into a
  remote shell. The grant names one HTTP request and nothing else.
- **Uploading the secret to the gateway for the call.** It defeats the purpose and would put the
  secret in Worker memory and logs at risk.
- **Falling back to the cloud when the device is offline.** The cloud has no credential, or the
  wrong one, and the person chose the device for a reason; an offline device is a visible refusal.
- **Push (WebSocket or webhook) to the device.** It needs an inbound path or a long-lived connection
  per device; a bounded long poll works on Workers and Node with plain requests.
- **The device key as the only credential.** The person's own short-lived token still identifies the
  owner; the device key proves which device, so either alone is not enough.

## Consequences and open items

- The `ak` runner (enroll, poll, verify, resolve, send, scrub, rotate, revoke) is a follow-up in the
  AgentKit CLI; until it ships, only the reference device in
  [`test/apivault/reference-device.ts`](../../packages/core/test/apivault/reference-device.ts)
  speaks the protocol.
- The authorization server must register the `api-vault:device` scope as person-only before a real
  runner can obtain it.
- Device scrubbing is trusted: the gateway never sees the secret and so cannot verify the scrub
  beyond its own response shaping.
- Proofs sign the path the device sent; a proxy that rewrites paths in front of the gateway breaks
  them (`device_proof_invalid`).
- The AgentKit CLI vendors [`api-vault-device-protocol.json`](../conformance/api-vault-device-protocol.json)
  and [`api-vault-contract.json`](../conformance/api-vault-contract.json) at a pinned commit; its
  copies must be refreshed whenever these fixtures change.
- Remediation text names the AgentKit device runner as coming in the `ak` CLI and suggests no
  command until one ships.

## Open decisions

- **Workspace members on an organization route.** A member of the workspace calls an
  `organization`-routed connection through the owner's workspace share, and the owner's device
  resolves the shared vault for that call, without an [ADR 0039](0039-api-vault-sharing-and-limits.md)
  delegation from the vault's other administrators. This stays as implemented pending the owner's
  sign-off; requiring a delegation would be a later, stricter change.

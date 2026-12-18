# Plan: API Vault device route (agentkit-mcp #168)

Status: implemented (server side) · Owner: P4 device route · ADR: `docs/adr/0041-api-vault-device-route.md`

## Outcome

A REST connection can be routed to one enrolled device of its owner instead of the cloud. The
gateway still governs the call (profile, policy, fingerprint, approvals, audit, history), then
hands the device a signed, single-use HTTP grant. The device verifies the grant, resolves the
credential from AK Vault (`ak secrets`) locally, sends the request, scrubs the answer and returns it.
The gateway never stores, receives or logs the secret, and never falls back to the cloud.

## Scout findings

- `apivault/execution-adapter.ts` already defines `ExecutionRuntime = 'cloud' | 'device'` and the
  two-phase `prepare`/`send` contract; `invoke-tool.ts` hard-codes `cloudRestAdapter` in three places
  (prepare, recheck after approval, send).
- Fingerprints: `rest-catalog.ts` `operationBinding` → `environmentBinding` (origin, base URL,
  variables, credential query, `secretRef`, credential placement). Adding a `route` member only
  when non-cloud keeps every existing cloud fingerprint unchanged.
- Environment writes commit through `commit()` + `rebuild()` with `markEdited`, `voidApprovals` and
  `forgetEnvironmentApprovals` (ADR 0034, #183): a returned-to value needs a fresh review by another
  client. The route write reuses exactly these statements.
- Device identity precedent: ADR 0027 #76 (person's own token under a person-only scope, device
  chooses an opaque id, outbound polling only, person approves pairing on another client).
- AK Vault: refs in the `ak` CLI are `akvault://NAME` (`runtime/deploypolicy/secretref.go`); vault
  keys are vault-wide, personal and shared vaults share the mechanism (spec §3); ADR 0007 binds a
  person's approval to a full request digest (lease code) — reused for the enrollment code.
- Migrations end at `0050_api_workspace_retired_slugs`; `test/modules.test.ts` pins the list.
- D1 budget: `countingDatabase` in `test/gateway/gateway-harness.ts`.

## Design (summary; ADR 0041 is authoritative)

- Flag `API_VAULT_DEVICE_ENABLED` (needs `API_VAULT_ENABLED` and `API_VAULT_DEVICE_GRANT_KEY`).
- Scope `api-vault:device`: person only, device routes only, never a decider.
- Migration `0051_api_vault_device_route`: `api_devices`, `api_connection_routes`,
  `api_device_jobs`, `api_device_nonces`; trigger cleans route and jobs when a connection goes.
- Ed25519 everywhere (WebCrypto on Node and Workers; Go stdlib on the device).
- Route is part of the fingerprint; device-routed connection with the flag off fails closed.
- Grant: gateway-signed, single use, ≤ 60 s + timeout, bound to owner, subject, device + key,
  connection, operation, fingerprint, environment, origin, method, path template, request and
  argument digests, credential ref and scope; capability fixed to `http.request`.
- Transport: device long-polls (`poll`), confirms (`start`) and returns (`result`); the invocation
  waits on the job row with bounded polls and an in-process wake.

## Phases

1. Model, crypto, store, migration — done when unit tests for grant sign/verify pass.
2. Device runtime routes + management routes + route write — done when enrollment/rotation tests pass.
3. Device adapter + invoke-tool wiring + catalog binding — done when happy-path test passes.
4. Test matrix (disconnect, wrong device, replay, wrong op/destination, rotation, revocation
   mid-flight, canary, scope separation, D1 counts) + conformance fixture.
5. Docs: ADR, threat model, auth contract, OpenAPI, README, operations.

## Acceptance

Issue #168 acceptance plus the caller's checklist: lint, typecheck, openapi drift, core suite,
apps/worker, apps/node, gitleaks over `6119094..HEAD`.

## Risks

- Device-side code lives in the Go repo (separate PR); the TS reference device pins the protocol.
- Device scrubbing is trusted: the gateway never sees the secret, so it cannot re-check it.

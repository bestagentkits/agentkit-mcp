# ADR 0048: Agent-requested credentials through a console form (API Vault)

Status: accepted on 2026-12-18 by the owner-directed run that implemented issue
[#198](https://github.com/bestagentkits/agentkit-mcp/issues/198). The owner asked for the flow
(an agent requests a credential form, the gateway answers a URL, the person types the secret or
picks it from the vault, and the secret reaches the API without passing through the model) and may
revise any decision below.

## Context

API Vault never accepts a credential from an agent or an MCP tool (`credential_not_accepted`,
[ADR 0038](0038-api-vault-interface-parity.md)): a secret typed into a chat lands in the model's
context, the client's transcript and often its logs. The consequence was friction. An agent that
met an environment without a credential (`auth_required`, or `hasCredential: false`) could only
tell the person to open the console and find the right collection and environment by hand, and
people pasted keys into the chat anyway.

## Decision

1. **The agent asks, it never carries.** `api_credential_request` (API Vault on; a token with
   `mcp:manage`, a person or an agent acting for one) takes a collection, an optional environment
   (the active one by default), the expected type and header, and a short reason. It has no field
   that could hold a secret: its input schema is strict. It records a request and answers the page
   `{origin}/console/api-vault/credential-requests/{id}`. It is not listed for an invoke-only
   token: that listing must stay under the 2,000-token discovery target
   ([ADR 0047](0047-compact-tool-listing.md)), and even a minimal tool would cross it. Such an
   agent's `auth_required` answer for a missing credential names this tool and the collection's
   console page instead, and never suggests pasting the secret into the chat.
2. **The request is a small, expiring, single-use row** (`api_credential_requests`, migration
   `0058`): owner, collection, environment, requesting client, expected type and header, the
   reason with control and bidi characters removed and cut to 280 characters, status and how it was
   fulfilled. It expires after 30 minutes; an owner holds at most 20 open requests and one client
   at most 5 (`too_many_requests_open`). No secret is stored with it, and the audit records only
   ids, the type and whether a reason was given.
3. **The person answers on the console**, signed in to their own account: the page shows what was
   asked, where the credential will be sent (the environment's base URL), which client asked and the
   agent's reason quoted as untrusted text. `POST /api/v1/api-credential-requests/{id}/fulfill`
   takes exactly one of:
   - `credential`: passed in process to `PUT /connections/{id}/environments/{envId}/credential`,
     which seals it as before;
   - `vaultReference` (`akvault://NAME` and its type and header): for a collection routed to a
     device ([ADR 0041](0041-api-vault-device-route.md)), the route is set again with this
     environment resolving that AK Vault secret on the device, every other environment unchanged,
     through `PUT /connections/{id}/route`. The secret never reaches the gateway.

   Both go through the existing route and its management gate, so every check, refusal, catalog
   rebuild, quarantine, voided approval and audit record is the one the console's own credential
   form has. A refusal is answered as is and the request stays open; only a success closes it as
   `fulfilled`. `POST .../decline` closes it as `declined`.
4. **Who may answer.** Only a person signed in directly (`person_only` for a delegated or service
   token), never the client that asked (`separation_of_duties`), and, as for every management
   change, never a token that also holds `mcp:invoke`. The console replays exactly these two routes
   with the fields `credential` and `vaultReference` and nothing else.
5. **The agent follows the status**, never the value: `action: status` answers `pending`,
   `fulfilled`, `declined` or `expired`, and whether the environment can send a credential now. A
   2026-07-28 client that declares URL elicitation is sent to the page in-band (`input_required`
   with a sealed `requestState`) and its retry answers the status, as for held calls and
   subscription intents.

## Rejected alternatives

- **Accept the secret through MCP from a trusted client.** The gateway cannot tell whether the
  model saw the value; any MCP argument may be in the model's context.
- **A form hosted outside the console, authorized by an unguessable link alone.** Anyone holding
  the link (the agent, a log, a forwarded chat) could set the credential of the owner's API to one
  they control and read its traffic. The page needs the owner's own console session.
- **Pick a hosted AK Vault secret on a cloud route.** AK Vault sync is zero-knowledge; the gateway
  would have to decrypt it to inject it. For a cloud route the person types the value, and the
  vault option needs the device route, where the secret stays on the device.

## Consequences

- The console sends the base URL it showed with the credential, so a key typed for one host is refused
  when the environment has moved to another meanwhile
  ([ADR 0034](0034-api-vault-collections-and-discovery.md)).
- A first credential on the active environment quarantines its operations, as before (except in
  Automatic mode, [ADR 0056](0056-api-drafts-in-automatic-mode.md)): the agent's
  `next` says so, and a person approves them from a client other than the editor. A cloud rotation
  that keeps the type and header keeps the approvals' fingerprints. A device-route answer sets the
  route again, which always voids every approval and quarantines every operation of the collection
  ([ADR 0041](0041-api-vault-device-route.md)).
- A typed credential on a device-routed collection is refused (`device_route`): it would upload a
  secret the device route keeps off the gateway and never use it. A reference that would rebuild
  another environment whose route placement no longer fits it is refused (`device_route_stale`)
  rather than silently re-pointing that environment's secret.
- The request is claimed (`fulfilling`) before the credential is written, so a decline, a second
  answer or the expiry cannot close it while the write runs; a refused write gives it back.
- A vault-reference answer reads the device route and sets it again without a compare-and-set,
  as the route endpoint has none: a route edit made at the same moment can be overwritten.
- The tool is offered only where the web console is served (`CONSOLE_ENABLED`), since its link
  opens a console page.
- A malicious agent can still ask the person for a credential of the owner's own collection. The
  page names the destination host and the asking client, and the reason is labelled as the agent's
  words; the person decides. The request cannot change where a credential is sent.

## Rollback

Unset `API_VAULT_ENABLED` (all of API Vault) or revert the change: the table is additive, the
tool and routes disappear, and credentials set through a request stay like any other credential.

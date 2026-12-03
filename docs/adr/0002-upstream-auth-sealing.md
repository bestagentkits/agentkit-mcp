# ADR 0002: Sealed, write-only upstream credentials

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

MCP over MCP stores each user's credentials for their upstream MCP servers. A database read, a
backup, a log line or an API response must not reveal them, and one user's ciphertext must not be
usable for another user or connection. The core runs on Workers and later Node, so it can rely on
Web Crypto only.

## Decision

1. **AES-256-GCM envelope encryption with Web Crypto**, keyed by a versioned keyring in the
   `DATA_ENCRYPTION_KEYS` secret; `DATA_ENCRYPTION_KEY_ID` selects the key for new ciphertexts
   ([`credential-vault.ts`](../../packages/core/src/upstream/credential-vault.ts)).
2. **AAD binds each ciphertext to its owner and connection id**, so a row copied to another owner
   or connection fails to decrypt.
3. **Rotation re-seals on read.** Old keys stay in the ring to decrypt; a credential read under an
   old key is re-encrypted with the current key in place
   ([`connection-store.ts`](../../packages/core/src/upstream/connection-store.ts)).
4. **Write only.** The API accepts a credential on create or replace and never returns it; views
   show the type and header names only ([`views.ts`](../../packages/core/src/modules/gateway/views.ts)).
   Errors, validation messages and audit records never carry values.
5. **Static credential types first**: `none`, `api_key` and `headers`, with shape limits
   ([`credential.ts`](../../packages/core/src/upstream/credential.ts)). Upstream OAuth is a separate,
   later decision.
6. **The gateway module is unavailable without a keyring**, rather than storing plaintext
   ([`modules/gateway/index.ts`](../../packages/core/src/modules/gateway/index.ts)).

## Rejected alternatives

- **Plaintext with database-level encryption only:** any query path or backup would expose values.
- **A key per user derived from the token:** tokens are short-lived and must never be stored or
  reused upstream; background refresh would be impossible.
- **An external KMS:** not portable across Workers and self-hosted Node without a new dependency;
  revisit if an operator requires it.

## Consequences

- The instance operator holds the keyring and can decrypt everything; this is the disclosed
  self-host trust boundary ([SECURITY.md](../../SECURITY.md)).
- Losing every key in the ring makes stored credentials unrecoverable; users re-enter them.
- Rotation completes only as connections are used. A backup and restore runbook, including proof
  that a restore cannot revive revoked credentials, is still open ([threat model](../threat-model.md)).

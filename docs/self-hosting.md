# Self-host with Node or Docker

`apps/node` serves the same gateway as the Worker on Node 22.13+, including SkillX packages, with
gateway state in a SQLite file (`node:sqlite`, no native modules). It reads the variables in the
[configuration reference](configuration.md) from the environment, plus:

| Variable                    | Meaning                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `PORT`                      | Listen port, default `8787`                                                                                         |
| `AGENTKIT_MCP_HOST`         | Bind address, default `127.0.0.1` (the Docker image sets `0.0.0.0`). The generic `HOST` variable is ignored         |
| `DATABASE_PATH`             | SQLite file, default `./data/agentkit-mcp.db` relative to the working directory (`/data/agentkit-mcp.db` in Docker) |
| `ARTIFACTS_DIR`             | Directory for artifact bytes, created owner-only; unset leaves artifacts unavailable                                |
| `DATA_ENCRYPTION_KEYS_FILE` | File holding the `DATA_ENCRYPTION_KEYS` keyring, e.g. a Docker secret; set this or `DATA_ENCRYPTION_KEYS`, not both |

Empty variables count as unset. A non-loopback bind address prints a warning on stderr, and
`AUTH_MODE=disabled` refuses to start on one, because the `Host` header that the loopback rule
relies on is client-controlled; the Docker image therefore does not support `AUTH_MODE=disabled`.
The data directory is created owner-only (`0700`) and the database with its `-wal` and `-shm` files
is owner-only (`0600`); an existing database file is tightened on start.

To sign people in with GitHub or Google and no AgentKit account, follow
[community sign-in](community-sign-in.md). To have the AgentKit authorization server issue tokens for a self-hosted instance, register its
`/mcp` URL in your AgentKit account (`POST /api/account/oauth/gateway-instances` on the
authorization server) and set `GATEWAY_VERIFICATION_TOKENS` to the `verificationToken` it answers;
the instance then serves the proof itself, and a reverse proxy in front of it must forward
`/.well-known/agentkit-mcp-gateway`. Keep the token configured while the registration should last
([auth contract](auth-contract.md#self-hosted-registration-proof)).

A personal instance should set `GATEWAY_OWNER_SUBJECT` to its owner's AgentKit user id, and keep
`AUTH_MODE=required`. Without it, the instance accepts any valid token the authorization server
issues for its audience, so whoever later controls that audience registration could have tokens
issued for another account. With it, a token for any other subject, or a service client token not
owned by that user (a team-owned client included), is refused with the same `401 invalid_token`
challenge as an expired or forged token, and the instance logs the fixed line `owner pin refused a
token` (no subject or token data). A client acting on the owner's behalf still works, because its
token's `sub` is the owner. A service client owned by the user also passes, but it still acts as
its own principal, keyed by its client id, not as the user; the authorization server currently
issues service tokens only for the hosted gateway audience, so on a self-hosted instance that path
is for future use. `GET /api/v1/capabilities` (and `server_info` with `full: true`) report `auth.ownerPinned`, never
the id itself. Leave the setting unset only for a deployment that deliberately serves several
accounts.

To find your user id, sign in from an MCP host while the instance is still unpinned and call
`server_info`: `principal.subject` is the `sub` of your access token. You can also decode the `sub`
claim of your AgentKit access token. It is a lowercase UUID; a value of another shape logs a startup
warning, and a value with whitespace inside stops startup with a configuration error.

The pin applies only to presented tokens. With `AUTH_MODE=optional` a refused caller can still use
the anonymous, public capabilities, and with `AUTH_MODE=disabled` the pin has no effect (startup
logs a warning). Pinning an instance that other subjects already used does not remove their data:
their connections, catalogs, policies and audit rows stay in the database, and their enabled
connections are still refreshed on schedule. Have each of them delete their connections with
`DELETE /api/v1/connections/{id}` (or disable them) before you set the pin; afterwards their tokens
are refused, so the remaining rows can only be removed from the database directly.

With `MODULES=gateway`, upstream requests pass the same SSRF checks as on Workers, and Node also pins
each connection: a connect-time DNS lookup refuses any address outside that policy, so a hostname
cannot pass the DNS check with a public address and then connect to a private, link-local or cloud
metadata one. SkillX registry requests, MCP Events webhooks and artifact pulls are pinned the same way, always
refusing private addresses even with `UPSTREAM_ALLOW_PRIVATE_NETWORKS=true`; the token key-set and DNS-over-HTTPS
requests, whose targets the operator sets, are not. Network egress rules that deny RFC 1918,
link-local and metadata ranges are still good defense in depth for the container. Expired audit events and rate limit counters are purged at
start and every 15 minutes; a failed run is logged by error name and retried on the next tick.

`SIGTERM` or `SIGINT` stops accepting connections and lets in-flight requests finish for up to 8
seconds, then closes the remaining connections. Handlers still running after that get up to 5 more
seconds to finish their state and audit writes before the database closes; if one is still running
then, the server logs a warning and its audit row can be lost. `/healthz` answers as on the Worker.

AgentKit Swarm is off by default. A Node gateway can start research runs only, on a runtime you deploy to
your own Cloudflare account; see [Operate Swarm](swarm.md).

```bash
pnpm --filter @agentkit-mcp/node build
MCP_RESOURCE_URL=http://127.0.0.1:8787/mcp OAUTH_ISSUER=https://agentkit.best AUTH_MODE=disabled \
  pnpm --filter @agentkit-mcp/node start
```

This command runs in `apps/node`, so the database lands in `apps/node/data/`, which git and the
Docker build context ignore.

With Docker, `docker compose up -d --build` builds a non-root image from the pinned `Dockerfile` and
publishes the port on `127.0.0.1` only, with the database on the `agentkit-mcp-data` volume. Put
your settings in a `.env` file next to `compose.yaml` and never commit it: Compose passes every
variable in it to the container (Docker Compose 2.24+ for the optional `env_file`).
`AGENTKIT_MCP_PORT` is the only port setting in Docker: it changes the published port and the
default `MCP_RESOURCE_URL` with it, while compose pins `PORT`, `AGENTKIT_MCP_HOST` and
`DATABASE_PATH` inside the container so a `.env` value cannot break the port mapping or the health
check. To keep the keyring out of `docker inspect`, mount it as a Docker secret and set
`DATA_ENCRYPTION_KEYS_FILE=/run/secrets/<name>` instead of `DATA_ENCRYPTION_KEYS`. A secret with a
`file:` source keeps its host owner and mode, so make the file readable by UID 1000 (the image's
`node` user), for example `chown 1000 agentkit-mcp-keys.json && chmod 0400 agentkit-mcp-keys.json`;
otherwise startup fails with `DATA_ENCRYPTION_KEYS_FILE could not be read (EACCES)`. To serve remote clients,
put a TLS reverse proxy in front, set `MCP_RESOURCE_URL` to the public `https` URL it serves (the
OAuth audience) and keep the proxy's `Host` header. Back up the volume together with
`DATA_ENCRYPTION_KEYS`: sealed upstream credentials cannot be read without the keyring.

## Database tools

Run a [dedicated database runner](databases.md) with its own secret mount and process identity. The Node image includes the runner entry point. The self-hosted gateway uses the same reviewed HTTPS connection as the Worker. Follow the [adapter guide](database-adapters.md) for database roles and tests.

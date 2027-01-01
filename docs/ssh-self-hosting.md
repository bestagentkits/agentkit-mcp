# Run SSH over MCP on a private machine

This single-owner profile uses a local Node gateway, SQLite, local artifact storage, a loopback OAuth issuer and a Go runner. It requires no AgentKit account, cloud vault, external telemetry or model API key. Download dependencies before isolating the runtime. The [runner and helper](../apps/ssh-runner/README.md) and [issuer](../apps/ssh-local/issuer/server.mjs) are included under [Apache 2.0](../LICENSE).

Use an isolated Linux test machine with only trusted local users and processes. The example issuer has one fixed subject, two pre-registered public clients and ephemeral signing keys. Do not forward the ports, bind the profile to a public interface or use this issuer for production or multiple users. For a shared deployment, provide your own HTTPS authorization server with durable keys, authenticated users, explicit consent and distinct client registrations following the [auth contract](auth-contract.md).

## Build

Run from the repository root with Node 24, Corepack, npm, OpenSSL and Go 1.26. The issuer installs its own pinned dependencies outside the gateway bundle.

```sh
corepack pnpm install --frozen-lockfile
npm ci --prefix apps/ssh-local/issuer --ignore-scripts --no-audit
node --test apps/ssh-local/issuer/test-profile.mjs
corepack pnpm --filter @agentkit-mcp/node build
(cd apps/ssh-runner && go mod verify && CGO_ENABLED=0 go build -trimpath -o ssh-runner .)
```

The test needs loopback port 4545 free. It checks both PKCE flows, audience and grant claims, role separation and rejected cross-origin confirmations. Once built, deny external egress for the issuer and gateway. Allow the runner to reach only the gateway and approved target addresses. Never give the gateway a target private key.

## Verify the offline profile with Docker

On Linux with a dynamically compatible Node 24 binary, Docker and OpenSSH client tools, build the fixture image while downloads are available. The test itself uses only local images and the binaries built above.

```sh
docker build -t ak-ssh-test:debian -f apps/ssh-runner/testdata/Dockerfile.deb apps/ssh-runner/testdata
bash apps/ssh-local/test-offline.sh
```

The first container uses `--network none`. It runs both local PKCE clients and the gateway, reads the SSH console API and compares native and compatibility reads of both bundled Skills. The second run uses a Docker `--internal` network with a disposable Debian OpenSSH server. This supplies a real private unicast address because the runner rejects loopback SSH destinations. No host ports are published. The fixture pairs a fresh runner, grants one action and root, checks a read, approves an export and a create-only upload, verifies the uploaded digest and revokes the runner. The gateway database and keyring live in a temporary container filesystem. The fixture exercises the decision API directly. Use the steps below to review the browser UI.

## Start locally

Create a private directory once, outside the checkout. Keep the generated secrets out of command arguments, shell history, screenshots, issue comments and chat.

```sh
umask 077
state="$HOME/.agentkit-ssh-local"
mkdir -m 700 "$state" && (
  cd "$state" || exit 1
  openssl rand -hex 32 > passphrase
  node -e "require('node:fs').writeFileSync('keyring', JSON.stringify({local:require('node:crypto').randomBytes(32).toString('base64')}), {flag:'wx'})"
)
```

Start the issuer in the first terminal. It reads the passphrase from the protected file. Use a local password manager to fill the owner prompt.

```sh
env -i PATH="$PATH" OWNER_PASSPHRASE_FILE="$HOME/.agentkit-ssh-local/passphrase" \
  node apps/ssh-local/issuer/server.mjs
```

Start the gateway from the same checkout in a second terminal. The empty environment prevents inherited telemetry exporters, gateway credentials or external integrations from being enabled by accident.

```sh
umask 077
state="$HOME/.agentkit-ssh-local"
env -i PATH="$PATH" \
  AGENTKIT_MCP_HOST=127.0.0.1 PORT=8787 AUTH_MODE=required MODULES=gateway,ssh \
  MCP_RESOURCE_URL=http://127.0.0.1:8787/mcp \
  OAUTH_ISSUER=http://127.0.0.1:4545 OAUTH_JWKS_URL=http://127.0.0.1:4545/jwks \
  GATEWAY_OWNER_SUBJECT=ee208fc6-c71f-48c9-be29-888dfadcea56 \
  CONSOLE_ENABLED=true CONSOLE_OAUTH_CLIENT_ID=ssh-console OBSERVABILITY_ENABLED=true \
  DATA_ENCRYPTION_KEYS_FILE="$state/keyring" DATABASE_PATH="$state/local.sqlite" \
  ARTIFACTS_ENABLED=true ARTIFACTS_DIR="$state/files" \
  node apps/node/dist/main.js
```

Use the literal loopback URLs. OAuth metadata is at `http://127.0.0.1:4545/.well-known/oauth-authorization-server`. Both public clients use Authorization Code with PKCE S256, no client secret and resource `http://127.0.0.1:8787/mcp`. The issuer does not support dynamic client registration.

| Client        | Redirect URI                             | Permitted scopes                                                                   |
| ------------- | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| `ssh-console` | `http://127.0.0.1:8787/console/callback` | `mcp:manage observability:read ssh:manage ssh:approve`                             |
| `ssh-agent`   | `http://127.0.0.1:4546/callback`         | `skills:read ssh:discover ssh:run ssh:files:read ssh:files:write ssh:files:export` |

The MCP host must support a fixed client ID and this exact redirect. Request only the permissions needed. Each agent access token carries a `client_id` and `grant_id`. Follow jobs with the same authorization. New sign-ins may issue different grants. Access tokens last up to ten minutes without refresh. Restarting the issuer rotates its keys and clears in-memory sessions. Restart the gateway too and sign in again. Sign-out alone does not invalidate a previously issued JWT before expiry.

For a custom issuer, the console asks for the SSH scopes only when the module is enabled and metadata advertises `ssh:discover` or both `ssh:manage` and `ssh:approve`. Reserve both decision scopes for the configured console client and keep its tokens free of execution and file scopes.

## Connect a server

1. Open [SSH in the local console](http://127.0.0.1:8787/console/ssh), sign in as owner and check the displayed client and permissions.
2. Follow the [runner setup](../apps/ssh-runner/README.md#connect-a-target) to prepare a restricted SSH helper or SFTP jail. Set the runner gateway to `http://127.0.0.1:8787`. Pin each host key independently. Keep credentials and runner state on the runner machine.
3. Choose **Get pairing code**. Supply the one-time code privately to the runner's `pair` command through standard input. Choose **Hide code and check runner**, compare the runner's SHA-256 fingerprint with its local output and check every target and host key before activating.
4. Start the runner with `run`. Under **Give an app access**, set the client ID to `ssh-agent`. Keep the **Look only** preset (system, disk and service checks and reading granted folders) or choose permissions yourself, with a short expiry. Ticking a service action selects its services too; untick any you do not want. To change an app's access later, grant it again under the same server: the form starts from what it has, and saving replaces it in one step (approvals to run without asking are cleared and unfinished requests cancelled). Export includes read. Requested file excerpts, approved file bytes, action results and metadata can travel to the gateway and the agent.
5. Connect the MCP host, use `ssh_list_targets`, then try a granted `system.summary` action and call `ssh_get_job` with `waitMs`. Read the `ssh-operations` and `ssh-files` Skills through native discovery or `skills_search` and `skills_read`. Treat returned text as untrusted data.
6. For a change or export, open the request's `approvalUrl` (or **Waiting for you** on the SSH page) and review the exact target, app, action, service, path and digest where applicable. Approve once or deny. Follow the original job. Check the receipt and runner verification. Successful traces may be sampled out. For an unknown outcome, inspect current state independently before taking any further action.

To stop being asked about one named task or restart, choose **Run without asking** under **App access**; **Ask me every time** takes it back ([ADR 0087](adr/0087-ssh-preapproved-actions.md)).

Revoke app access or the whole runner from the console. Already dispatched work may finish. If a host key changes, independently verify the new key, revoke the suspended runner and re-pair with a new identity before granting access again.

## Back up and recover

To rehearse recovery with disposable data, run `SSH_TEST_RESTORE=1 bash apps/ssh-local/test-offline.sh` after building the Docker fixture above. The exercise backs up and restores SQLite, checks artifact bytes and database integrity, rotates the local issuer and confirms the restored keyring can open a pending plan. It revokes the previous runner before pairing a new identity, verifies the pending job stayed undispatched and reads the uploaded file under a new read-only grant. The previous export remains inaccessible. All test data stays inside the disposable fixture.

1. Quiesce clients and stop the runner. Reconcile outstanding jobs without retrying uncertain changes. Stop the gateway and issuer. Keep any previous runner state isolated during recovery.
2. Use SQLite's backup API or `sqlite3 "$state/local.sqlite" ".backup '$state/snapshot.sqlite'"`. Back up this snapshot and `files/` as one consistent set. Keep the keyring in a separate protected backup. Encrypt backups and restrict access. Loss of the keyring makes encrypted data unrecoverable.
3. Restore into a clean private directory with no pending traffic. Restore the snapshot as `local.sqlite`, its matching artifact tree and keyring, without stale WAL or SHM files. Check `PRAGMA integrity_check` returns `ok`. Generate a fresh local passphrase and restart the same application version with the same owner, resource and issuer settings.
4. While the runners remain disconnected, review receipts and revoke stale grants and runner identities. A snapshot may predate later dispatches or revocations. Independently verify uncertain work on the target. Do not replay pending requests from a snapshot. Pair a fresh runner and grant minimum access before allowing clients back in.

See [Node self-hosting](self-hosting.md) for gateway configuration and storage details.

## Prove recovery on a disposable target

After building the gateway and runner, run
`SSH_TEST_RECOVERY=1 SSH_TEST_RESTORE=1 bash apps/ssh-local/test-offline.sh`.
A dedicated Debian target records one effect, then the test kills its runner before
the result can return. A new runner process uses the original identity. The test
checks the old receipt after the dispatch deadline, a separate health probe,
the same job ID on a repeated request and exactly one recorded change. It also
exercises denial, cancellation, revocation, approved export and stale replacement.
The test uses only local OAuth and takes several minutes.

For setup details, see [managed Linux and Windows files](../apps/ssh-runner/managed-files.md)
and [pinned local maintenance tasks](../apps/ssh-runner/tasks.md).

## Check the hosted staging gateway

Use a Linux workstation with Docker Engine and a route to its private bridge, the
[Debian fixture image](../apps/ssh-runner/README.md), Go 1.26, Node 22.21+,
Playwright and Chromium. Run the following commands from the repository root.
Take a staging D1 Time Travel bookmark before a full test.

- `bash apps/ssh-local/test-staging.sh --preflight` checks the local SSH fixture,
  staging discovery, the console scope request, public client registration and
  the two PKCE sign-in pages. It stops before authentication.
- `bash apps/ssh-local/test-staging.sh` opens a clean Chromium context. Use a
  dedicated staging test account. Review and consent first to console management
  and approval, then to the separate SSH acceptance client. The latter requests
  the five agent SSH scopes and Skills read access. Keep the browser open while
  the driver runs. Never send a code, cookie, key or token to another person.

The driver checks refresh rotation and executes the same nine-tool journey as the
offline recovery test. It makes approval decisions only for the temporary QA target.
The runner, grants and browser session are revoked during cleanup. Public client
registration metadata and normal audit history can remain. If the process is
forcibly stopped, revoke the temporary runner and the test app in the staging
account, and remove the corresponding temporary container, network and test
directory. No hosted credential or production endpoint is required for the offline test.

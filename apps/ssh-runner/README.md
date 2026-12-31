# SSH runner and target helper

This [Apache-2.0](../../LICENSE) Go program runs on a dedicated Linux account in the operator's network.
The same executable in `helper` mode runs under a restricted Linux or Windows SSH account on a
managed target. Windows builds run only as a helper. Linux SFTP targets do not need a helper. Only the runner contacts the gateway.
No AgentKit CLI, cloud vault, inbound runner port or model API key is needed.

## Connect a target

1. Build with Go 1.26 from this directory. Run `go mod verify` and
   `CGO_ENABLED=0 go build -trimpath -o ssh-runner .`. Use the current patched Go toolchain. The console's SSH page walks through these steps and writes a
   starting `runner.json`.
2. In an owner-only persistent directory, copy [example.json](testdata/example.json) to
   `runner.json`. Remove unused roots, actions and credentials. Set the gateway HTTPS origin without
   a trailing slash (`https://mcp.agentkit.best` for the hosted gateway). HTTP is accepted only on a literal loopback gateway for local testing.
   Set `os` to `Linux` (including Ubuntu, Debian and CentOS) or `Windows`. For Windows files
   and approved file replacement use [managed directories](managed-files.md).
   For each target use a locally approved unicast **literal IP and port**, no DNS, and the
   OpenSSH SHA256 fingerprint obtained from an independent trusted console. The runner negotiates
   the server's ECDSA host key when it has one, then RSA, then Ed25519, so pin that key
   (`ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub` on the server). Use network firewall
   rules restricting runner egress to approved hosts and the gateway. Put the local key files and
   configuration under mode `0600`. Never provide secrets to a tool or chat.
3. Configure separate SSH identities for each SFTP jail and the helper. Provision noninteractive
   private keys with locally protected storage, disable password login, forwarding, tunnels, PTY
   and interactive access. Do not grant general administrator or sudo access. Test the exact
   target configuration before enabling an action in the manifest.
   Run `./ssh-runner check /etc/agentkit/runner.json` before requesting a code.
4. From the gateway console obtain a one-time pairing code. Supply it through stdin, for example
   `./ssh-runner pair /etc/agentkit/runner.json < /run/agentkit/pairing-code` with an owner-only
   temporary file removed after use. Compare the public-key digest displayed by the runner to the
   console, verify aliases, pins and capabilities, then approve and grant only the required client
   access. The manifest contains aliases, environment, OS label, public host pins, root IDs,
   actions and service IDs. It omits target addresses, usernames and key paths.
5. Run `./ssh-runner run /etc/agentkit/runner.json` as a supervised service. The runner polls for
   one job at a time. Try `system.summary` or a bounded directory listing. The runner sends authorized
   results including requested excerpts and files to the gateway. Only publish roots that allow
   this transfer. Do not rely on automatic removal of sensitive text.

### What the preflight checks

`check` and `pair` open pinned SSH sessions using the configured accounts. Before registration,
the runner checks each SFTP jail root, listing when requested, and the hard-link extension for
creation. It runs only configured read-only diagnostics and status queries, and checks the
helper's OS. A distinct `service.can_restart` request checks the service exists, helper policy
allows restart and the service manager supports start and stop. It never starts or stops a service. The runner
sends no probe results, file names or private connection data to the gateway. A failed check
identifies only the local target and capability IDs and a safe error code. Fix the configuration
or remove unsupported capabilities. Pairing fails before registration if a check fails.

The probes do not create test files. Verify confinement, effective ACLs and write/readback in a
disposable directory before enabling writes. Re-run `check` after host changes. Permissions,
software and service health may change between pairing and use.

### Target restrictions

- The runner does not negotiate an interactive shell. Use [local tasks](tasks.md) for
  additional operator-defined changes and [managed files](managed-files.md) for approved
  replacement or Windows access.
- For Linux SFTP the SSH server must enforce
  `ForceCommand internal-sftp -u 0077` and a separate `ChrootDirectory` per file identity.
  Use read-only mode (`-R`) for read-only roots. Paths are relative to the jail, with `.` for its
  listing. A read-only jail root may contain a writable `inbox`. An upload to `inbox/a.txt`
  creates a file there. Never allow other writers, hard links to external data, junctions,
  writable code/configuration, devices or mount points in these jails. Lstat checks cannot close
  a race against a concurrent untrusted writer.
- Maximum file size is 1 MiB, text excerpts at most 64 KiB, listings at most 100 entries.
  SFTP upload uses an exclusive, hidden staging file and `hardlink@openssh.com` version 1 to publish
  without replacing an existing path. Enable write only where this extension and readback for
  verification work. SFTP replacement is refused. After an interrupted transfer an administrator
  should inspect and remove obsolete `.ak-` temporary files in the dedicated inbox.
- Install the same binary as an administrator-protected helper on targets requiring actions.
  Use a server-side fixed command such as
  `ForceCommand /usr/local/bin/ssh-runner helper /etc/agentkit/helper.json`.
  The SSH user must not be able to modify the executable or policy. The runner sends the
  constant command `agentkit-ssh-v1` and a bounded JSON request on stdin. Example helper policy:

```json
{
  "summary": true,
  "disk": true,
  "services": {
    "checkout": { "name": "checkout", "restart": false }
  }
}
```

Map each public ID to a local service name. Omit the Linux `.service` suffix. Linux service
operations require `/usr/bin/systemctl`, a functioning systemd instance and OS authorization for
that service. Linux preflight checks `CanStart` and `CanStop`. Only the restart itself can
confirm the effective OS permission. Grant noninteractive polkit authorization for
`org.freedesktop.systemd1.manage-units` limited to the exact service unit and restart verb.
Windows uses the Service Control Manager and requires query, start and stop rights on the named
service for restart. The permission probe only opens a handle to check access. Cross-build the Windows helper with `GOOS=windows GOARCH=amd64 go build -o ssh-runner.exe .`.
Only enable restart in both policies when the local service is safe to restart. A running status
is a service manager observation, not independent application health.

### Recovery

The sibling `runner.json.state` directory holds the local runner seed and durable per-job replay
markers. Protect this directory as strictly as the credentials. Keep one instance per identity.
Never erase a live marker or restore a stale state directory. A changed SSH host key blocks access
and suspends that target locally. A signed mismatch report also suspends the paired runner in the gateway and revokes its grants. A changed runner configuration or SSH public key requires
re-pairing. Revoke the old runner and its grants, independently verify the new host pins and
credentials, and pair with a fresh state directory. If credentials might have leaked, revoke
the target SSH keys as well. On loss of a reply, inspect the existing job and request a read
to verify current state. Cancellation after dispatch cannot undo remote effects.

## Conformance

Run `go test ./...` and `go vet ./...`. To run real OpenSSH fixtures use Docker Engine on Linux
and the following commands from this directory. The fixtures generate temporary client and host
identities, use an internal Docker network with no port published, and clean up afterward.
After building the local Node gateway, the optional `bash testdata/integration.sh --with node ../../scripts/ssh-conformance.mjs`
runs gateway conformance from this directory with the disposable Debian target.

```sh
docker build -t ak-ssh-test:debian -f testdata/Dockerfile.deb testdata
docker build --build-arg BASE=ubuntu:24.04 -t ak-ssh-test:ubuntu -f testdata/Dockerfile.deb testdata
docker build --secret id=cacerts,src=/etc/ssl/certs/ca-certificates.crt -t ak-ssh-test:centos -f testdata/Dockerfile.rpm testdata
bash testdata/integration.sh debian ubuntu centos
```

Debian 12, Ubuntu 24.04 and CentOS Stream 9 fixtures exercise read-only preflight, pin mismatch, forced helper,
missing systemd, denied restart, SFTP chroot, symlink refusal, stale version, create-only 1 MiB upload,
conflicting create, managed read/write, versioned replacement and verified download.
They do not establish SELinux behavior on a production host.

For positive restart verification, use a **disposable Ubuntu 24.04 systemd VM** with
OpenSSH, Go, polkitd and sudo. Run `AK_SSH_DISPOSABLE_VM=1 bash testdata/systemd.sh`.
The test creates a temporary service and SSH account. It checks that the account can
restart only the test unit among the tested operations. A local TLS gateway fixture
refuses a dispatch and then authorizes one. The test verifies that probing and the
refusal leave the original process intact, and that approval changes its PID with a
verified before/after receipt. The fixture removes its service, policy, account and
temporary data on exit. See [the Ubuntu run](https://github.com/bestagentkits/agentkit-mcp/actions/runs/52557942730/job/162617276426).

On a **disposable Windows Server VM** with PowerShell 7, Go and OpenSSH, run
`pwsh -File testdata/windows.ps1 -DisposableVM` from this directory. The fixture creates
a disposable service and a dedicated non-administrator account. A loopback listener
uses a fixed helper and a service-specific ACL. Check that the service PID is unchanged
after the read-only checks and changes after the authorized restart. The separate file
fixture checks private NTFS access, broad ACL rejection, junction refusal and stale
replacement. See [the Windows Server 2025 run](https://github.com/bestagentkits/agentkit-mcp/actions/runs/52764005573/job/163311659876).
Use the managed helper for Windows file operations. SFTP v3 alone cannot enforce the
required Windows ACL and reparse point boundaries.

| Target fixture                                      | System and disk         | Service status              | Restart                                                          | File operations                     |
| --------------------------------------------------- | ----------------------- | --------------------------- | ---------------------------------------------------------------- | ----------------------------------- |
| Debian 12, Ubuntu 24.04, CentOS Stream 9 containers | Verified                | Unavailable without systemd | Denied                                                           | Jailed SFTP and managed replacement |
| Ubuntu 24.04 VM                                     | Separate container test | Verified with systemd       | Verified on disposable service                                   | Separate container test             |
| Windows Server 2025 VM                              | Verified                | Verified with SCM           | Verified on disposable service and denied under read-only policy | Managed files including replacement |

For a full run with the console and direct-user client see the [staging and offline
acceptance guides](../../docs/ssh-self-hosting.md#check-the-hosted-staging-gateway).

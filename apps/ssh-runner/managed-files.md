# Managed files over SSH

Choose this backend for Windows files or approved replacement on Linux. It uses the
same four MCP file tools as Linux SFTP. A dedicated SSH account runs a fixed helper
for exactly one directory. Linux SFTP remains available for reading, export and
create-only uploads. Keep the existing SFTP configuration for those operations.

## Prepare a private directory

Use a local filesystem with OS file locks, hard links and atomic same-directory
rename, such as ext4 or NTFS. Use a fresh directory for data only. The forced
helper must be the **only writer**, including across applications, file shares,
background tasks and other SSH accounts. No other root may overlap it. Protect
the helper, policy, SSH account, parent directories and mount topology from
changes. Exclude other mounts, junctions, links, devices, alternate streams,
scripts, executable content and service configuration. Do not use this backend
where another writer can ignore the lock or swap a parent directory.

Create the directory and, for a writable root, an empty file named `.ak.lock`
inside it. Keep this file in place. The helper checks it and takes an exclusive
OS lock before every operation on a writable root. A missing marker or busy lock
stops the operation. Probes never create files.

- On Linux the dedicated account must own the root, subdirectories and files.
  Use mode `0700` on directories and `0600` on files, including the lock.
- On Windows use NTFS. Restrict the owner and all allow entries on each file
  and directory to the dedicated local account, SYSTEM or Administrators.
  Grant the account read access to the binary and policy, and Modify on the
  data directory and its children for writes. Inherit these restrictions on
  new files. The helper rejects broad or unsupported ACLs, multiple hard links
  and reparse points. The account needs no administrator rights.

## Configure the target

Use [the runner build](README.md) on Linux or the matching Windows helper build.
Install the binary and the following policy outside the data directory. Keep
both under administrator control.

```json
{
  "rootId": "project",
  "backend": "managed",
  "directory": "/srv/agentkit/project",
  "read": true,
  "write": true,
  "export": false,
  "replace": true
}
```

Use a canonical absolute path such as `"C:\\AgentKitData\\Project"` on Windows.
Force the dedicated SSH user to run the helper. For example on Linux use
`ForceCommand /usr/local/bin/ssh-runner file-helper /etc/agentkit/project.json`.
On Windows use a protected executable path such as
`ForceCommand C:\AgentKit\runner.exe file-helper C:\AgentKit\project.json`.
Use public-key authentication only. Disable forwarding, tunnels, PTY and all
other access for this identity. Use a different identity for service actions.

## Configure the runner and app

Add the same root to the target in the runner configuration. Omit the directory.
The `sftp` map supplies the local SSH credentials for either backend.

```json
{
  "roots": [
    { "rootId": "project", "backend": "managed", "read": true, "write": true, "export": false, "replace": true }
  ],
  "sftp": {
    "project": { "user": "project-files", "identityFile": "/etc/agentkit/project-files" }
  }
}
```

The default for `replace` is false. Run `ssh-runner check`. The remote OS and all
root settings must match the runner. Verify actual write permissions in an
isolated directory before use. Changes to the runner configuration require
pairing again. An app can replace files only with both `ssh:files:read` and
`ssh:files:write`, plus explicit read, create and replace rights for that root.
The console includes read and create when you select replacement. Export
requires separate permission.

## Change a file and verify the result

Read the current file version with `ssh_read_file` or use the digest from an
approved download. Stage the new bytes. Request a preview with
`ssh_upload_file`, `mode: "replace"`, `expectedVersion` set to the current
lowercase SHA-256 digest, a fresh idempotency key and `dryRun: true`. Verify
the target, path and both digests. Submit the same change without the preview
flag and wait for separate owner approval. Without a mode the upload only
creates an absent file.

The helper verifies the staged bytes, compares the current contents under
lock, atomically publishes the new file and checks its digest again. Replacement
creates a new file identity with the root's private permissions. Do not rely on
preserving previous metadata, custom ACLs or hard links. A stale or absent file
causes `version_conflict`. Read again and review the changes before requesting
a new approval. If disconnected, inspect the original job and then the current
file before deciding what to do. Never automatically retry an uncertain change.

## Verify on disposable targets

From this directory run `go test ./...` and the Docker or Windows OpenSSH
fixtures in [the runner guide](README.md#conformance). They exercise managed
listing, denied link and broad ACL access, creation, conflicting creation,
reading, replacement, stale versions and verified download. The Linux tests
also race two writers against one expected version. Use only disposable
fixtures. After an interrupted transfer, stop the runner, verify there are no
active helper processes and inspect hidden `.ak-` staging files locally.
Retain the lock file.

# Swarm sandbox

A Cloudflare Worker that gives each Swarm issue its own Linux container with one repository checked
out at one commit. It implements the `SandboxProvider` port of
[`packages/swarm`](../../packages/swarm/src/ports.ts) and is deployed separately from the gateway,
because its container scheduling policy cannot be changed back and the gateway deploys far more often.

> **Hardly tested on Cloudflare.** Everything below was proven with `wrangler dev` and local Docker. One
> trial on Cloudflare covered deploying, opening, commands, saving and restoring a patch, a killed
> container, the idle stop and the time count. Staging Swarm runs have since done real agent work in it.
> A temporary staging application using the pinned image restored a synthetic file from a native snapshot
> after stopping its container. The snapshot was deleted and its disappearance verified. This does not
> establish expiry on hosted customer workspaces or private repository support.

## Use it from another Worker

Bind the `SandboxService` entrypoint. The Worker has no public route.

```jsonc
"services": [
  { "binding": "SANDBOX", "service": "agentkit-swarm-sandbox-staging", "entrypoint": "SandboxService" }
]
```

```ts
import { createSandboxProvider } from '@agentkit-mcp/swarm-sandbox/client';

const sandboxes = createSandboxProvider({
  service: env.SANDBOX,
  loadPatch: (patch) => artifacts.read(patch.id), // bytes, or null when the store no longer has them
});
```

Failures are thrown as `SandboxError`; its `error` has a code, a message and `retryable`. Only
`sandbox_unavailable` leaves open whether an operation took effect. After any other code, `cancelled`
included, nothing of the operation runs any more, except a program that hid or made itself root (see [Run a preview server](#run-a-preview-server)). With `attachOnly`, `open` never starts a container:
use it to save work that may no longer be there. Whoever holds
the binding can open any key, so the caller checks who owns a run, and checks the grant again before
every `open`, including a restore.

## Count and limit the time

The sandbox counts how long the containers of a workspace run, over all their starts. `fund` pays for
running time and answers with the time used:

```ts
await sandboxes.fund(key, 10 * 60_000); // 10 minutes in total, before the first `open`
const meter = await sandboxes.fund(key, 0); // only reads
```

- **The value is a total.** The highest one wins, so repeating a call is safe. It answers also while a command
  runs, and does not keep an idle workspace alive.
- **The workspace stops itself in time.** 4 minutes before the paid time ends it cancels the command, saves
  the change once and stops. 1 minute before the end the container is ended without waiting for anything.
  The command is answered with `budget_exhausted`. If more is paid while the save runs and the save fails, the
  workspace goes on. With 4 minutes or less left, `open` starts no container and is refused as
  `budget_exhausted`. After more is paid, `open` continues from the saved change.
- Legacy workspaces without a rate remain unmetered until payment. For a priced workspace, call
  `fund(key, 0, priceVersion)` first. This records a zero-use meter and pins the image before
  reserving any money. A peer that cannot confirm the tariff blocks the start. Only matching
  positive payments can fund a priced opening. Cleanup retains the receipt across restarts.
- **`usedMs` includes the container that runs now.** It is counted from just before the start until the end is
  confirmed. After a crash or a lost container it is counted until the loss is noticed, so it can be more
  than what really ran.
- **What is not known is said.** `complete` is false when a container may have run without being counted: it
  started under an earlier release, the clock went back, or the workspace was destroyed and no record of it
  was left.
  A workspace without any record is refused as `not_found`.
- **`platformMs` is the part that was certainly our failure:** a setup that failed, the time after the last
  answer of a lost container, and time after the paid end. If the workspace object restarted before the loss,
  it can be up to about 10 minutes too high, because the last answer is stored only now and then.
- **A receipt stays for 14 days after `destroy`**, with these numbers and nothing of the content. `final` says
  that they do not change any more. A workspace that was paid for cannot be opened or paid for again.
  The receipt is read with the key of the workspace, so the caller checks who owns it, as for every other call.

A sandbox Worker of an earlier release has no `fund`; the call is refused as `sandbox_unavailable`.

## Watch the output

`output` answers with what the commands of a workspace printed last, also while one runs:

```ts
let live = await sandboxes.output(key); // the latest text, or null when there is none
live = await sandboxes.output(key, live && { epoch: live.epoch, after: live.next }); // what came since
```

- **It changes nothing for the command.** Reading does not wait for other calls, start a container, keep an idle
  workspace alive or use paid time. Without a reader the result of a command is the same.
- **It is cleaned before it is kept.** Control sequences go, a progress line keeps its last state, and secrets of
  a well-known shape are replaced, also JWTs and passwords in URLs. An unfinished word appears after a
  second, up to an end that may begin a secret. After a secret the rest of its word goes too. It is not a promise:
  an unusual or encoded secret stays visible, and so does one that is printed in parts while the other output
  stream prints in between. So show the text only to the owner of the run, and only as text.
- **What is left out is said in the text.** That is text of more than 8 KB without a space, and the middle of
  output that comes faster than it can be cleaned.
- **It never says what was run.** `command` has the number of the latest command, when it started, printed and
  ended, and its exit code, which is null when it is not known. What the sandbox runs for itself does not appear.
- **`missed` means a gap.** The text was overwritten, and the answer goes on with the latest text. Or the
  workspace object restarted. Then `epoch` is another one, and only what was stored at the end of the last
  command is there.
- **`more` means that the answer was full.** Read again at once to see the rest.

A sandbox Worker of an earlier release has no `output`; the call is refused as `sandbox_unavailable`.

## Run a preview server

A workspace can have one preview server, for an app somebody wants to try while the work goes on:

```ts
const preview = await sandboxes.startPreview(key, { argv: ['npm', 'run', 'dev'], port: 3000 });
await sandboxes.previewStatus(key);
await sandboxes.stopPreview(key); // or (key, 'publishing') before the final change of a run is saved
```

Visits reach it through `SandboxService.fetch`, which only the runtime calls after it has checked the visitor
([ADR 0069](../../docs/adr/0069-live-preview-isolation.md), [`preview-forward.ts`](src/preview-forward.ts)). It
forwards only to the port of the server that was started, at most 20 requests and 4 WebSockets at once, and
starts, pays for and delays nothing.

- **Start waits up to 60 seconds** for any HTTP answer on the port, which is from 1024 to 65535. The server has to
  listen on all addresses; one that stays on the loopback address for about 5 seconds is refused then, without
  waiting for the rest of the minute. Then everything outside its session is ended. If that ended anything, the
  server has the rest of the 60 seconds, and at least 10, to answer again. It answers `ready`, or `closed` with a
  reason, what to do about it and the end of the server's output, cleaned like
  [watched output](#watch-the-output). Starting again replaces the server. It needs the capability `sandbox.exec`.
- **The server has to stay in the session of its command:** no `setsid`, daemon mode or detached process. The
  cleanup around each command spares that session and nothing else, so a server that leaves it later is ended
  by the next cleanup. It runs as `node` with the environment of a command: no credential, and no more network
  than any command.
- **A diff is exact** unless a program made itself root (see below), and apart from direct asynchronous disk
  writes that were already handed to the kernel. The server is paused while the change is read. If it cannot be
  brought to rest within 2 seconds it is ended first. If it ran meanwhile, also when it woke and stopped itself
  again, it is ended and the change is read again. Either way the preview closes as `capture`.
- **A saved change** is taken after the server was ended: `stop`, the idle stop and the paid time end it first.
- **A native snapshot can be inexact.** The server is paused while it is taken, but if it ran meanwhile the
  snapshot is kept and the preview closes as `capture`. A restore does not trust it: it compares a snapshot
  with its patch and uses the patch when they differ.
- **Between those, it can change files** after a command has returned. Without a preview server the cleanup after
  a command prevents that, except for a program that hides its entry under `/proc` or made itself root.
- **It ends** with `stopPreview`, its own command, `stop`, `destroy`, the idle stop, the paid time and the
  container. The state says which. `previewStatus` also closes a server on whose port nothing has listened for 60
  seconds, in every look, of which it takes at least three. Until then, for example during a restart, it answers
  `ready` with a `hint`. It never keeps a workspace alive: asking is no use of it, and the idle limit and paid
  time stay as they are.
- **Closing does not wait.** `stopPreview` records the close and ends the server's session while a command
  runs, which goes on; what had left the session is ended with that command. While a change is being read the
  server stays paused and is ended right after. A stop also wins over a start that was asked for before it.
  Ending a server also continues processes that a running command had stopped on purpose.
- **Its output** is in `/tmp/swarm-preview.log` in the container, at most 1 MiB, which starts over when full.
  It is not cleaned there.
- **The server is code of the workspace.** It runs as the same user as every command, so it can disturb them, for
  example by stopping their processes; such a command waits until its time limit or until `stopPreview`, which
  lets it go on. A diff, `previewStatus`, `open` and ending the server do not depend on any process the server can
  stop. On Cloudflare the user `node` keeps the capabilities of the container. A program that sets out to do so
  can therefore become root there, which no cleanup, pause or stop notices: it can outlive its command or the
  preview, change files while a diff is read or a change is saved, and disturb the control program, without any
  error. Only the end of the container surely ends it: destroy the workspace and open it again from a checkpoint.

A sandbox Worker of an earlier release has no preview; the calls are refused as `sandbox_unavailable`.

## Set up

1. Turn on Containers with the `durable_object` scheduling policy for the Cloudflare account.
2. Check the build with `npx wrangler deploy --dry-run --env staging`. It builds the image, so it needs
   Docker.
3. Deploy staging with `pnpm deploy:swarm:staging`, see
   [Swarm on staging](../../docs/release-and-deploy.md#swarm-on-staging). Production has no release path yet.

On staging the GitHub Worker is bound for private repositories. Elsewhere only public ones work until you bind
a Worker entrypoint as `REPOSITORY_CREDENTIALS` that implements `RepositoryCredentials` in
[`src/egress.ts`](src/egress.ts). It gets
the approved installation id and the repository id and returns a read-only token for exactly these, or throws.
A workspace with an installation id is refused without this binding, and its repository is never read without a
token. A workspace without one never asks for a token.

Before reopening an installed workspace or restoring a checkpoint, the sandbox calls
`mayRestore` on that same binding. The broker checks the current installation, permissions,
selected repository ID and name with GitHub even if an earlier read token remains valid. An
offline snapshot still needs this check. Missing support or an outage blocks recovery and
preserves the checkpoint for retry. Attaching to a running workspace requires the same check,
even when no new container can be started. Acknowledged patches remain in artifact storage.
Deploy the GitHub Worker before the sandbox and roll back in reverse order.

## How work survives

The authority is the base commit plus a patch from the artifact store. The patch holds edited, new,
deleted, binary and mode-changed files, and symbolic links. `open` restores in this order:

1. A running container is used as it is.
2. A change saved when the container stopped, if nothing was opened since or it is newer than the
   checkpoint.
3. A native snapshot, only if snapshots are on, this workspace took it, the image digest is the same
   and its content matches the checksum of the patch.
4. A fresh image, a checkout of the base commit, and the patch after its checksum is verified.

The `origin` in the answer says what happened. Only `attached` and `parked` prove that no work is
missing: `parked` means that the container was stopped after saving and that this is all of its work.

On stop, the sandbox saves the change together with its byte count and SHA-256 digest, even when it
is empty. It removes any leftover chunks. On restart it checks each chunk, the length and the digest
before starting a new container. A damaged save can fall back to a verified checkpoint patch for the
same base commit. This reports `patch`, so the runtime can warn about later edits. Without that
checkpoint recovery stops with `checkpoint_invalid`. Older saves without a digest still need every
chunk and can only return `patch` or `fresh`. Processes and preview servers must be restarted.

To roll back, stop new coding starts and drain active runs before reverting the sandbox and runtime
together. The older build can read the chunks but skips these checks. Keep coding off until the
checks are back. No storage migration is needed.

A container can die at any moment, also in the middle of a call. When it leaves a call unanswered for 15
seconds (5 minutes while it starts, 1 minute while it ends), the workspace object ends itself and the call
is refused as `sandbox_unavailable`. Stored work stays, and the next `open` starts with a new connection.
Three calls are only given up, and the object goes on: the check in `open` whether the container still
runs, the idle limit it is given after a restart of the object, and a native snapshot.
In `wrangler dev` a call that is sent at the very moment the container dies can block the connection for up
to 20 minutes even then, because of two defects of local workerd. The workspace is refused as unavailable
for that time.

**Not saved:** files that Git ignores (installed packages, build output) unless they were added with `git add -f`,
and commits as such; their content is saved as uncommitted changes. A nested Git repository cannot be saved and is
refused, so submodules and Git LFS are not supported.

## Security

- The container has no direct internet access. Git may only read the approved repository through
  the gateway at `github.com`. Pushes are refused. Verification commands have no repository access.
  Registry reads require both `sandbox.exec` and `sandbox.packages`. The gateway accepts npm and
  Yarn registries, PyPI package indexes and metadata, and files under `files.pythonhosted.org/packages/`.
  During automatic verification only the install step can use these grants.
- The gateway adds the repository token to the request. It is never in the container's files,
  environment or processes.
- File paths must stay inside the workspace, also through symbolic links. Commands run as the user `node`, not
  root. On Cloudflare they keep the container's capabilities and can become root inside it. In production the
  virtual machine around the container is the real boundary.
- A preview server is paused, continued and ended by a fixed program of the sandbox that runs as root, so that an
  ordinary process of the workspace cannot interfere with it. To signal the processes of `node` all at once it
  takes their user id as its effective id only, behind a real id that nothing else has.
- An allowed address can still carry data out: a registry request can hold text in its URL. Grant
  `sandbox.packages` only when needed.
- Before returning or saving a patch, and again before applying it, the sandbox checks the whole diff
  for credentials recognized by the gateway or Swarm. A failed check leaves the last good save intact.
  A native snapshot also needs a clean diff. These checks cannot see through binary encodings, identify
  arbitrary passwords or inspect ignored files. Keep snapshots disabled wherever safe capture is uncertain.
- [Output to watch](#watch-the-output) is searched, but only for well-known shapes. Whoever holds the binding can read
  it with the key of the workspace.

## Limits

| What                                   | Limit                                           |
| -------------------------------------- | ----------------------------------------------- |
| Container                              | `standard-1`: 1/2 vCPU, 4 GiB memory, 8 GB disk |
| One command                            | 1 hour, 8 MiB of kept output                    |
| Output to watch, per workspace         | 256 K characters, 64 K in one answer            |
| Output to watch, stored                | The last 32 K characters                        |
| Preview server                         | One, 60 s to answer, 1 MiB output file          |
| One file, and one patch                | 16 MiB                                          |
| Checkout, saving, or restoring a patch | 5 minutes per step                              |
| Containers at once                     | None here; the coordinator has to limit them    |

The default image includes Git, Node, npm, pnpm, both Yarn generations, Bun, Python, pip in a
virtual environment, uv and a native build toolchain. Chromium is a separate image target.
See [automatic verification](../../docs/swarm-verification.md) for supported lockfiles, setup limits
and diagnostics. Git dependencies cannot fetch arbitrary repositories. A renamed repository needs
its new name.

## Cleanup

- `destroy` removes the container, the snapshots and everything stored except the
  [receipt](#count-and-limit-the-time). A crash, a refused deletion or a
  container that does not answer is retried about every minute until nothing is left, because what exists
  is recorded first. The output to watch goes first.
- After 10 idle minutes the change is saved and the container stops. If saving fails, also because the
  container does not answer, it is tried again a minute later. After 5 failed attempts the container is
  stopped without saving, and the last checkpoint remains.
- A native snapshot that takes longer than 5 minutes is not used, but it is recorded when it arrives and
  then removed with the workspace, or at once if the workspace is already gone. If the workspace object ends
  before that, an operator finds the snapshot by its name, `swarm-` and the object id.
- A workspace nobody has used for 14 days removes itself. Its receipt goes 14 days later.

## Native snapshots

Off by default and in beta at Cloudflare. They restore installed packages too. To turn them on, set
`NATIVE_SNAPSHOTS` to `on`, set `CLOUDFLARE_ACCOUNT_ID`, and add the secret `SNAPSHOT_API_TOKEN` with the
permission Workers Containers Write. All three are required, because a Worker can create a snapshot but
only the API can delete it. Check them on staging first.

Each saved chain expires 24 hours from the first capture by default. A staging sandbox with both
`DEPLOY_ENV=staging` and `SWARM_G2_LIMITS_ENABLED=true` may retain a new chain for up to three days.
The sandbox has its own configuration. Neither variable enables snapshots. Existing deadlines are
stored with the IDs and cannot be extended by a later capture. Missing deadlines count as expired.
At expiry, restore uses the authorized patch, even while a provider deletion is still pending. The
alarm deletes children first and retries failures. Destruction still initiates immediate removal.
To roll back, stop new captures and keep deletion credentials until every chain is gone.

A crash between creating a snapshot and recording it leaves one behind. Its name starts with `swarm-`,
and Cloudflare deletes it after 30 days.

## Roll back

A new version, an earlier one or a changed variable reaches a busy workspace only when it is idle, after
eight hours at most (`code_update_strategy` in `wrangler.jsonc`). For something urgent add
`--durable-objects-code-update-mode immediate` to the deploy or rollback command. It cuts off commands at
work; the agent is told and they are not repeated.

- **Snapshots misbehave:** set `NATIVE_SNAPSHOTS` to `off`. Restores use the patch. Keep the account id
  and token until old snapshots are deleted, or cleanup cannot finish.
- **A release misbehaves:** go back with `npx wrangler rollback --env <environment>` from this folder. An earlier
  release that does not count time ignores the paid end, and containers it starts are missing in `usedMs`, which
  `complete` does not always show. So first end the runs that pay for their time. Whether a rollback also restores
  the earlier image is untested.
- **Stop using it:** remove the service binding from the caller. Idle workspaces stop after 10 minutes and
  remove themselves after 14 days, their receipts 14 days later. Delete the Worker only after that, because
  nothing else deletes its snapshots.

## Cost

Calculated from Cloudflare's list prices of December 2026, not from a bill, and without included usage,
Workers, Durable Objects, traffic and image storage:

- A `standard-1` container costs about $0.074 an hour at full CPU and $0.038 an hour while idle.
- The 10 idle minutes before a stop cost about $0.006.
- A stopped workspace costs only its stored patch.

## Measured locally

These numbers are from **local Docker, not from Cloudflare production**. They show the overhead of this
code, not what users will wait for.

- **Machine:** virtual machine with 4 vCPU (Intel Xeon, 2.30 GHz) and 15.7 GiB memory, Linux 6.18, Docker
  29.10.1 with `runc`, 2026-12-22. Other work ran on it at the same time.
- **Method:** 10 samples after one warm-up round, taken by
  [`test/docker/measure.test.ts`](test/docker/measure.test.ts) through a service binding. The image was
  already present. The repository is a tiny fixture served from the same machine, so there is no real
  network time. CPU and memory are the container's cgroup counters. Docker applied none of the
  `standard-1` limits.

| Measured                                                       | Lowest | Median | Highest |
| -------------------------------------------------------------- | -----: | -----: | ------: |
| Cold start, no repository (ms)                                 |    623 |    791 |    1103 |
| Cold start and checkout (ms)                                   |    707 |    905 |    1331 |
| One short command (ms)                                         |     90 |    115 |     169 |
| `npm test` of the fixture (ms)                                 |    345 |    449 |     498 |
| CPU time of that `npm test` (ms)                               |    276 |    337 |     381 |
| CPU time while idle for 5 s, including the reading itself (ms) |     30 |     33 |      50 |
| Memory after checkout (MB)                                     |    1.5 |    1.8 |     1.9 |
| Peak memory of install and test (MB)                           |   53.1 |   53.8 |    54.3 |
| Disk written by checkout, install and test (MB)                |    3.1 |    3.1 |     3.1 |
| Save the change (ms)                                           |     97 |    120 |     191 |
| Restore from base commit and patch (ms)                        |    565 |    834 |    1211 |
| Take a native snapshot (ms)                                    |    654 |    821 |     945 |
| Restore from a native snapshot (ms)                            |    435 |    501 |     807 |
| Destroy (ms)                                                   |     60 |     93 |     215 |

The image takes 476 MB on disk, 118 MB compressed.

## Test

```sh
pnpm test                          # no Docker
pnpm test:docker                   # real containers, a local Git server and a local package registry
MEASURE=10 pnpm test:docker measure
```

The Docker tests never contact GitHub or a package registry, apart from building the image, and make no
paid call.

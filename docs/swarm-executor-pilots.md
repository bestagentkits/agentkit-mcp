# Swarm workspace pilots

These opt-in changes belong to [#484](https://github.com/bestagentkits/agentkit-mcp/issues/484). All measurements below use isolated synthetic inputs. No hosted run, billable model request or production switch was used. Keep the pilots off outside a separately approved trial.

## Workspace size and time [#490](https://github.com/bestagentkits/agentkit-mcp/issues/490)

An omitted `workspace` keeps the existing coding profile. Research makes no workspace reservation. To offer explicit sizes, deploy matching sandbox, runtime and gateway versions. Configure `SWARM_WORKSPACE_IMAGE` on the hosted runtime with the actual sandbox image digest, including the `sha256:` prefix. The value is optional and has no default. Preview a coding request with `workspace` set to the size. The quote carries a versioned rate, resources, purpose, image and deadlines. Dedicated and connected-data runs cannot request this pilot.

| Workspace  | Purpose     | vCPU | GiB RAM | GB disk | µUSD per 300 s | Initial hold per agent, µUSD |
| ---------- | ----------- | ---: | ------: | ------: | -------------: | ---------------------------: |
| standard-1 | Baseline    |  0.5 |       4 |       8 |          6,168 |                       12,336 |
| standard-3 | Build       |    2 |       8 |      16 |         18,336 |                       36,672 |
| standard-4 | Large build |    4 |      12 |      20 |         33,420 |                       66,840 |

[Cloudflare pricing](https://developers.cloudflare.com/containers/platform/pricing/) and [instance limits](https://developers.cloudflare.com/containers/platform/limits/) inform the full-CPU ceilings. The rate is a workspace estimate. It excludes model, Worker, storage, transfer and other service charges. The run holds two five-minute slices before startup. Settlement prorates each slice by milliseconds, rounds up to whole microdollars and releases unused holds. The sandbox checks that its configured image matches the funded version before launching. Capacity can still fail at allocation.

Deploy the sandbox before the runtime. A priced attempt registers its tariff and a zero-use
meter before reserving the first slice. A failed image check or interrupted payment can then
settle without charging for an unused workspace. A missing record alone cannot establish zero
usage. Keep earlier charges and uncertain amounts until the matching meter confirms at least
the usage already observed, even after restart or content deletion.

The signed budget version `ws1.<base price version>.<size>.<image digest>` follows the approval, reservations, workspace and meter. Existing versions keep their rates. A changed quote requires fresh approval. There is no hot resize. Save and verify a patch, end the old workspace and submit a replacement with new terms. Remove the runtime image setting to stop new offers. Preserve the old image and version handlers until accepted attempts settle.

A priced verification phase lasts up to 15 minutes. Each install has at most five minutes and each check at most ten. Remaining phase time, run deadline, authorization, cleanup and paid shutdown can shorten these windows. Interactive shell remains capped at 600 seconds. Longer builds use the separate job tool. The final check renews funded time while active and stops on cancellation. A repeated check must verify the saved patch hash before using a restored workspace. A job exit code alone never certifies the patch.

## Background jobs [#491](https://github.com/bestagentkits/agentkit-mcp/issues/491)

Deploy the sandbox first, then the coordinator and runtime. Enable `SWARM_LONG_JOBS=on` on both sandbox and runtime for a priced workspace. Mixed versions keep status and cancellation available. New jobs require a sandbox advertising `jobsV2` and a fresh `sandbox.exec` decision that includes an absolute expiry. Pi can use `build_job` with a stable `id` and one of four actions.

- `start` takes a command and optional `timeoutSeconds` from 1 through 3,600. Checkpoint before dispatch. The deadline cannot exceed the current grant expiry, even after renewal. Reusing the same ID and command retrieves the original receipt without extending the deadline.
- `status` accepts an optional `waitSeconds` up to 90. After losing a reply, query the same ID. Never retry with a new ID without checking the previous outcome.
- `logs` returns bounded, redacted output for the most recent job. Continue with the returned `epoch` and `after`. A changed epoch can indicate a gap. Avoid sensitive commands because redaction only recognizes known patterns.
- `cancel` records a terminal receipt even if the start has not arrived. The sandbox destroys the VM to remove descendants before confirming a stop. Repeating cancellation is safe.

The sandbox persists the attempt, instance identity, generation, command digest and deadline before dispatch. It retains at most 100 receipts per attempt. A 30-second alarm checks authority, time and funds. The runtime renews time against the same run budget. One active writer blocks changes, verification and completion. On completion the sandbox captures an authorized patch and destroys the VM. Ignored build output and running processes do not survive. Reconnecting the agent can recover a job. Losing the sandbox supervisor or VM leaves no trusted exit channel, so the job is interrupted and cannot pass.

For rollback, stop new starts on the runtime, cancel active jobs, then disable the sandbox switch. Verify the terminal receipt, VM teardown and final workspace meter. Retry any failed teardown. Do not discard the observer or purge storage to clear an uncertain job.

## Registry and browser [#495](https://github.com/bestagentkits/agentkit-mcp/issues/495)

The only new network purpose is `SWARM_REGISTRY_POLICY=npm-ci-v1` on the sandbox. A priced install needs `sandbox.exec` and `sandbox.packages`. During automatic `npm ci`, the broker permits GET for exact public npm tarballs declared in the selected lockfile with SHA-512 integrity. It allows up to 128 entries, 48,000 characters of pins, 2 MiB per archive and 15 seconds per response, bounded by the command grant. It rejects redirects, unexpected hosts, paths, methods, lengths and hashes. The guest supplies no forwarded headers and receives no provider token. Missing pins and other registries cannot use this grant. Disabling the policy rejects previously issued grants on the next broker request. Reopening and finishing a verification command reinstall the base restrictions.

The [optional browser image](../apps/swarm-sandbox/test/setup-fixtures/README.md) uses a fresh context against a loopback preview in the same workspace. Request the preview through the current attempt and stop it after the check. Use a short shell timeout around `swarm-browser-check 3000 main Fixed`. This fixture records only a TAP assertion. It exercises a mismatch, a pass, a cross-port request, a redirect and an unavailable preview. It never imports personal browser state, captures a screenshot or emits page text. Leave the default workspace target in place for rollback and stop existing previews. A hosted browser image and preview route were not enabled.

## Package reuse and native snapshots [#493](https://github.com/bestagentkits/agentkit-mcp/issues/493)

**Keep package reuse off.** Only the versioned broker can use `SWARM_PACKAGE_CACHE=on`. A private run or missing partition bypasses reuse. The partition binds owner, attempt, repository, commit, image, platform, manifests and lockfiles, tool versions, install plan and policy. The broker rechecks the lockfile digest on every hit and discards invalid bytes. The frozen installer still checks integrity. Turn the switch off to stop reads and writes, including for an existing grant. The `swarm-registry-v2` namespace holds only verified public archive bytes with a 900-second freshness limit. For urgent deletion purge affected cache keys and confirm misses before reuse. No production hit-rate or latency improvement has been established.

**Defer native snapshots.** A full VM may contain credentials outside the checked patch. Encryption, retention and deletion have not been independently established on the provider. Explicitly priced workspaces reject both creation and restore even if `NATIVE_SNAPSHOTS=on`. Leave the flag off. Before any separate pilot, require privacy approval and limit the entire chain to the shorter of approved retention and 24 hours. Existing staging G2 settings can permit three days and are unsuitable for that pilot. Keep the deletion binding and alarm operational through rollback. Confirm every provider ID is gone, including children, late receipts and any `swarm-<object>` orphans. A queued delete is insufficient. Recovery rechecks repository access and uses the pinned commit plus a verified patch, including new files. Reinstall and rerun interrupted checks.

## Local qualification

The cache comparison uses one and ten serial attempts. Each attempt runs a cold install, a warm install and an install after patch recovery. A broker fixture supplies a deterministic 222-byte archive. Real offline `npm ci` and Node check the package and unchanged lockfile. The CPU and RAM profiles are simulated in this table. A patch row recovers the authorized source, never a VM snapshot. Times include opening the workspace. The cost estimate also includes the check, using the selected ceiling. All 33 checks passed.

| Attempts | Mode  | Setup p50 / p95, ms | Cache hits | Mean estimated µUSD per check |
| -------: | ----- | ------------------: | ---------: | ----------------------------: |
|        1 | Cold  |       5,865 / 5,865 |        0/1 |                           126 |
|        1 | Warm  |       1,229 / 1,229 |        1/1 |                            29 |
|        1 | Patch |           905 / 905 |        1/1 |                            22 |
|       10 | Cold  |       1,355 / 6,842 |       0/10 |                         181.5 |
|       10 | Warm  |       1,160 / 3,214 |      10/10 |                         112.9 |
|       10 | Patch |       1,044 / 3,328 |      10/10 |                          87.2 |

These are small local samples with no network latency. Setup order, process warmup and host contention affect the results. The maximum Node check RSS was 28,668 KiB. The largest workspace occupied 124 KiB.

### Isolated container measurements

The fixture ran the same npm project and browser assertions inside disposable networkless Docker containers with the listed CPU and memory limits. The image build used the repository's pinned targets and tool versions. The executor required HTTPS transport and its build-time CA for the same Debian snapshot. Each container had a read-only root and 384 MiB workspace tmpfs. Workspace disk values below measure files in that tmpfs at exit. They do not qualify Cloudflare's disk capacity.

| Profile    | Check   | Startup including local queue, ms | Total ms | CPU s | Peak MiB | Workspace KiB | Estimated µUSD |
| ---------- | ------- | --------------------------------: | -------: | ----: | -------: | ------------: | -------------: |
| standard-1 | npm     |                            94,412 |  106,823 |  3.74 |     57.9 |            24 |          2,197 |
| standard-1 | Browser |                            65,021 |   99,903 | 15.06 |    127.2 |             0 |          2,055 |
| standard-3 | npm     |                            31,388 |   36,425 |  2.75 |     57.8 |            24 |          2,227 |
| standard-3 | Browser |                            24,422 |   34,648 |  9.28 |    127.7 |             0 |          2,118 |
| standard-4 | npm     |                            49,089 |   54,743 |  2.56 |     58.1 |            24 |          6,099 |
| standard-4 | Browser |                            66,790 |   76,556 |  9.23 |    128.1 |             0 |          8,529 |

Docker launched each pair serially. Local VFS copies under concurrent test load dominated elapsed time. The first pass overran the test harness clock for the smallest profile and the Docker launch clock for the largest. The matrix allows 180 seconds per Docker invocation while the guest program remains capped at 75 seconds. Estimates apply the profile ceiling to total local wall time including image preparation. These measurements do not support a hosted speed or cost ranking.

### Reproduce

Run these from the repository root. Build both local image targets first for the last command as described in the [fixture guide](../apps/swarm-sandbox/test/setup-fixtures/README.md).

```sh
pnpm --filter @agentkit-mcp/core exec vitest run test/swarm/swarm-terms.test.ts
pnpm --filter @agentkit-mcp/swarm-runtime exec vitest run test/verification.test.ts test/build-job.test.ts
pnpm --filter @agentkit-mcp/swarm-sandbox exec vitest run test/jobs.test.ts test/egress.test.ts test/registry-cache.test.ts test/sandbox.test.ts test/preview.test.ts
SWARM_EXECUTOR_MATRIX=10 pnpm --filter @agentkit-mcp/swarm-sandbox exec vitest run test/qualification.test.ts --reporter=verbose
SWARM_EXECUTOR_MATRIX=10 pnpm --filter @agentkit-mcp/swarm-sandbox exec vitest run --config test/setup-fixtures/vitest.config.ts --reporter=verbose -t 'matching build'
```

The job suite advances a synthetic clock through 25 minutes without a caller, checks redacted logs, then verifies a single final meter. It also covers repeated cancellation, budget expiry, rollback, stale callbacks and forced teardown during capture. A 25-minute live Cloudflare job, hosted resource availability and actual billing remain unverified.

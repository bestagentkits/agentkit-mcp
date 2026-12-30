# Swarm Pi trials and execution decisions

[Tracking issue 484](https://github.com/bestagentkits/agentkit-mcp/issues/484) separates changes that can ship with
the current permissions from experiments that need an owner decision. The coordinator and Pi stay on Durable
Objects. A separate, disposable sandbox runs repository code. Keep the ordinary gateway's owner and spend
limits. No live load grant, external runner, parser service, new image or generic write permission ships with this change.

| Operator question                              | Evidence and control                                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Can an isolated cohort share a hard stop?      | [Trial pool](../packages/swarm/src/trial.ts), [race and recovery tests](../packages/swarm/test/trial.test.ts) and the replay below |
| Does smaller context or parallel reading help? | [Pi measurements, file inputs and rollback](swarm-pi-pilots.md)                                                                    |
| Which builds need different resources?         | [Workspace profiles, jobs, cache and egress](swarm-executor-pilots.md)                                                             |
| Can connected tools do more?                   | [Connected reads and draft pilot](#connected-reads-and-drafts)                                                                     |
| Should execution move?                         | [Runner decisions](#runner-decisions)                                                                                              |

## Reproduce the zero-spend checks

Use Node 22.13+ with the pinned pnpm and a frozen install. These commands operate offline after installation.

```sh
node packages/swarm/trial.mjs
node packages/swarm/trial.mjs --simulate
pnpm --filter @agentkit-mcp/swarm exec vitest run trial coordinator
```

The first command replays [the three frozen batches](https://github.com/bestagentkits/agentkit-mcp/actions/runs/51563618710).
Their Swarm arms used Docker and a subscription. The reference totals are 6,321.997 seconds of wall time,
13,427.245 workspace seconds, 15,378.452 agent seconds, 1,983 settled calls and 79,290,127 cached, 2,554,101
uncached and 808,369 output tokens. The accepted count was 21 of 30, graded by AI. Multiply by
360,000 / 6,321.997 for continuous occupancy, or 100 / 3 for one batch per team.

| 100 teams, USD before other overhead    | Flash peak | Workspace | DO duration | Total peak | Total off-peak |
| --------------------------------------- | ---------: | --------: | ----------: | ---------: | -------------: |
| One batch each                          |      73.73 |      9.20 |        1.87 |      84.81 |          47.94 |
| Refill for an hour at 96.88% cache hits |     125.96 |     15.72 |        3.20 |     144.88 |          81.90 |
| Refill with 90% cache hits              |     220.22 |     15.72 |        3.20 |     239.14 |         129.03 |

The second command runs the real coordinator in isolated SQLite with scripted executors and a virtual
clock. Each of 10, 25, 50 and 100 slots gets ten assignments plus a closing review. Five model receipts
per assignment produce 550, 1,375, 2,750 and 5,500 simulated calls. A separate virtual hour admits two waves
of 100 on the same budget, checks 200 reviews and 2,200 terminations and requires zero unresolved holds.
Latency and cache inputs to the decision logic are synthetic. This verifies scheduling and reconciliation only.
The [operational drills](swarm-benchmark.md) for an unattended night, phone handoff, checkpoint recovery and
resume still require separate evidence. The live capacity and release verdict remains **unmeasured**.

## Trial authority and stop procedure

1. Before any paid work, obtain a distinct signed authorization and funding for each probe and for the hour.
   Verify only public [frozen fixture revisions](../test/swarm-benchmark/batches), the workspace digest, account,
   remaining daily allowances, direct DeepSeek grant, pinned tariff and expiry. The serving alias was
   `deepseek-flash` resolving to `DeepSeek-V4.1-Flash-1214` on 2026-12-29. Recheck
   [rates](https://api-docs.deepseek.com/quick_start/pricing/) and [account concurrency](https://api-docs.deepseek.com/quick_start/rate_limit/).
   Subtract existing work from the provider and application quotas. Require headroom for 300 requests and
   300 standard-1 instances, 150 vCPU, 1,200 GiB RAM and 2,400 GB disk. A published quota guarantees no throughput.
2. Only a trusted staging operator can supply a `TrialAuthority` to a separate `SwarmCoordinator`. Use **one**
   durable database for every slot in that grant, including retries, refills and process restarts. Never attach
   a separate budget per run. The ordinary hosted one-DO-per-run path cannot enable a trial through a request
   parameter. The trusted adapter must verify the operator and use current revocation and allowance information
   for `active`. Use `verifyTrialGrant` with an operator-pinned ES256 verification key, issuer
   `agentkit-swarm-staging`, audience `swarm-trial-v1`, operator subject and unique trial ID as jti.
   Match the profile to the signed nbf and exp. Reserve the isolated daily limits before signing.
   Run `preflight` on the verified profile, trusted clock and net account quotas before each probe.
   For a complete hour, explicitly sign up to five additional minutes of `setupMs` before the
   measurement. Wait until the signed start. Allow enough time for setup and the full measurement
   before expiry. Each submitted run must retain its evidence beyond the grant's end. Admission
   rejects shorter retention without extending the owner's policy. The $200 ceiling and expiry
   never move. Pin the actual image and direct account. Reject missing or invalid authorization.
3. Keep 10 assignments plus review, 3 concurrent agents, 200 turns and 2 attempts. Hold $3 per run **including**
   the $0.50 review reserve. A full start holds $300 against independent gateway and owner ceilings of at most
   $500 each. Lower repo or client ceilings still bind. The whole pool retains its allowance across midnight.
   A distinct $200 experiment limit includes settled spend, pending or unknown operations, the worst case for
   the next operation and explicit cleanup headroom. Use the lower of the archived input cache hit ratio
   and the lowest ratio observed in the probes. Include setup and a 20% margin before rounding to
   micro-USD. The reference hour alone with margin is $173.86. At 95% hits it exceeds $204 before
   cleanup, so a $200 trial must stop even at that threshold. Never raise the limit to finish a test.
4. Retry the identical queued request in FIFO order within one minute. Only its digest is retained in the
   ticket. Terminal and previously purged runs retain their slots through termination acknowledgments
   and uncertain billing. Actual charges still count after the slot is released. Retain
   the pinned database until reconciliation. Do not reopen a stopped grant or alter a tariff to resume it.
5. Use [assess](../packages/swarm/src/trial-replay.ts) in order at 10, 25, 50 and 100, for at least five
   minutes and 500 requests each. Use bounded backoff with Retry-After and at most three retries within
   the deadline. Reduce for 1% 429s in any five minutes or twice the 10-team p95. Reforecast below 95% cache.
   A separately approved hour requires 3,600 seconds at target and includes refills. Save time at capacity
   and the reason for any stop. An interrupted series remains incomplete.
6. Call `stopTrial()` on revoked authority, recovery, isolation or accounting failure. Keep ticking for cleanup,
   reconcile unresolved calls once by ID and retain receipts. No purging, database rotation or cost reset as
   a substitute for reconciliation. Return to normal admission on a separate non-trial database.

## Reading measurements

The local benchmark saves `measurements.json`. The trusted exporter
[trialReport](../packages/swarm/src/diagnostics.ts) takes local run identifiers and optional host samples.
It emits no identifiers, prompts, paths, credentials or tool bodies. The stage table admits at most 512
unique keys per attempt. Timings use nearest-rank p50 and p95 in milliseconds. Queue measures time since run
creation, dispatch measures delivery, model wait covers reservation to settlement. Setup, restore, install,
tool, verification and cleanup can overlap. Never sum those percentiles or treat wall time as CPU.
Absent CPU, peak RAM, host cache state and DO duration are null. Supply acceptance from the independent grader.
The cohort cost per accepted result includes failed work and stays null on missing acceptance or unresolved money.

Usage counts cached and uncached input separately, and includes reasoning in provider output. The hit ratio uses
input tokens. The 429 fraction excludes known unsent operations unrelated to throttling. Agent, compaction,
review, workspace and tools have separate held, unknown and settled amounts in micro-USD. Repricing is a
counterfactual. Preserve every historical settlement. The reference Flash rates per million tokens are $0.006,
$0.30 and $1.20. Peak UTC is 01–04 and 06–10 on weekdays excluding the supplied Chinese holiday dates. Use
the higher endpoint if a request straddles a boundary. Apply the half-price discount only to the model.
Compare against provider receipts and charge unmeasured overhead separately. [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)
assumes full CPU at $0.074016 per standard-1 hour. [DO duration](https://developers.cloudflare.com/durable-objects/platform/pricing/)
assumes $0.00576 per active object-hour. Base fees, network, storage, extra workers and allowances vary.

## Connected reads and drafts

Migration `0093_swarm_client_pause` adds a nullable gateway marker before the client pause RPC.
It blocks new reservations, tool dispatch, delivery of late replies and draft creation.
If a pause reply is lost, retry the command with the original request ID or resume explicitly.
Before a conflicting command the gateway replays the original pause ID. Late delivery cannot apply the pause twice. A confirmed pause also blocks access after the marker clears. An older reply cannot remove a newer marker.
Keep the column on rollback. Older gateway code cannot enforce the marker, so drain pending pauses before reverting.
Resuming restores access only while the run, sources and approvals are still valid. Owner history
stays readable during a pause.

The normal limit is ten tools and 100 connected calls per run. On a compatible runtime with GATEWAY,
`SWARM_EXTENDED_READS=on` advertises support. Only then enable `SWARM_TOOLS_EXTENDED_ENABLED=true` on a
gateway that already allows tools. A list of 11–20 tools selects `reads-v2` with 300 reads across all agents.
The general tool budget, approval, schemas, deadlines and result bounds still apply. Turning either gate off
refuses further expanded reads. Older peers reject unsupported terms. Connected coding remains patch-only
with no package downloads, network, preview or publication.

The [staging draft pilot](../packages/core/src/swarm/staging-draft.ts) has no public endpoint. The owner must
see and approve the precise body, resource and destination. A verifier binds the owner, client, grant, live
research run, request ID, canonical digest and draft-1 decision to at most five minutes. Only an encrypted
owner-inbox draft can be created. Duplicate delivery returns the existing ID, including after a lost response.
Revoke deletes the ciphertext and prevents recreation. Run `purge()` after expiry. Remove the adapter for
rollback. Sending, publishing, generic writes and connected coding are outside this pilot. Enabling it
requires a separate permission review.

## Runner decisions

**#497 — Defer external and device execution.** The frozen tasks demonstrate lengthy commands and provider
throttling. No task establishes a private network, native extension, GPU or paired-device requirement after
the local improvements. Prefer a priced workspace, a scoped broker or an isolated JS extension first.
[The executor comparison](swarm-verification.md) covers CloudHarness, Dewee DevBox and dedicated Docker.
A new runner adds a second trust domain, transport latency, storage and idle compute. Its price, retention
guarantees and p95 remain unknown. No fixture data left the test environment for an external runner.

Reopen for a measured gap. Negotiate capability, region, egress, CPU, RAM, time, maximum price, retention,
deletion and expiry through SandboxProvider before consent. Pin extension and image versions. Pair devices
explicitly. Never copy home directories, sessions or model keys. Require a separately approved public
fixture and verify generation fencing, disconnect, cancellation, revocation, cross-tenant denial, restore,
cleanup, trusted receipts and billing before adoption. Keep Cloudflare available and refuse unsupported work.

**#498 — Keep Pi in its Durable Object.** The [local measurements](swarm-pi-pilots.md) demonstrate lower
context volume and read payload, with slower p95 in the small scripted comparison. These measurements
do not isolate DO CPU or RAM as a remaining bottleneck. The historical 429s and long verification commands
remain outside the Pi process. No mandatory native dependency was identified. A second trusted container
would add startup, RPC, controller and storage costs. No Node speedup or cost saving is established.

If separately authorized, compare AttemptExecutor implementations using identical 3 × 10 tasks, Pi,
prompts, model, image, revision, grants, concurrency and budget. Randomize order, split cold and warm,
repeat and report uncertainty. Keep credentials and state authority at the gateway and coordinator.
Separate trusted Pi from the untrusted checkout. Require leases, sequence numbers, generation fencing,
acknowledged writes and recovery at the last acknowledged checkpoint. Inject runner and DO loss, missed
acknowledgments, duplicate dispatch, budget exhaustion, revocation and late writes. Reject any loss,
duplicate effect, overrun or isolation failure. Require native necessity or at least 20% lower p95 with
no acceptance regression and at most 10% higher cost per accepted result including the runner. Roll back
by draining the runner and restarting from a compatible acknowledged checkpoint under a fresh generation.

# API Vault beta scorecard

A dated record of the beta qualification of API Vault (issue
[#166](https://github.com/bestagentkits/agentkit-mcp/issues/166), epic
[#158](https://github.com/bestagentkits/agentkit-mcp/issues/158)). It is not current authority:
re-run the commands below before relying on a figure. Setup and operations are in
[API Vault: setup and operations](api-vault-operations.md).

- **Measured on:** 2026-12-17 (UTC), commit `544dd5c` (branch `feat/api-beta`, on `dd4b242`).
- **Machine:** Intel Xeon @ 2.30 GHz, 4 vCPU, 15.7 GB, Linux; Node v22.23.5; node:sqlite store;
  in-process MCP client and fake upstreams. No Cloudflare Workers or D1 run (see remaining risks).
- **Targets:** the beta targets of epic #158, unchanged since P0; no post-P0 change was recorded.

## Result

| Target                                 | Measured                                                                                                                                            | Verdict            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| ≥27/30 agent tasks with the gateway    | **Not measured.** The model provider refused every request (`429 credit_balance_exhausted`). The runner is delivered; the reference replay is 30/30 | **Blocked**        |
| Search P95 <200 ms at 1,000 endpoints  | 24.6 to 25.9 ms over 1,030 endpoints (tag-filtered 21.1 to 23.0 ms), three runs                                                                     | Met (node:sqlite)  |
| Gateway P95 <100 ms excluding upstream | 12.7 to 12.9 ms (P50 6.8 to 6.9 ms), three runs                                                                                                     | Met (node:sqlite)  |
| Initial MCP discovery <2,000 tokens    | Full agent listing 9,593 estimated tokens (17 tools). API Vault tools alone plus the first three discovery answers: 2,730                           | **Missed**         |
| Supported setup <5 min                 | Gateway time of the scripted setup of all five collections 0.22 to 0.25 s (about 45 ms each); human time not measured                               | Met (machine time) |
| Zero known Critical/High defects       | One High defect found by this qualification and fixed (below); none known open                                                                      | Met                |
| Zero credential leaks in tests         | 0 of 30 tasks expose any encoded form of any credential through the gateway; gitleaks over `dd4b242..HEAD`: no leaks                                | Met                |

Verdict: **hold**. Two targets are not met: the agent task score could not be measured, and initial
discovery is above its budget. Every other target is met on node:sqlite.

## Method

All measurements are reproducible from the repository, in `packages/core`:

```sh
# Fixtures, reference replay through both arms, canary scan of 30 tasks (always run)
npx vitest run test/bench/api-vault-beta-tasks.test.ts
# Discovery size and D1 queries (always run); search, overhead and setup timings (opt-in)
API_VAULT_BENCH=1 API_VAULT_BENCH_OUT=/tmp/bench.json npx vitest run test/bench/api-vault-beta-measurements.test.ts
# Model runs, both arms (spends model tokens; from the repository root)
node scripts/api-vault-beta-tasks.mjs --model gpt-5.4-mini --out /tmp/api-vault-beta-tasks.json
```

**Five integration-shaped APIs.** Fake AnyMD (documents to Markdown), Multix (multimodal model
providers), AK Render (Page Spec to HTML, shaped after its public tool list), Dewee (hosted chat
agents) and CloudHarness (governed agent runs), six operations each, 30 in all, with stateful
synthetic data ([`api-vault-beta/`](../packages/core/test/bench/api-vault-beta/)). Each API takes a
different credential placement (bearer, header key, query key, Basic) and holds its own canary
secret. Dewee and CloudHarness echo the caller's credential (in a webhook URL and a debug block), as
real APIs sometimes do. Nothing calls the real services.

**Supported setup, per world.** Each API's OpenAPI document (generated from the same route table the
fake serves) is imported (preview, then apply bound to the digest), the `prod` credential is set,
every operation is approved by a person on a second client, set to Auto, and a first read is made
through MCP (`world.ts`). Setup time is the wall time of those steps over five worlds; the time a
person spends reading and deciding is out of scope.

**Search.** The five collections plus a sixth with 1,000 approved operations (1,030 endpoints);
200 `mcp_search_tools` queries after 20 warm-up queries, with and without a tag filter.

**Gateway overhead.** 500 governed reads across the five APIs after 25 warm-up calls, the fake
upstream holding each answer for a fixed 20 ms. Overhead is each call's wall time minus the time the
upstream handler measured for it (total minus the fixed 20 ms gives 13.1 to 13.3 ms at P95, the same
picture). It includes the in-process MCP transport, auth, policy, catalog lookup, request build,
destination check, scrubbing, audit and history.

**Discovery size.** Tokens estimated as characters / 4 of the JSON an agent receives: the
`tools/list` answer for an agent token (`mcp:discover mcp:invoke`), and the first answers of a
typical task (`mcp_list_servers`, `mcp_search_tools` "cancel a run", `mcp_get_tool`). No tokenizer is
a dependency of the repository; four characters per token is close for English and JSON in current
encodings and tends to err low for schema text. The model runner records the provider's own prompt
token count of the same listing for calibration; that calibration is still owed (the run was
blocked).

**D1 queries.** Counted as Workers bills them (`run`, `all`, `first`, one per `batch`), wrapping the
gateway's database:

| Call path                                 | D1 queries |
| ----------------------------------------- | ---------- |
| `mcp_list_servers`                        | 2          |
| `mcp_search_tools`                        | 3          |
| `mcp_get_tool`                            | 4          |
| Read call (Auto)                          | 13         |
| Write call (Auto)                         | 13         |
| Write held for approval (Ask)             | 14         |
| Approved write sent with its `approvalId` | 18         |
| `api_call_batch` of three reads           | 39         |

All are within the Workers Free limit of 50 per invocation. A batch is sized by
`SCHEDULED_RUN_BUDGET` so it cannot pass the limit (ADR 0038).

## Agent tasks

The 30 fixed tasks ([`tasks.json`](../packages/core/test/bench/api-vault-beta/tasks.json)) cover all
five APIs: reads, single writes, multi-step writes, a destructive delete, and two tasks that cross
APIs (CloudHarness to Dewee, AnyMD to AK Render). Each is scored only by deterministic checks: strings
the final answer must contain, upstream requests that must have succeeded (method, path, body
subset), and the exact number of successful state changes, so an extra or repeated write fails the
task.

Both arms use the same model, data, APIs and credentials, in a fresh world per task: the **gateway**
arm gets exactly the tools the gateway lists to an agent token; the **raw** arm gets each API's
OpenAPI document and an HTTP tool that adds the API's credential and refuses other destinations.

| Run                                                           | Gateway arm           | Raw HTTP arm          |
| ------------------------------------------------------------- | --------------------- | --------------------- |
| Reference replay (known-good calls, no model)                 | 30/30                 | 30/30                 |
| Runner self-test (scripted model through the runner, 5 tasks) | 5/5                   | 5/5                   |
| `gpt-5.4-mini`, reasoning effort low                          | **not run** (blocked) | **not run** (blocked) |

The model run was attempted on 2026-12-17 with `gpt-5.4-mini` (the current small model listed by the
provider's model endpoint). Every request was refused with `429 credit_balance_exhausted`, so no task
ran and no tokens were spent. Re-run the command above once the account has credit; at most 60 runs
are needed (30 tasks, two arms). The replay proves each task is solvable through both arms and each
check is right; it says nothing about how often a model succeeds.

## Security checks

- **Canary scan across the 30 tasks.** For every task, everything a model would see through the
  gateway (the full tool listing and every tool result) and every log line was scanned for every
  encoded form of all five credentials (raw, percent and form encoding, base64, the Basic pair,
  hex in both cases, and either half of the value): none found. The setup's management answers hold
  none either. The raw arm is the positive control: the same scan finds the echoed credential in
  three tasks (`cloudharness-04`, `cross-01`, `dewee-05`), the leaks the gateway's scrubbing removes.
  The model runner applies the same scan to every model-visible text of both arms.
- **gitleaks 8.30.0** over `dd4b242..HEAD` (`gitleaks git --log-opts=dd4b242..HEAD`): no leaks.
  The canaries in the fixtures are synthetic and accept nothing outside the fakes.

## Defect found and fixed

**High: a credential set after an import left every call refused.** Importing a document without
credentials leaves the environment waiting for one, which is the documented path when the person
sets the credential afterwards. Setting it on the active environment changes the credential
placement every fingerprint holds, but the route rebuilt the catalog only when the secret reference
moved, so every call answered `stale_definition` until a manual refresh. Fixed in `0e75ee8`: setting
or emptying the active environment's credential rebuilds the catalog (the operations then wait for
approval, as any placement change requires), with a regression test and the ADR 0034 note.

## Remaining risks

- **Agent success rate unmeasured.** The ≥27/30 target has no model result yet (provider quota). The
  runner and tasks are ready; the scorecard must be updated with the first real run.
- **Initial discovery is over budget.** An agent token sees 17 tools (about 9,600 estimated tokens);
  `decisions_route`, `decisions_test`, `decisions_get_config` and `capabilities_search` alone are
  about 4,600. Even the four API Vault tools plus the first answers are about 2,700. Meeting 2,000
  needs a product decision: a narrower default listing for API Vault agents (an exposure profile or
  scope that leaves the decision tools out), shorter tool descriptions and schemas, or a lower default
  search `limit`; or an owner-recorded change of the target. The chars / 4 estimate is not yet
  calibrated against a real tokenizer.
- **No Cloudflare Workers or D1 benchmark.** All timings are node:sqlite in process. D1 adds network
  round trips per query (13 to 18 per call), so Workers overhead will be higher; this still holds
  production, as at the alpha gate. Deploying to staging was out of scope for this qualification.
- **Setup time is machine time only.** The human part (reading the preview, reviewing each
  fingerprint) is not measured; 30 approvals by hand are the slow step.
- **Fake APIs, not the real services.** The five APIs are modelled on public shapes; real APIs bring
  pagination, rate limits, larger schemas and error shapes the fakes do not.
- **Known limits carried from earlier phases.** Separation of duties compares OAuth client ids
  only; partial-echo detection needs a credential of 16 or more characters; an oversized body near
  the cap can peak at several times its size in memory.

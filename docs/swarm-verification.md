# Verify a Swarm patch

For a coding assignment with a pinned GitHub target, read the verification result alongside the draft.
The **base** is the requested commit. The **patch** is the saved change applied to that commit. A passing
result covers the recorded commands only. A maintainer still reviews the change and the tests.

## Read the evidence

With verification enabled, look for the result in the assignment summary and the checks on its draft PR.
Open the `test_report` artifact (the versioned test report JSON) from the run for the details. If the report could
not be saved, the summary lists that gap. Earlier runs and deployments without verification may have
only the agent's description of its checks.

1. Match the base SHA and patch fingerprint with the change under review. Check the image digest,
   platform, tool versions, working directory and install plan in each phase. Both reports must
   identify the versions required by either plan. Conflicting observed versions block comparison.
   An unavailable inventory probe for an unused tool alone does not invalidate the test result.
   The cache partition still uses the full inventory.
2. Compare the command, exit code, elapsed milliseconds, attempts and counts for **each** check.
   A missing count means unknown. The log reference is a SHA-256 fingerprint. The report contains
   no raw command output, assertion text or test names.
3. Review `inputsChanged`, `commandsChanged` and `testsChanged`. The first includes manifests,
   lockfiles and other setup inputs. A changed test suite can explain a changed count. A failed
   check on the base never excuses a different failure on the patch.
4. Read the gap and next action. A missing comparable base, fewer tests, a missing planned check,
   a changed toolchain or an unverified final checkpoint prevents a passing conclusion.

### Troubleshooting / Xử lý sự cố

| Result              | What to do                                                                                                              | Việc cần làm                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `TEST_PASSED`       | Review coverage and the diff.                                                                                           | Xem phạm vi kiểm thử và phần mã thay đổi.                                                                                       |
| `TEST_FAILED`       | Reproduce the failure. Compare each check against the base. An unknown failure identity needs review.                   | Chạy lại lệnh lỗi, đối chiếu từng bước với bản gốc. Kiểm tra kỹ nếu chưa xác định được bài kiểm thử nào lỗi.                    |
| `BASELINE_FAILED`   | The same failures were already present. Inspect the original defect before merging.                                     | Bản gốc đã gặp cùng lỗi. Kiểm tra lỗi có sẵn trước khi gộp mã.                                                                  |
| `DEPENDENCY_FAILED` | Check the manifest and matching lockfile. Commit a deliberate dependency update separately.                             | Đối chiếu tệp khai báo và tệp khóa phiên bản. Tách thay đổi thư viện thành bước riêng.                                          |
| `RUNTIME_MISSING`   | Check the runtime pin and compiler against the image. Go and Rust need a supported image.                               | Kiểm tra phiên bản môi trường và trình biên dịch. Hiện chưa có ảnh hỗ trợ Go và Rust.                                           |
| `NETWORK_BLOCKED`   | Check the package grant and public registry. Retry only once access is restored.                                        | Kiểm tra quyền tải gói và kho công khai được phép. Chỉ thử lại sau khi khôi phục quyền truy cập.                                |
| `NOT_VERIFIED`      | Read the reason. Resolve ambiguous roots, conflicting locks, missing tests, timeout or cancellation. Run a fresh check. | Xem lý do. Chọn đúng thư mục, xử lý tệp khóa xung đột hoặc bổ sung bài kiểm thử. Nếu hết giờ hoặc bị hủy, chạy lại để xác minh. |

## How the sandbox chooses commands

The [planner](../packages/swarm/src/setup-plan.ts) uses a bounded checkout scan. It resolves the
working directory and workspace owner, checks runtime and package manager pins, and chooses known
entry points. A pnpm workspace or a package workspace installs at its owning root. A requested member
with a test script runs its own checks. With several unrelated roots, supply a working directory.
Unsupported workspace patterns or competing locks stop setup. CI files and `AGENTS.md` provide
hints. The planner never copies a shell command from either file. A declared `make test` target can
serve as a fallback. All project-defined scripts remain untrusted code inside the sandbox.

| Inputs                                             | Install and test behavior                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Node, `package-lock.json` or `npm-shrinkwrap.json` | `npm ci`, including support for native builds with Python, Make and the C/C++ toolchain                                              |
| `pnpm-lock.yaml`                                   | `pnpm install --frozen-lockfile`                                                                                                     |
| `yarn.lock`                                        | Yarn Classic uses `--frozen-lockfile`. Yarn 4 uses `--immutable` through `yarn4`.                                                    |
| `bun.lock` or `bun.lockb`                          | `bun install --frozen-lockfile`                                                                                                      |
| Node without external dependencies                 | A declared test script or discoverable Node tests can run without an install. Commit a lockfile before adding dependencies.          |
| `pyproject.toml` with `uv.lock`                    | `uv sync --frozen` with Python downloads disabled. Run tests with the project virtual environment.                                   |
| `requirements.txt`                                 | Create `.venv`, then run pip and tests with its interpreter. Transitive versions may vary, so the plan marks this less reproducible. |
| Python tests without dependencies                  | A fresh virtual environment and standard unittest discovery. Projects declaring pytest use that runner.                              |

Use the [image](../apps/swarm-sandbox/Dockerfile) and [pins](../packages/swarm/src/setup-plan-pins.ts)
together. A package manager installed in the image grants no network authority. The runtime checks
`sandbox.exec` for verification and `sandbox.packages` again for registry installs. The
[broker](../apps/swarm-sandbox/src/egress.ts) allows approved HTTPS reads from the npm and Yarn
registries, PyPI indexes and Python artifact host. Each redirect target passes through the policy again.
Verification disables repository access through the broker and does not inject repository credentials.

The [runtime](../apps/swarm-runtime/src/verification.ts) runs each phase in a new scratch checkout
through `SandboxProvider`. It checks tracked source and lockfiles after each command and discards
scratch state. The default limits are 95 seconds per phase, 45 per install and 30 per check.
[Explicitly priced workspaces](swarm-executor-pilots.md) allow up to 900 seconds per phase,
300 per install and 600 per check. Run time, authority and spend still limit both profiles.
Each command captures at most 96,000 bytes of output. Scratch usage is checked against 2 GiB during execution and after each command. This is a
periodic check, so usage can briefly exceed it. One file may not exceed 256 MiB. Selected transient installation failures get at
most one retry within the phase. Resolve identical setup failures before retrying a repair.

## Rollout and rollback

| Setting                  | Worker  | Behavior                                                                                                                                                     |
| ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SWARM_VERIFY=on`        | Runtime | Opt into automatic verification for eligible coding assignments. A sandbox without the verification capability leaves a gap.                                 |
| `SWARM_PACKAGE_CACHE=on` | Sandbox | Experimental broker cache for eligible public archives during reproducible installs with an owner and non-private workspace. Leave off pending measurements. |
| `NATIVE_SNAPSHOTS=on`    | Sandbox | Separate workspace recovery feature. Keep off pending restore, cost and isolation evidence.                                                                  |

Deploy the GitHub Worker, sandbox and runtime in that [order](release-and-deploy.md#swarm-deployment-order).
Review the target environment independently. Deploying the gateway alone does not deploy these Workers.
Wrangler waits for Cloudflare to prepare each container image. When deploying by API, send the exact
registry reference including its digest to `POST /accounts/{account_id}/containers/image-preparations`
and wait for `ready` before updating the sandbox Worker. A successful registry push alone can still
leave new workspaces unable to start.
Research without shell work needs no container. With the GitHub binding, an untouched coding
attempt can read regular text files at its pinned commit, inspect its empty diff and save a
summary without opening a container. A refused GitHub read stays refused. When the binding is
missing, a file read needs a workspace. An inherited checkpoint or an existing workspace also
requires the workspace path so that reads reflect edits.

Each coding attempt uses its own workspace. A restart
must reauthorize work and rerun interrupted verification. Restoring files alone proves no test result.

The cache key partitions broker downloads by owner, workspace, repository, base, setup inputs,
image, platform, tools and policy. Only the broker can cache an approved registry response.
Neither installed directories nor agent changes are cache entries. Compare cold, warm and eligible
restore runs on identical inputs at 1 and 10 tasks within limits. Report sample size, median and p95
setup latency, queue time, CPU, peak memory, storage, hit rate, verification success and cost per
verified task to [#255](https://github.com/bestagentkits/agentkit-mcp/issues/255). Require repeatable
improvement and isolation checks before enabling reuse.

Stop rollout for a credential leak, cross-tenant access, lost acknowledged changes, duplicate execution
or charges, overspend or a false pass. Stop affected runs before changing policy. For cold setup set
`SWARM_PACKAGE_CACHE` and `NATIVE_SNAPSHOTS` to `off`. To disable automatic verification, set
`SWARM_VERIFY` to `off` on the runtime. Drain active work, roll back the runtime first and redeploy
the previous sandbox revision with its matching image. Confirm the actual image digest on a fresh
workspace. Follow the [sandbox rollback instructions](../apps/swarm-sandbox/README.md#roll-back)
for active workspaces and snapshot cleanup.

## Reproduce locally

From the repository root, with workspace dependencies installed and Docker running, use disposable
fixtures. Image builds download the pinned tools. The fixture containers themselves run without
network access or host mounts. These commands do not call a model.

```sh
pnpm --filter @agentkit-mcp/swarm exec vitest run test/setup-plan.test.ts
pnpm --filter @agentkit-mcp/swarm-runtime exec vitest run test/verification-result.test.ts
docker build --target workspace -t agentkit-swarm-workspace apps/swarm-sandbox
docker build --target browser -t agentkit-swarm-browser apps/swarm-sandbox
pnpm --filter @agentkit-mcp/swarm-sandbox exec vitest run --config test/setup-fixtures/vitest.config.ts
node apps/swarm-sandbox/test/setup-fixtures/verify-docker.mjs
```

The optional `browser` image contains pinned Chromium and Playwright. Its
[assertion](../apps/swarm-sandbox/image/browser-check.cjs) checks visible text on a local preview,
restricts navigation to the loopback origin and closes the browser after the check. It emits a fixed
TAP test name and result without DOM text. The fixture exercises a failing and a passing assertion.
Keep local fixture results, full provider integration results and hosted smoke runs separate.

## P2 decisions

**Go and Rust stay unsupported.** There is no measured demand in this decision. Count real unsupported
requests per runtime without retaining repository content. Revisit when the measurements justify a
profile. Require a pinned image, broker rules, locked dependency resolution, build and test fixtures
and measured cost before enabling that runtime.

**Keep the current provider.** This comparison uses interface contracts only. No external runner was
provisioned or benchmarked. Private-network or specialized compute needs a separate decision under
[#246](https://github.com/bestagentkits/agentkit-mcp/issues/246). An unavailable capability must produce
a gap. Never silently dispatch code to a different service.

| Candidate                                                 | Capability negotiation and tenancy                                                                                                                                           | Cancellation and evidence                                                                                                                                        | Cost to compare                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Current [SandboxProvider](../packages/swarm/src/ports.ts) | Per-attempt key, approved target and capabilities. Require `verificationV1` and a known image.                                                                               | Abort the command and destroy the keyed workspace. Compare the saved patch and phase evidence above.                                                             | Meter workspace time including setup, storage, traffic and provider overhead separately.    |
| CloudHarness                                              | Inspect `workspace_capabilities`, lease and hard expiry. An owner-bound workspace under one trusted operator domain needs additional isolation for mutually untrusted users. | Map bounded `exec_run`, `operation_cancel` and `workspace_close`. Prove process cleanup and translate captured output and artifact snapshots to the same report. | Measure executor lifetime, retained artifacts, network and operational overhead.            |
| Dewee DevBox                                              | Require an explicit DevBox contract for image, principal, workspace and network controls. Workflow-level access alone does not establish shell isolation.                    | Verify per-command abort, teardown and redacted exit records independently of workflow cancellation. These guarantees remain unverified.                         | Obtain compute and retention rates. Session token usage alone cannot price a verified task. |
| Self-hosted Docker                                        | A dedicated operator must enforce per-attempt isolation, pinned images, egress policy and host separation. Never expose the Docker socket to a checkout.                     | A supervisor must fence retries, terminate processes, remove private storage and emit the same checkpoint and test evidence.                                     | Include reserved hosts, idle capacity, images, storage, traffic and maintenance.            |

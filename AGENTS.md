# AgentKit MCP collaborator guide

Instructions for humans and AI agents working in this repository. `CLAUDE.md` points here; edit
this file, not that one. Start with the [README](README.md) and the [docs index](docs/README.md).
Code, tests and configuration own what the gateway does and how; docs explain why and point to the
owner.

## Product philosophy

Focus on simplicity and minimalism, and obsess over them.

AgentKit MCP absorbs complexity so users, integrators and AI agents don't have to. It is a product
for busy, non-technical owners, not just a box of APIs. Every feature is judged on four
experiences, together and at every stage (analysis, design, plan, review):

- **UX**: an end user reaches a first real outcome in 5–15 minutes with no jargon, no IDs and no
  repeated verification.
- **CX**: an integrator configures one canonical contract and reuses it everywhere, with secure
  defaults.
- **AX**: an agent gets trusted identity, the right context, authorized typed tools, actionable
  errors and safe recovery, instead of orchestrating security in prompts.
- **DX**: a contributor finds one obvious way to build, test and ship, documented once.

Users come to AgentKit MCP to solve their own problem, not to learn AgentKit MCP. The journey is
continuous: no concepts to study first, no procedural forms, no detours to another page, person or
ticket, no repeated confirmations. Each step either finishes the job or hands back a clear result
in the same place. Success means the user leaves with their problem solved; every extra step,
prompt or piece of jargon must justify itself against that.

### Integrate the edges, perfect the core

- **Prefer integration over building.** AgentKit MCP does not need everything built in. When a
  capability sits outside the core, users connect a third-party MCP server, connector or
  integration; we make that connection easy and safe instead of rebuilding and maintaining it.
- **Make the core excellent**: a fully autonomous system that works, is safe, is simple to use and
  delivers outsized value. Spend effort here first, and keep complexity under the hood so
  businesses and newcomers get value through a chat-centric experience without learning AI agent
  internals or complex administration.
- **Accumulated business data is the most durable asset.** Design memory, knowledge and outcomes
  so they are kept, compound over time and stay usable by agents and owners: a self-improving
  system.

### Default ON, owner self-serves

- **Product features ship ON.** Once a feature is released, the hosted gateway enables its
  built-in tools and templates for every owner by default. Self-hosted instances keep the
  [README](README.md) defaults, where the operator chooses. A feature flag is a kill switch, not
  a gate a customer must ask to open; nobody should need a ticket to turn on a shipped capability.
  A flag may stay off on the hosted gateway only while its feature is still in beta or waits on an
  external dependency, and turning a feature on there is part of releasing it.
- **Every setting ships with a working preset.** Never make a user choose a value or invent a
  threshold before they can start. Pick a sensible default (rate or spend limit, approval
  threshold, model, schedule, connection settings), show it in plain language, let it work
  immediately, and let the user change it later from chat, the web console, the CLI or MCP. A
  missing default is a product bug.

**Security is a boundary, never a UX trade-off.** The [threat model](docs/threat-model.md) and the
[auth contract](docs/auth-contract.md) stay authoritative; a smoother flow never widens a scope,
skips an auth check or exposes a secret.

### Design: "Don't make me think"

- Make it so easy that a non-technical person can use it without help.
- Bring value earlier: favor quick wins and remove every friction that makes users feel bad.
  Customer satisfaction is the top priority.
- Check every web console change at 390, 768, 1024 and 1440 px wide, keyboard-only, and in dark
  mode (`node scripts/console-smoke.mjs` drives the console in a real browser).

## Ship-fast development policy

Ship as fast as is safe: work in parallel, test the blast radius, smoke-test on staging, spend as
few CI minutes as possible, and run the full suite before promoting `stable`. Release mechanics:
[release and deploy](docs/release-and-deploy.md).

- **Staging is a test environment, open for development.** `https://staging.mcp.agentkit.best`
  serves the latest beta: CI deploys it on every `dev` push. Maintainers with the Cloudflare
  credentials may also deploy a branch there directly while implementing, with
  `pnpm deploy:staging` (it refuses any other route); that build replaces the beta until the next
  `dev` push, so say so on the PR. Run wrangler commands from `apps/worker`: inspect staging
  with `npx wrangler tail --env staging`, and create, seed or adjust staging data to test and
  verify. Before changing data, take a D1 Time Travel bookmark with
  `npx wrangler d1 time-travel info agentkit-mcp-staging --env staging`. Smoke-test with
  `pnpm smoke:staging` instead of waiting on CI. Staging secrets are never printed or committed,
  and nothing reaches production except through the release path below.
- **Test the blast radius before a PR.** Run `pnpm lint` and `pnpm test:changed` (typecheck and
  tests of the packages touched since `origin/dev` plus their dependents). Run `pnpm openapi` and
  commit `docs/openapi.yaml` when the management API changed. Docs-only PRs need no test run,
  except changes to `docs/openapi.yaml` or `docs/auth-contract.md`, which tests read.
  Heavy commands go through `ak host gate -- <cmd>` when AgentKit's `ak` CLI is installed
  ([install](https://docs.agentkit.best/en/stable/getting-started/installation)); it only paces
  commands on a busy machine. Without `ak`, run the same command directly, one heavy command at a
  time. No step here requires an AgentKit account.
- **CI stays cheap.** Pull requests run lint, the PR-title check, the blast-radius tests, a
  Worker bundle smoke test and the secret scan automatically; pushes to `dev` and `main` run the
  full suite, then release and deploy. Never dispatch or re-run a workflow just to get a signal
  you can produce locally.
- **Pull requests.** Branch from `dev` and target `dev`. The PR title is a
  [Conventional Commit](https://www.conventionalcommits.org/): squash-merge titles drive versions
  and the release notes semantic-release generates, so there is no hand-written changelog. Fill in
  the [PR template](.github/PULL_REQUEST_TEMPLATE.md), including its `## Intent` block. Open as
  draft while waiting on QA or another PR. Merge related green PRs in a quick batch: CI keeps only
  the newest queued `dev` run, so a batch releases and deploys in fewer runs.
- **Every PR gets an independent QA review** (never self-review in the implementing context), and
  its verification evidence is posted on the PR. Put small follow-ups in the open PR.
- **Full suite before `stable`.** A `dev` → `main` promotion needs a green full-suite CI run on the
  exact `dev` head being promoted, and a successful staging smoke test of that beta. If that run
  is missing or stale, run `pnpm typecheck && pnpm test` locally on that tree instead of
  re-dispatching CI.
- **Release rules.** `dev` publishes `vX.Y.Z-beta.N` prereleases and `main` publishes stable
  releases, both as GitHub Releases from semantic-release ([`.releaserc.json`](.releaserc.json),
  [`ci.yml`](.github/workflows/ci.yml)). A standard release merges the beta-proven `dev` tree into
  `main`; never hand-push a release tag, and never move or delete a published one. Pushes to
  `main` deploy production only through the protected `production` GitHub Environment, whose
  credentials stay separate from `staging`; workflows hold no credential defaults. Promoting to
  `main` or touching production needs the owner's explicit go-ahead.

## Issue workflow labels

One shared board; every issue shows who owns it.

- **Claim before coding**: assign yourself, add `in progress`, and comment `Claimed by <branch>`.
  Before starting and before opening a PR, check assignees, claim comments, open PRs and
  `git log origin/dev --grep '#<n>'`; if someone holds it, comment instead of duplicating. If
  several sessions claim within seconds, re-read the comments after posting: the earliest claim
  comment (creation time, then comment id) wins and later claimants stand down.
- **One lifecycle label at a time**: `in progress` → `blocked` (a comment says what unblocks it) →
  `in review` → `done` (PR open, findings resolved) → `shipped` (in `main`). Replace the previous
  label instead of stacking them.
- **Unrelated findings become their own issue**; related work gets a cross-reference comment.
- **Docs**: this repository's [README](README.md) and [`docs/`](docs/README.md) document the
  gateway; update them in the same PR as the behavior. AgentKit's public docs at
  `docs.agentkit.best` are owned by `bestagentkits/agentkit-docs`; don't edit that repository from
  here. For a change that affects them, search its open `ai-handle` issues and comment, or file
  one (`gh issue create -R bestagentkits/agentkit-docs --label ai-handle`) with no secrets,
  hostnames beyond the public ones, account IDs, customer names or unreleased security details.
  The PR's docs impact states `Docs follow-up: bestagentkits/agentkit-docs#<n>` or
  `N/A because …`.

## Non-negotiables

- Never commit or print secrets, tokens, keys, private repository details or commercial skill
  content. Test data is synthetic; build token-shaped test values at runtime, because CI runs
  gitleaks over the full history.
- No force-push and no `--no-verify`. Conventional commits only, without AI attribution.
- Production is changed only through the release path above.

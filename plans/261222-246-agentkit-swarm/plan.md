# Plan: AgentKit Swarm (agentkit-mcp #246)

Status: in progress · Contracts: `docs/adr/0049-swarm-execution-contracts.md`, `packages/swarm`

The epic and its sub-issues own the acceptance criteria. This file records order, ownership and
reuse only.

## Order

| Gate | Work                                                                           | Waits for                           |
| ---- | ------------------------------------------------------------------------------ | ----------------------------------- |
| G0   | #247 contracts and fake runtime                                                | none                                |
| G0   | #248 Pi runtime, #256 sandbox (parallel)                                       | #247                                |
| G1   | #258 policy and ledger, #249 gateway service (one migration, integration lead) | #247                                |
| G1   | #257 GitHub, #259 artifacts, #252 events and controls                          | #249 service interface              |
| G1   | #253 tools and skill, #254 console                                             | #249, #252                          |
| G2   | #250 scheduling, #251 communication, #260 metering, #255 benchmark harness     | G1                                  |
| G3   | #261 GitHub triggers, private wallet, #262 measurement                         | G2 and owner authorization to spend |

## Ownership

| Path                                                                                         | Owner                                          |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `packages/swarm/src/{contracts,ports,coordinator}.ts`, migrations, lockfile, module registry | Integration lead                               |
| `apps/swarm-runtime/`                                                                        | #248                                           |
| `apps/swarm-sandbox/`                                                                        | #256                                           |
| `packages/core/src/modules/swarm/`, `packages/core/src/swarm/`                               | #249, #258, #259, one track at a time per file |
| `packages/core/src/skills/`, Swarm skill content                                             | #253                                           |
| `packages/console/src/` Swarm views                                                          | #254                                           |

## Exit evidence

| Gate | Evidence that code and tests can give                                                      | Evidence that needs the owner                                   |
| ---- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| G0   | Fixture run survives disconnect and restart, cancels, cleans up; gateway builds without Pi | Paid DeepSeek call                                              |
| G1   | Issue to draft PR against a fake model and a test repository                               | GitHub App installation, paid model call                        |
| G2   | Scheduler, budget races, failure injection, benchmark harness                              | 3 batches of 10 issues, up to $20 each, human review of the PRs |
| G3   | Payment and recovery flows in test mode                                                    | Live payments, paying users, 5 batches                          |
| G4   | 50 assignments and 10 workers against fakes                                                | 10 batches, commercial threshold B                              |

An issue stays open until its owner-dependent evidence exists. Fake results never count as
benchmark results, and a provider without a real call stays labelled untested.

## Reuse

| Source                                                      | Decision                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CloudHarness (MIT)                                          | Port small pure modules with their notice: stuck-loop detection, output redaction, sensitive paths, usage normalizing, task graph model, file tree model. Adapt the GitHub App broker and effect reconciliation. No runtime dependency. |
| CloudHarness workspace service, remote storage, React shell | Not reused: tied to one Docker host and one owner, or to another UI framework.                                                                                                                                                          |
| AK Render                                                   | Optional renderer behind a port. The canonical report is JSON evidence plus Markdown, so a render failure never fails a run.                                                                                                            |
| Gateway jobs, approvals, policies, artifacts, audit, skills | Extended in place.                                                                                                                                                                                                                      |
| `agents`, `@earendil-works/pi-*`                            | Only in `apps/swarm-runtime`, exact versions.                                                                                                                                                                                           |

## Rollback

Each part has its own switch: the gateway module, the runtime deployment, native snapshots, GitHub
triggers and managed billing. Migrations only add tables.

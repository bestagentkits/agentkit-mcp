# Development

Repository layout, local commands and tests. Configuration variables are in the
[configuration reference](configuration.md).

## Repository layout

| Path                    | Purpose                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `packages/core`         | Portable gateway core: config, auth, MCP server factory, skills, HTTP app                                        |
| `packages/console`      | Web console (Preact), built into assets both adapters embed                                                      |
| `apps/swarm-preview`    | Serves live previews from a domain of their own, not deployed yet ([README](../apps/swarm-preview/README.md))    |
| `apps/swarm-github`     | Opens draft pull requests for Swarm runs, deployed on its own ([README](../apps/swarm-github/README.md))         |
| `apps/swarm-runtime`    | Runs the agents of Swarm runs, deployed on its own ([README](../apps/swarm-runtime/README.md))                   |
| `apps/swarm-sandbox`    | Isolated repository containers for Swarm agents, deployed on its own ([README](../apps/swarm-sandbox/README.md)) |
| `packages/swarm`        | Contract, coordinator and test adapters for Swarm runs ([ADR 0049](adr/0049-swarm-execution-contracts.md))       |
| `apps/worker`           | Cloudflare Workers adapter and `wrangler.jsonc` (staging and production)                                         |
| `apps/node`             | Node 22.13+ self-host adapter (`node:sqlite` storage), used by `Dockerfile`                                      |
| `apps/fixture-upstream` | Credential-gated test upstream MCP server for staging smoke tests                                                |
| `scripts/`              | Deploy guard, live smoke test, blast-radius test runner                                                          |
| `test/conformance`      | MCP conformance suite run against the Worker and Node adapters                                                   |
| `test/swarm-benchmark`  | Frozen coding tasks and evaluator of the Swarm benchmark, never shipped ([protocol](swarm-benchmark.md))         |
| `docs/`                 | Threat model, auth contract, support matrix and ADRs ([index](README.md))                                        |

## Commands

Requires Node 22.13+ (the first 22.x release that loads `node:sqlite` without a flag) and pnpm 9.

```bash
pnpm install
pnpm typecheck && pnpm test     # full suite
pnpm test:changed               # only packages touched since origin/dev, plus dependents
pnpm openapi                    # regenerate docs/openapi.yaml after changing the management API
node scripts/console-smoke.mjs   # browser smoke test of /console (needs the Node build and Playwright)
pnpm --filter @agentkit-mcp/worker dev   # local Worker on http://127.0.0.1:8787/mcp (auth disabled on loopback)
```

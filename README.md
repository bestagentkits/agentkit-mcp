# AgentKit MCP

**English** | [Tiếng Việt](README.vi.md)

**There are millions of MCP servers, but this one is yours.** One MCP for all.

An open-source, self-hostable **capability gateway for AI agents**. It serves Skills over MCP and
lets each user put their own upstream MCP servers behind one policy-aware endpoint, with AgentKit
OAuth sign-in. Apache-2.0.

> Build once. Manage centrally. Deploy anywhere. Use with any compatible agent.

| Endpoint                                | Environment                      |
| --------------------------------------- | -------------------------------- |
| `https://mcp.agentkit.best/mcp`         | Production                       |
| `https://staging.mcp.agentkit.best/mcp` | Staging (beta builds from `dev`) |

## Key features

- **SSH over MCP.** Pair a private runner, grant an agent specific services and
  directories, approve changes in the console and inspect what was verified.
  Configure [managed files on Linux and Windows](apps/ssh-runner/managed-files.md) or
  [named maintenance tasks](apps/ssh-runner/tasks.md). See the
  [runner guide](apps/ssh-runner/README.md), [self-hosted guide](docs/ssh-self-hosting.md) and [security contract](docs/adr/0079-ssh-over-mcp.md). A self-hosted gateway turns it on with `ssh` in `MODULES`.

- **Remote MCP endpoint.** Stateless Streamable HTTP on the official TypeScript SDK v2. One handler
  serves both 2026-07-28 and 2025-era clients.
- **Skills over MCP.** Native `skills/list`, `skills/get` and digest-verified `resources/read`, plus
  compatibility tools for hosts without native skills support.
- **MCP over MCP gateway.** Each user connects their own upstream MCP servers. Agents work through a
  small set of meta-tools (search, inspect, call) instead of loading every upstream tool, and every
  call runs the owner's policies, approvals and exposure profile.
- **[Databases over MCP](docs/databases.md).** Open **Databases** in the dashboard to connect
  PostgreSQL, Supabase, MySQL, SQLite, MongoDB or D1, choose fields and review read tools.
  Use direct setup where supported or an isolated runner. Three Skills guide setup, queries and debugging.
- **Autonomous by default.** Agents run tools without stopping for approval. An owner turns on review
  for the account, one connection or one tool; an operator can set `PERMISSION_PRESET=review`.
- **Safe by default.** Upstream credentials are sealed with AES-256-GCM and never shown again.
  Upstream traffic goes through an SSRF-safe fetch. Caller tokens are never forwarded upstream.
- **Long work goes on.** A tool call, a workflow or code that takes minutes continues in the background when
  the agent disconnects, and its result waits 24 hours.
- **Discovery and routing.** One search ranks the tools, skills, resources and prompts a caller may
  use, and a deterministic Decision Layer recommends the best few for a task. It needs no model key.
- **GitHub or Google sign-in.** A self-hosted gateway can sign its people in with no AgentKit
  account ([guide](docs/community-sign-in.md)).
- **AgentKit OAuth.** RFC 9728 metadata, local JWT verification, scope challenges hosts understand,
  and service principals (client credentials) for machine access.
- **Management API.** Owner-scoped REST API under `/api/v1`, described by an
  [OpenAPI 3.1 contract](docs/openapi.yaml).
- **Runs anywhere.** One portable core on Cloudflare Workers, Node 22.13+ or Docker, with the same
  conformance suite run against each adapter.

The full, detailed list is in the [features reference](docs/features.md).

## Optional and preview features

These are off by default on a self-hosted instance. The hosted columns show what
[`apps/worker/wrangler.jsonc`](apps/worker/wrangler.jsonc) turns on, not a live check.

| Feature                                                             | Flag                          | Staging | Production |
| ------------------------------------------------------------------- | ----------------------------- | :-----: | :--------: |
| Personal skill library                                              | `SKILL_LIBRARY_ENABLED`       |   on    |     on     |
| Paid kit skills (staging lists and leases but cannot read content)  | `KIT_SKILLS_ENABLED`          |   on    |     on     |
| Web console at `/console`                                           | `CONSOLE_ENABLED`             |   on    |     on     |
| Durable jobs and MCP Tasks                                          | `MCP_TASKS_ENABLED`           |   on    |     on     |
| MCP Events webhooks                                                 | `MCP_EVENTS_ENABLED`          |   on    |     on     |
| MCP Apps views                                                      | `MCP_APPS_ENABLED`            |   on    |     on     |
| Artifacts                                                           | `ARTIFACTS_ENABLED`           |   on    |     on     |
| Hybrid observability                                                | `OBSERVABILITY_ENABLED`       |   on    |     on     |
| Build with AK tools                                                 | `MODULES=build_with_ak`       |   on    |     on     |
| SSH over MCP ([runner guide](apps/ssh-runner/README.md))            | `MODULES=ssh`                 |   on    |     on     |
| Subscription quota sharing                                          | `SUBSCRIPTIONS_ENABLED`       |   on    |     on     |
| SkillX packages beside built-in skills                              | `SKILLX_PACKAGES`             |   off   |    off     |
| Semantic rerank with the owner's own model key                      | `DECISION_RERANK_ENABLED`     |   on    |     on     |
| AgentKit Swarm (simulated spend; [operate it](docs/swarm.md))       | `SWARM_ENABLED`               |   on    |     on     |
| Upstream MCP Apps federation                                        | `MCP_APPS_FEDERATION_ENABLED` |   on¹   |    on¹     |
| Account and Contributor modules                                     | `MODULES=account,contributor` |   off   |    off     |
| Enterprise-Managed Authorization (not yet verified with a real IdP) | `EMA_ENABLED`                 |   off   |    off     |

¹ Served to MCP Apps hosts (`MCP_APPS_FEDERATION_CLIENTS` is `*`), only for connections whose owner turned views on ([ADR 0026](docs/adr/0026-upstream-mcp-apps-federation.md#generic-hosts-2027-01-01)).

The production configuration enables planning, skills, connected reads and live progress. Sign in again
to grant Swarm access. New work requires a configured model. The hosted console includes a dedicated production GitHub App.
Self-hosted operators can [configure their own App](apps/swarm-github/README.md).
[Swarm Channels](docs/swarm.md#swarm-channels) lets you link active hosted sessions. Their agents
can send questions, replies and findings without restarting either session.
[Swarm trial controls](docs/swarm-pi-trial.md) cover experimental features, resource bounds and
offline cost and recovery checks. New pilot permissions are off by default.
The [console](docs/console.md) also manages Swarm conversations, personal models and
Cloudflare deployments, API Vault environments and imports, and purchased kit skills. Check [production readiness](docs/release-and-deploy.md#swarm-on-production) before starting.
AgentKit simulates charges. The model provider can bill whoever owns the key.

Swarm on staging is for testing and only the operator can start runs. Runs with a real model have completed
there, including ten issues that each got a draft pull request. For coding runs, see how to
[verify a patch against its base commit](docs/swarm-verification.md).

The roadmap lives in the
[v1.0 epic (#1)](https://github.com/bestagentkits/agentkit-mcp/issues/1) and
[MCP over MCP (#2)](https://github.com/bestagentkits/agentkit-mcp/issues/2).

## Quickstart

### Use the hosted gateway

Add the endpoint as a remote MCP server (Streamable HTTP). In Claude Code:

```bash
claude mcp add --transport http agentkit https://mcp.agentkit.best/mcp
```

Sign in with AgentKit when your host asks, then say what you want done; the agent finds a tool with
`mcp_search_tools` and calls it. `server_info` shows the protocol versions, enabled modules and your
granted scopes (`full: true` adds the capability registry). Opening the gateway root (`/`) in a
browser shows shortcuts to Skills, MCPs, APIs, Databases, SSH and Agents over MCP. Agents
describes the
[AgentKit Swarm preview](docs/swarm.md). Other clients get a JSON service description.

### Run it locally

Requires Node 22.13+ and pnpm 9.

```bash
pnpm install
pnpm --filter @agentkit-mcp/worker dev   # http://127.0.0.1:8787/mcp, auth disabled on loopback
```

### Self-host with Docker

```bash
docker compose up -d --build   # non-root image, port published on 127.0.0.1 only
```

Put your settings in a `.env` file next to `compose.yaml` and never commit it. Before serving remote
clients, read the [self-hosting guide](docs/self-hosting.md): it covers TLS, the owner pin
(`GATEWAY_OWNER_SUBJECT`), registration with the AgentKit authorization server, and backups.

## Documentation

| Topic                                  | Read                                                            |
| -------------------------------------- | --------------------------------------------------------------- |
| Everything the gateway does, in detail | [Features reference](docs/features.md)                          |
| Environment variables                  | [Configuration reference](docs/configuration.md)                |
| Self-host on Node or Docker            | [Self-hosting guide](docs/self-hosting.md)                      |
| Layout, commands and tests             | [Development](docs/development.md)                              |
| Releases, staging and production       | [Release and deploy](docs/release-and-deploy.md)                |
| Tokens and scopes                      | [Auth contract](docs/auth-contract.md)                          |
| Risks and mitigations                  | [Threat model](docs/threat-model.md)                            |
| Web console                            | [Console](docs/console.md), [user guide](docs/console-guide.md) |
| Known-good hosts and clients           | [Support matrix](docs/support-matrix.md)                        |
| Why it is built this way               | [Architecture decisions](docs/adr/)                             |
| All docs                               | [Docs index](docs/README.md)                                    |

## Contributing

Pull requests target `dev` and use Conventional Commit titles. See [CONTRIBUTING.md](CONTRIBUTING.md).
Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

The gateway is Apache-2.0 and free to self-host. AgentKit commercial skills and kits are licensed
separately and are never included in this repository, its fixtures, images or release artifacts. The
example skills under `packages/core/src/skills/` are Apache-2.0. The Build with AK contracts and
templates under `packages/core/src/modules/build-with-ak/` are ported from the MIT-licensed Build
with AK toolkits; their notice is in
[`LICENSE-MIT`](packages/core/src/modules/build-with-ak/LICENSE-MIT).

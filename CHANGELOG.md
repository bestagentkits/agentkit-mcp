# Changelog

## Unreleased

- SSH owners can grant approved file replacement on managed Linux and Windows directories,
  register version-pinned maintenance tasks with independent checks, and verify recovery
  after an interrupted change. Existing grants retain create-only access.
  See [#555](https://github.com/bestagentkits/agentkit-mcp/issues/555).

- Open **Databases** in the dashboard to connect a reporting source with provider presets or a
  runner. Inspect fields, review read tools, test them with a separate query credential, set
  permissions and follow traces. Workers load the MongoDB driver on the first MongoDB request.
  See [#544](https://github.com/bestagentkits/agentkit-mcp/issues/544)
  and [#547](https://github.com/bestagentkits/agentkit-mcp/issues/547).

- The site no longer calls AgentKit Swarm a staging preview for operators: it runs on the hosted
  gateway as a preview and needs your own model provider. The intro film drops the same label.
  See [#535](https://github.com/bestagentkits/agentkit-mcp/issues/535).

- SSH over MCP is on for the hosted production gateway. An app still needs a paired runner and an
  owner grant before it reaches a server. See [#517](https://github.com/bestagentkits/agentkit-mcp/issues/517).

- Worker checks now verify the exact SSH scope lists for the staging console, hosted agents
  and production discovery. See [#523](https://github.com/bestagentkits/agentkit-mcp/issues/523).

- SSH over MCP adds nine scoped tools, a private Go runner, a restricted helper,
  two Skills and console approvals. Owners can inspect registered targets, transfer files,
  review change receipts and recover after interruption. See [#517](https://github.com/bestagentkits/agentkit-mcp/issues/517)
  and the [local setup](docs/ssh-self-hosting.md).

- Swarm checks client pauses before connected reads and draft creation, screens extracted
  document text before encoding, and protects workspace charges across interruption.
  Priced builds keep their approved verification window. Trial forecasts account for measured
  cache misses. See [#515](https://github.com/bestagentkits/agentkit-mcp/issues/515).

- Connect a read-only database runner, review its operations and trace foreground queries through the gateway. See [#518](https://github.com/bestagentkits/agentkit-mcp/issues/518).

- Swarm Channels respects client pauses, checks the original recipient before delivering a reply
  and finds replies beyond the first page of messages. The Console keeps drafts through temporary
  refresh failures. See [#508](https://github.com/bestagentkits/agentkit-mcp/issues/508).

- Swarm rechecks the run after document approval so a delayed response cannot authorize a
  model call after cancellation or revocation. See [#507](https://github.com/bestagentkits/agentkit-mcp/issues/507).

- Swarm adds opt-in Pi compaction and bounded reads, scoped document inputs, priced workspace
  profiles, cancellable build jobs and negotiated connected reads. A zero-spend trial checks pool
  limits, recovery and costs. See the [trial guide](docs/swarm-pi-trial.md) for gate decisions.

- Swarm Channels lets an owner link running sessions so their agents can exchange findings, ask
  questions and reply without restarting. Manage links and history in the Console or through MCP.
  See [#479](https://github.com/bestagentkits/agentkit-mcp/issues/479).

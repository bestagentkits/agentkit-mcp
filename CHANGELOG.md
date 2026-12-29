# Changelog

## Unreleased

- Swarm rechecks the run after document approval so a delayed response cannot authorize a
  model call after cancellation or revocation. See [#507](https://github.com/bestagentkits/agentkit-mcp/issues/507).

- Swarm adds opt-in Pi compaction and bounded reads, scoped document inputs, priced workspace
  profiles, cancellable build jobs and negotiated connected reads. A zero-spend trial checks pool
  limits, recovery and costs. See the [trial guide](docs/swarm-pi-trial.md) for gate decisions.

- Swarm Channels lets an owner link running sessions so their agents can exchange findings, ask
  questions and reply without restarting. Manage links and history in the Console or through MCP.
  See [#479](https://github.com/bestagentkits/agentkit-mcp/issues/479).

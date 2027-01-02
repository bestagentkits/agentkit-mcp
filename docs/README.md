# Documentation

Code, tests and configuration own what the gateway does and how. These documents explain why and
point to the owning source. Start with the root [README](../README.md) for the overview, then the
[features reference](features.md) for everything the gateway does today.

| Question                                                  | Read                                                                                                                         |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| What does the gateway do today, in detail?                | [Features reference](features.md)                                                                                            |
| Which environment variables does it read?                 | [Configuration reference](configuration.md)                                                                                  |
| How do I publish a scoped database read?                  | [Databases, runners and Skills](databases.md)                                                                                |
| How do I choose or contribute a database adapter?         | [Database adapters](database-adapters.md)                                                                                    |
| How do self-hosted users sign in with GitHub or Google?   | [Sign-in guide](community-sign-in.md) and [ADR 0080](adr/0080-community-sign-in.md)                                          |
| How can I connect a private SSH runner?                   | [SSH setup](ssh-self-hosting.md) and [protocol](adr/0079-ssh-over-mcp.md)                                                    |
| Which SSH actions can run without asking?                 | [ADR 0087](adr/0087-ssh-preapproved-actions.md)                                                                              |
| What happens to a skill I upload?                         | [ADR 0092](adr/0092-uploaded-skills.md)                                                                                      |
| Can an agent write a skill for me?                        | [ADR 0093](adr/0093-agents-write-skills.md)                                                                                  |
| What do agents remember between chats?                    | [Memory and saved skills](features.md#memory-and-saved-skills) and [ADR 0089](adr/0089-memory-and-saved-skills-from-chat.md) |
| How do I self-host on Node or Docker?                     | [Self-hosting guide](self-hosting.md)                                                                                        |
| How do I build, test and run it locally?                  | [Development](development.md)                                                                                                |
| How are releases cut and staging/production deployed?     | [Release and deploy](release-and-deploy.md)                                                                                  |
| What can go wrong, what is mitigated, what is still open? | [Threat model](threat-model.md)                                                                                              |
| Which token and scope does an operation need?             | [Auth contract and scope registry](auth-contract.md)                                                                         |
| What does the management API accept and answer?           | [OpenAPI 3.1 contract](openapi.yaml)                                                                                         |
| What does each usage figure count, in which unit?         | [Usage data dictionary](usage-data-dictionary.md)                                                                            |
| How do I set up and use subscription quota sharing?       | [Subscriptions guide](subscriptions.md)                                                                                      |
| What is in a `subscriptions/v1` quota snapshot?           | [Subscriptions fixtures](conformance/subscriptions/v1/)                                                                      |
| How is the web console built, served and themed?          | [Web console](console.md)                                                                                                    |
| Which hosts and clients are known to work?                | [Support matrix](support-matrix.md)                                                                                          |
| Which extensions and protocol eras are bridged, tested?   | [Compatibility matrix](conformance/compatibility-matrix.json)                                                                |
| Which API Vault outcomes must every interface agree on?   | [API Vault contract](conformance/api-vault-contract.json)                                                                    |
| How do I set up, share, monitor and roll back API Vault?  | [API Vault setup and operations](api-vault-operations.md)                                                                    |
| How does Build with AK on the gateway match the old MCP?  | [Build with AK compatibility](build-with-ak-compatibility.md)                                                                |
| Why is the architecture shaped this way?                  | [Architecture decisions](adr/)                                                                                               |
| How do I operate, stop and troubleshoot Swarm?            | [Operate Swarm](swarm.md)                                                                                                    |
| How do I reproduce the Pi trials and cost projections?    | [Swarm Pi trials](swarm-pi-trial.md)                                                                                         |
| How is Swarm compared with a single agent?                | [Swarm coding benchmark](swarm-benchmark.md)                                                                                 |
| How do I report a vulnerability?                          | [SECURITY.md](../SECURITY.md)                                                                                                |

## Records

[Phase 0 evidence report](phase-0-evidence.md) is a dated snapshot of the evidence gathered for
the Phase 0 go/no-go review. It is not current authority; re-run its checks before relying on it.

[API Vault beta scorecard](api-vault-beta-scorecard.md) is a dated record of the API Vault beta
qualification: targets, measurements, the 30-task method and remaining risks.

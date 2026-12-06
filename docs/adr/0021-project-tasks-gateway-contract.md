# ADR 0021: Project Tasks gateway contract

Status: proposed. Records the gateway side of the Project Tasks contract (#59, step G0) before any
code. Implementation waits for the AgentKit Task Service (bestagentkits/agentkit#4252) that owns
the tasks. The owner accepts or revises it.

## Context

Issue #59 asks for one durable task that the CLI, Desktop, an external MCP client and the web
Dashboard all see the same way. The gateway is one of those clients, not the owner. The Task
Service on the user's host owns the task ledger: attempts, leases, blockers, evidence and
receipts. Markdown plans own their own content and checkboxes. No Task Service is published yet,
so the gateway can only fix its side of the contract now: what it stores, which scopes it checks,
how it reaches a host, and which tools and routes it offers.

The gateway already has what this needs: delegated scopes and separation of duties
([ADR 0005](0005-separation-of-duties.md)), durable jobs and MCP Tasks
([ADR 0014](0014-durable-jobs-and-mcp-tasks.md)), events
([ADR 0015](0015-mcp-events-webhook-gateway.md)), extensions
([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md)), artifacts
([ADR 0017](0017-artifact-gateway.md)) and held approvals.

## Decision

1. **The gateway stores references and authorized projections only.** It keeps no task database
   of record, no scheduler and no two-way sync. A task is addressed by an opaque reference that the
   host issues. The gateway resolves the reference to one authoritative host through the existing
   Mesh pairing and routes (bestagentkits/agentkit#4255). A cached projection carries the host's
   revision and the time it was read, is shown as stale when the host is offline, and is purged
   when the grant that read it is revoked.
2. **A versioned host contract.** The gateway talks to the host through a versioned command set
   (`project-tasks/v1`) with typed errors and capability discovery, published by the Task Service
   (bestagentkits/agentkit#4248). The gateway hides every capability the host does not announce
   and explains the pairing or upgrade step instead. A host that speaks no supported version is
   shown as unsupported, never guessed at.
3. **Separate scopes, denied by default.** `project_tasks:read`, `project_tasks:write`,
   `project_tasks:delegate`, `project_tasks:execute`, `project_tasks:verify` and
   `project_tasks:share` are separate grants on the AgentKit MCP resource. None is a default
   scope, and service clients never get `execute` or `verify`. Every read, count, history entry,
   artifact, subscription and deep link intersects tenant, principal, grant, project, host, task
   and action policy, at the gateway and again at the host (bestagentkits/agentkit#4250). A resume
   checks the grant again.
4. **One namespace, the same commands everywhere.** REST routes live under
   `/api/v1/project-tasks`, and MCP tools use the `ak_task_` prefix: `list`, `get`, `next`,
   `history`, `create`, `update`, `claim`, `release`, `handoff`, `submit`, `verify` and `cancel`.
   Both call the same host commands, so a Dashboard drag passes the same checks as a tool call.
   Lists paginate with opaque cursors and return compact summaries; details are fetched on demand.
   Tools are exposed by capability and profile.
5. **Changes are safe to retry and to race.** Every change carries the revision last read and a
   request key. A claim also carries the host's fencing token. `next` only recommends; `claim`
   reserves atomically, so concurrent claims have one winner. A replayed request has one effect, and
   an expired worker cannot commit. Evidence submission, verification and acceptance are separate
   steps, and changed evidence invalidates an acceptance.
6. **Approvals bind to the exact action.** A consequential action (verify, handoff to another
   runtime, share) uses the gateway's held approvals, bound to the action, the task revision and
   the requesting client, single use and expiring. The approving person is never the requesting
   agent.
7. **Jobs and tasks stay separate.** A project task may reference attempts and gateway jobs, but
   their ids, lifetimes and namespaces never mix. A job's success never accepts a task.
   Cancellation targets one explicit resource and reports partial or unknown outcomes; the gateway
   reconciles with the host before any retry.
8. **Handoffs disclose the minimum.** A handoff carries the goal, criteria, progress, failed
   attempts, decisions, permitted file and commit references, evidence, blockers, remaining budget
   and next step. The destination and the disclosed fields are previewed first. Credentials and
   full transcripts are never forwarded by default.
9. **Read-only first, behind a switch.** Delivery starts read-only (`list`, `get`, `next`,
   `history`) against one explicitly authorized host. `PROJECT_TASKS_ENABLED` turns the surface
   on and defaults off; while it is off the routes answer 404 `project_tasks_unavailable` and no
   tool or scope is advertised. Writes, the Dashboard Tasks section, MCP Apps cards, export and
   sharing follow as separate issues. Cloud snapshots are out of scope until a separate retention,
   deletion and revocation review.
10. **Diagnostics reuse hybrid observability.** Task, attempt, host and agent ids join the
    `diagnostics/v1` envelope ([ADR 0019](0019-hybrid-observability-diagnostics.md)) as
    correlation fields, so a task links to the invocations, approvals and traces behind it.

## Open items

- The Task Service command set, its error codes and its fencing semantics
  (bestagentkits/agentkit#4248, #4252). The gateway work starts when a versioned contract and
  replay fixtures are published.
- The Mesh route that resolves a task reference to its host (bestagentkits/agentkit#4255).
- Whether the authorization server registers the `project_tasks:*` scopes as proposed, and their
  consent copy (bestagentkits/ak-web).
- OSS licensing of shared task card components before any UI code is shared
  (bestagentkits/agentkit#4249).

## Rejected alternatives

- **A gateway task database:** two owners of one task would drift; the host ledger stays the
  record.
- **Automatic dispatch on create or import:** creating work never starts execution implicitly.
- **One `project_tasks:*` scope:** reading, executing and verifying carry different risks and need
  separate consent.

# ADR 0061: One stop for every agent of a person

Status: accepted for [#294](https://github.com/bestagentkits/agentkit-mcp/issues/294) on 2026-12-23
by the owner-directed run that implemented it. The run summary and the notices of the same issue are
[ADR 0062](0062-what-agents-did.md).

## Context

Agents run for hours without asking, which is the intended default
([ADR 0050](0050-automatic-permission-preset.md)). A person who sees something wrong needs one action
that ends all of it. Until now they had to turn off each server, end each background task and use the
separate stop of Swarm, and a `deny` rule for everything would have replaced the rules they had.

## Decision

1. **One record, apart from the rules.** `owner_stops` (migration `0073`) holds the owner and the time.
   While the row exists no agent works; removing it brings back exactly the mode, overrides and policies the
   person had ([`owner-stop.ts`](../../packages/core/src/policy/owner-stop.ts)).
2. **What it refuses.** Every new tool call, the account, contributor and Build with AK tools included,
   upstream resource, prompt and completion, code run, function, API draft test, saved workflow (started
   or resumed), catalog or subscription refresh an agent asks for, pull of an artifact from a server, and Swarm run.
   The answer is `stopped_by_owner` (Swarm keeps its `emergency_stopped`), tells the agent to end its work
   and not to retry, and is audited as denied. A recommendation is still given, in its own order: the
   owner's model provider is not asked. A workflow or a code run already going ends at its next call.
3. **What it ends.** Background tasks and Swarm runs of the person end, calls that wait for a device are
   withdrawn, and open Swarm approvals are voided, in one transaction with the stop and its audit record.
   A task attempt that this process runs is aborted; one that another process runs may still finish its
   refresh, and is then reported as finished. The stop tells the Swarm runtime at once; a run that cannot
   be reached is ended by the scheduled pass. None of them continues later. A call approved while stopped
   keeps its approval and is sent only when the agent asks again after the resume, also when a request was
   waiting for that approval.
4. **What it cannot take back.** A call already sent to a server, or started by a device, may finish there.
   The console and the answer to the agent say so.
5. **Who it covers.** Every client acting for the person, and the service clients that person owns. A
   client owned by a team is not covered, because no single person speaks for it, and neither are calls
   other members make through a shared collection.
6. **Stopping is open, resuming is the person's.** Any client acting for the person may stop, because it
   only refuses work: `POST /api/v1/permissions/stop`, the console, or `permission_mode` with mode `stop`
   when the person asks for it in chat. Only the person signed in directly resumes
   (`POST /api/v1/permissions/resume` or the console), and a token that can call tools never can
   ([ADR 0005](0005-separation-of-duties.md)). A service or enterprise principal can do neither.
7. **It works under load.** The first stop is outside the call and management limits, so an agent that
   used them up cannot keep its owner from stopping it. Stopping again, a stop that is refused, and
   resuming are counted.
8. **Always in reach.** The console has the button in the top bar of every page, asks once, and shows a
   banner with the way back on every page while the stop holds.

Reading the catalog, the audit log and settings, access to artifacts already stored, scheduled refreshes
and the management API go on: they are how the person finds out what happened and repairs it. That
includes testing a connection, asking for a refresh and trying a function without its tools there. Only a
token that cannot call tools gets that far, the person's own or that of a service client they allowed to
manage: it can check and repair, and never call a tool.

## Rejected alternatives

- **A `deny` rule for everything.** It would overwrite the person's own user-level rule, and nothing
  would end what already runs.
- **Pausing instead of ending.** Work that continues hours later acts on a situation that has changed.
  The person asks for it again.
- **Revoking tokens.** Sign-ins belong to the authorization server; the person would have to connect
  every client again.
- **Keeping the stop from agents.** A person in a chat, on a phone, reaches the agent first. The worst an
  agent can do with it is stop, and one visit to the console undoes that.

## Consequences

- A tool call costs no extra query: the stop is read in the statement that reads the permission choice.
  A function, a code run, a first-party call and a federated read cost one more.
- Swarm's own stop stays: it ends only Swarm runs, and resuming here does not lift it.
- An agent steered by untrusted content can stop the person's work. This is accepted: it costs a visit to
  the console and the ended work, never access.

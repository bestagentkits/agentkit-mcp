# 0088. Set things up from chat: the agent proposes, the owner confirms

Status: accepted for #572 (owner-directed: a chat agent can set up what it needs). Amends
[ADR 0030](0030-gateway-workflows.md) decision 2 ("people write definitions, agents run them").

## Context

A chat agent could use the gateway but not set it up: it could not add an MCP server, a database or
an SSH host, and it could not keep a workflow it had just worked out. The owner had to find the right
console page or call the management API. [Credential requests](0048-api-vault-credential-requests.md)
already show the shape that works: the agent asks, the gateway answers one link, the person does the
part only a person should.

## Decision

1. **One tool proposes what to connect.** `mcp_add_server` takes a URL, a database engine or
   `type: ssh`, and an optional name. It stores nothing, connects to nothing and takes no credential.
   It answers `already_connected`, or `confirm_in_console` with a link to the console page that adds
   that kind (`/console/connections/new?url=&name=`, `/console/databases/new?engine=&name=`,
   `/console/ssh?name=`) and how to check afterwards. The person signs in, confirms and types any key
   there, so the add itself keeps its checks, its separation of duties and its audit record. A signed-out
   owner is brought back to the filled form after signing in: of the three pages' queries the gateway
   carries only `url`, `name` and `engine`, each validated. No link can choose a trust setting, an SSH
   write right or a pre-approval.
2. **What a URL may hold.** A URL written without a scheme means https. It passes the destination
   checks that need no network (https, no private or reserved IP literal, no local or denied host
   name), and is refused with userinfo, a fragment, a query parameter whose name looks sensitive, or
   a credential-shaped value. The proposal never resolves the host name: the tool changes nothing
   and reaches nothing outside the gateway, and a lookup of a name the agent chose could carry data
   out. The console add checks DNS. A database takes an engine and
   a plain name only, never a connection string. Refusals never repeat the value. The tool is listed
   only where the console is served, and only to a person or an agent acting for one.
3. **An agent can save a workflow.** `mcp_save_workflow` (`mcp:invoke`) checks the same body as the
   management API, with its limits, and only accepts connections and tools the client's exposure
   profile shows. A step on a database connection is refused at save, from either side, since a run
   would refuse it.
4. **When it applies at once.** In Automatic mode a new workflow is stored and can run. So is a
   replacement of a workflow **an agent wrote** that can do no more than the current version:
   - every step only reads, and calls only tools the current version already calls; or
   - the inputs and steps are unchanged, or steps were only dropped from the end (descriptions,
     timeouts, retries and the deadline may change).
5. **Otherwise a person decides.** With review on, for any change to a workflow a person owns, or for
   a replacement that could do more, the change waits as an ordinary approval holding the whole
   definition, shown on the approval page. Approving stores it, and only while the workflow is still
   the revision it was written against; denying drops it. One change waits per name; a newer one
   withdraws the older request. A definition too large to show (16 KB) is refused, never approved
   unseen.
   A workflow saved through the management API belongs to a person, and stays theirs after they
   approve an agent's change to it.
6. **Nothing about a run changes.** Saving calls no tool. Each step of a run passes the policy,
   approvals, the owner's stop and the connection's state as before.
7. **Revisions are kept.** Every replacement, from chat or the management API, keeps the definition it
   replaced and the client that replaced it (last 20 per workflow, migration
   `0099_gateway_workflow_review`), read with `GET /api/v1/workflows/{id}/revisions` and restored with
   `PUT`. Every save, proposal and decision is audited.
8. **Service and organization clients cannot save.** A service client has no person to review what it
   writes. An organization's client reaches fewer servers than the account, so nothing it writes
   becomes runnable.

## Consequences

- In Automatic mode an agent can leave a workflow behind that a person has not read. It can do nothing
  the same agent could not do by calling those tools itself, but another client may run it later: a
  workflow's name and description are agent-written text to other agents. The owner sees it in the
  management API, the audit log and the revision history.
- "Does more" is judged on tools, arguments, order and inputs, not on meaning: a harmless reorder of a
  workflow that writes still asks.
- An agent cannot delete a workflow.

## Rejected alternatives

- **The agent adds the server itself.** It would put a destination, and often a key, under agent
  control; the management gate and separation of duties exist to keep that with a person.
- **Separate propose and save tools, as for functions.** A function has versions that run while the
  next one waits; a workflow has one current definition, so one tool with one answer is enough.
- **A list of pending changes with its own page.** The approval inbox already is that list.

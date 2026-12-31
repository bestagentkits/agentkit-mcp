# 0084. Newly added read operations run without a review

Status: accepted (2026-12-31, owner decision: "after import or add, enable all low-risk endpoints by
default").

## Decision

An operation whose risk is `read`, added to a REST collection by a person or their agent (create,
add, import, saved draft), is approved and switched on as it is saved.

It still waits for a review when:

- it writes or is destructive;
- it changes an existing operation, its destination or its credential;
- its name was ever in the collection's catalog (deleted and added back);
- the collection is shared with a workspace or routed to a device;
- a service or organization client added it;
- it comes from a sync proposal, or from a draft whose source read like an instruction.

The first credential of an environment keeps the running reads on (all running operations in
Automatic mode, [ADR 0056](0056-agent-authored-collections.md)).

## Consequences

An agent that can manage and invoke can add a read and call it without a person looking: it can send
data in a GET to a host it chose, and, on a collection that holds a key, read any path of that host
with the key. The destination policy, call policy, audit and switching the endpoint off still apply.
The owner accepted this for less friction.

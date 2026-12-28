# 0075. Connected reads in patch-only coding runs

## Status

Accepted for the isolated coding path in #253. Extends [ADR 0074](0074-swarm-runs-use-read-only-connected-tools.md).

## Context

An agent with access to a repository could send source code as tool arguments. An agent with a connected
read could copy the answer into a pull request, a package request or a preview. Research grants have no
repository scope.

## Decision

Use the existing preview and start inputs. The gateway seals a short-lived reference for each read,
including MCP reads, over the caller, operation, environment, requested work, installation and resolved
checkout. An unchanged retry still resolves its run before grant checks. A coding start requires every
reference. The gateway validates that the tool accepts an empty object, exposes that narrower schema,
checks current policy at dispatch and withholds late results after a stop or grant expiry.

Only repository checkout, offline execution and connected reads are available. The sandbox removes the
repository route before handing over the checkout. Package routes stay closed. The gateway and runtime
reject arguments other than an empty object. No web tools, trigger rules, preview servers, publishing,
draft updates or automatic transfer of the resulting patch to another job are available.

## Consequences

Answers can enter the model context, reports and downloadable patch. The owner checks these before
sharing. Calling a particular tool or choosing when to call it can itself reveal information. Only grant
trusted connections. An app sign-out does not recall data already returned. Stop the run or revoke its
client in Swarm. Deploy the sandbox and runtime before the gateway. Disable `SWARM_TOOLS_ENABLED` to
stop further calls, and cancel any work that must stop immediately.

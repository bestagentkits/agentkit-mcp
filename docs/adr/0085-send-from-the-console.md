# 0085. The owner sends an operation from the console

Status: Accepted (2026-12-31)

## Context

The console could describe, approve and switch REST operations but not run one. To see what an
endpoint answers, the owner had to ask an agent, which shows only an allowlist of response headers.
The owner asked to run APIs in the console and read the whole response, as in an HTTP client.

## Decision

- `POST /connections/{id}/operations/{name}/send` runs the same governed call an agent makes
  (`invokeTool`), for the owner signed in to the gateway's own console only (`person_only` for any
  other client or a service principal).
- Pressing Send is the approval: a rule that asks for approval is answered by the person, who sees
  the arguments. A Deny rule, a stop, a switched-off or quarantined operation and every limit still
  refuse. The call is audited with `sentBy: person`.
- The answer carries the response headers except those that hand out sessions or tokens
  (`set-cookie`, `authorization`, `authentication-info` and names holding `token`, `secret` or
  `api-key`), at most 100 of them, with the stored credential's values scrubbed. Agents keep the
  header allowlist.
- The response cache is neither read nor written, so what is shown is what the API answered now.
- The console sends a write only by its button, not by Enter in a field, and a destructive
  operation by a second press. A body starts with only the required fields and those the
  definition gives a value. A lost answer is reported as possibly run, and is never retried.

## Limits

- A 401 or 403 answer shows its status, not its headers or body, which may describe the credential.
- A device-routed connection keeps the header allowlist: the gateway never holds its credential, so
  it cannot scrub an echo of it.
- A binary or over-large body is kept as an artifact and is not shown on this page.

## Consequences

The console is no longer free of invocation, and this adds authority to a console session. The
console cannot decide a held approval or loosen a rule, yet Send runs any switched-on write or
destructive operation, answering an Ask rule. Whoever controls a signed-in console page (a stolen
session, or script injected into the page) can therefore do that, within Deny rules, stops and
limits. The owner asked for Send to run at once. No URL, header or credential can be typed in: the
destination is the collection's environment and the request is built from the operation's
definition, so this is not a general HTTP client.

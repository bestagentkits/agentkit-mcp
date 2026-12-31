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
- The answer carries every response header except `set-cookie`, at most 100 of them, with
  credential values scrubbed. Agents keep the header allowlist.
- The response cache is neither read nor written, so what is shown is what the API answered now.

## Consequences

The console is no longer free of invocation. Only a stolen console session could use the route, and
such a session can already approve operations and change policies. No URL, header or credential can
be typed in: the destination is the collection's environment and the request is built from the
operation's definition, so this is not a general HTTP client.

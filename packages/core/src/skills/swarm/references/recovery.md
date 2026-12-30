# When something goes wrong

A refused call says what happened, what to do, and whether the same call may help (`retryable`). Follow it. `retryable` never allows new spending.

## No answer

A timeout or lost connection does not tell whether the call worked.

- `swarm_start`: repeat the same call with the same `idempotencyKey` and arguments. It never starts a second run: it returns the run (`replayed` is true when it had started before) or the approval that waits.
- `swarm_control`: repeat it with the same `requestId`.
- The reading tools: call again.

You no longer have the key? Call `swarm_status` without `runId`. If the run is there, follow it. If not, a request may still wait in the console. Tell the person, and ask with a new key only when they agree. The old request starts nothing by itself, even when it was approved, and expires.

## Refusals

| Code | Do |
| --- | --- |
| `runtime_unavailable` | If it says no model provider is connected, ask the person to connect theirs in the console under Swarm, Model providers, and repeat only after that. If the plan says the model provider is unavailable, wait for the operator to restore it. Otherwise nothing was lost. Repeat the same call after a short wait. After three tries, stop and tell the person. |
| `run_limit` | Another run is still working. Follow it, or let the person choose to cancel it, once they know [what a cancel deletes](deletion.md#cancel-a-run). If it is not in your list, it was started from another app or sign-in: the person follows or cancels it there or in the console, or waits. A staging team can have up to 12 hours, so check the deadline. Otherwise the wait is normally at most 2 hours, or 8 with several issues or research tasks. A cancel can take some minutes to end the block. If it still blocks after that time, or 30 minutes after a cancel, whoever runs the gateway has to check the Swarm service. |
| `idempotency_conflict` | This id belongs to other work. New work gets its own; the old work keeps its arguments. |
| `not_finished` | Read `swarm_status` instead; when you named the run in `continueRun`, wait and repeat. To delete a run that still works, it has to be cancelled first: ask the person. |
| `not_found` | Find the run with `swarm_status` without `runId`. Runs of another app or sign-in do not show. |
| `expired` | The service deleted its record. Still read `swarm_result`: results normally stay longer than events, until `content.availableUntil`. If that is gone too, say so; do not make up a result. |
| `content_deleted` | The content was deleted, on time or because somebody asked, and nobody can restore it on request. A private run loses its events first, so still read `swarm_result`. |
| `private_unavailable` | No AI model here is approved for private work. [Say so and ask](files.md#private-runs); never send the work as `standard` without a clear yes. |
| `files_unavailable` | Files cannot be attached here. Say so, and offer to put short text without secrets into `instructions`. |
| `file_not_usable` | The message names the file. It must be uploaded from this app and sign-in, `ready`, not expired and within the [limits](planning.md#limits). Upload it again; the new file has a new id. |
| `file_holds_secret` | The named file holds what looks like a password, token or key. Ask the person to remove it and hand over the file again. Never repeat the value. |
| `state_conflict` | Read the status and act on what it says. |
| `owner_paused` | The person paused it in the console, and resumes it there. |
| `emergency_stopped` | The owner stopped Swarm, or all their agents. Do not retry; only they can allow new runs, in the console. |
| `app_stopped` | The person stopped this app from starting work. Only they can allow it again, on the Swarm page of the console. |
| `gateway_limit` | The operator of the gateway limits what a day may cost. Ask for less, or start again after the day ends. No approval lifts it. |
| `limit_not_lowered` | You tried to raise a limit. Give the person the link in the answer: only they can. Without a link, whoever runs the gateway can help. |
| `github_not_connected` | Give the person the link in the message. Once they connected GitHub, repeat the same call. |
| `repository_not_allowed` | The person cannot push there, the name is wrong, or the GitHub App is not installed for it. Give them the link in the message when there is one. |
| `issue_not_usable`, `branch_not_found` | Ask for an open issue or another branch, or leave it out. |
| `github_unavailable` | Nothing was started. Repeat the same call in a moment. |
| `coding_unavailable` | This gateway cannot do coding runs. Say so; research works. |
| `access_revoked` | The owner withdrew this app's access. Results, files and controls of the run are closed to this app, also `purge`. Stop, and tell them: they see the run in the console, with whatever is left of it. It does not mean that anything was deleted. |
| `insufficient_scope` | The person reconnects this gateway in their app and allows the missing access. |
| `principal_not_allowed` | Only a person, or an app acting for one, can use Swarm, and some gateways open it to chosen people only. Say what the message says; do not retry. |
| `request_not_usable` | `problems` lists everything that is wrong. [Tell the person](several-issues.md#when-the-list-cannot-be-used), and never leave an issue out on your own. |
| `invalid_request` | Correct the field that it names. |

Refused approvals: [budget.md](budget.md#approval). When a call is refused because there were too many, wait as long as it says.

## Why a run failed

`reason` has a `code` and a `message`:

- `attempt_lost`: the agent was lost too often. Its saved work is in `checkpoint`.
- `deadline_exceeded`: the time ran out. Suggest a smaller goal.
- `no_progress`: the agent used up its steps. Suggest a clearer or smaller goal.
- `provider_quota`, `provider_denied`, `credential_missing`: whoever runs the gateway has to fix it. Never ask for a key in chat.
- `provider_unavailable`, `sandbox_unavailable`: a service was down. A later run may work.
- `outcome_unknown`: restarts of the service cut off too many requests to the AI model, so the work ended instead of paying for them again. Its saved work is in `checkpoint`. Name `unknownMicros` as cost that may have been charged.

For any other code, use its message.

## Unknown outcome

An effect with `state` `unknown` means that something outside the run may have been changed.

1. Do not repeat it and do not run the work again.
2. Say what it was (`kind`) and where (`target`).
3. Look at the target if you have a tool that can read it. Otherwise ask the person to look.
4. Only then decide with them.

## Partial result

`partial` means that some of the work is done and usable. With several issues, [go on with what is left](several-issues.md#go-on-with-what-is-left). Hand it over first. Then name what is missing and why, and ask whether they want a new run for only that part.

## Run it again

A finished run never starts again: repeating its `swarm_start` only returns it. Running it again is new work and costs again.

1. Read `swarm_result` of the old run. If its content was deleted, you need the goal and files from the person again. Tell the person why it ended and what already exists.
2. Settle every unknown effect first.
3. Run again only when the person asks for it. "Try again" is enough.
4. Suggest what to change. The same goal that just ran out of time will do so again.
5. Go through the start with a new `idempotencyKey`. Put what the old run already found into `instructions`: the new agent cannot see it. For an unfinished issue, follow [the handover](several-issues.md#go-on-with-what-is-left). Use `repository.continueRun` only for eligible issues. Coding with connected reads needs a fresh preview and new grants. Never carry its patch into a new run automatically.

# Recovery and verification

| Signal                                  | Next step                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| pending_approval or approval_required   | Give the user `approvalUrl`. Wait for the original job with `waitMs`. A person's decision applies only to that exact request.                                      |
| queued, claimed, dispatched or running  | Follow `ssh_get_job` with `waitMs`. A lost chat connection does not imply the job stopped.                                                                         |
| runner_offline before dispatch          | Report that the runner is unavailable. Check the job before considering any retry. Stay on the same target.                                                        |
| host_key_changed                        | Stop. Tell the administrator to verify the new fingerprint independently. Do not accept or suggest bypassing it.                                                   |
| unsupported_capability or policy_denied | Report the missing capability or permission. Do not switch identities or use a generic shell.                                                                      |
| outcome_unknown or applied_unverified   | Preserve the jobId. Check job receipts and read the resource state if permitted. Never automatically repeat a write. A healthy service proves current health only. |
| idempotency_conflict                    | Stop. Retrieve the original request if authorized. Never generate another key to bypass the conflict.                                                              |
| cancel_requested                        | Report that cancellation was requested. Wait for evidence. Cancellation cannot undo completed changes.                                                             |

When the user wants a job stopped, use `ssh_cancel_job` for that job and inspect its result. Report unresolved side effects. If the server offers a retryable response, first distinguish a read from a change. Retry a bounded read only within the original authority. Never retry a write unless the gateway explicitly establishes it was not sent and the original request remains authorized.

For a restart, read status before and after and, if available, compare start time or a specific health signal. For Windows and Linux use the returned action schema. Do not infer a shell, paths or service manager from an OS label.

# Register a local maintenance task

Use a task when an operator needs a repeatable change beyond service restart. A task is one
named, fixed program followed by an independent check on the same target. An agent can select
the name. Only the local administrator can choose what runs. This is suitable for a deployment
step with a well-defined health check.

## Prepare the target

1. Use a dedicated account with the forced [action helper](README.md#target-restrictions).
   Give it only the OS rights needed for these tasks. Disable interactive login, forwarding
   and user-controlled SSH environment settings.
2. Install two distinct executable files. The first performs the change, the second checks
   the intended postcondition and exits successfully only when it holds. Both programs
   must terminate within the helper's combined 30-second budget. They receive no arguments,
   request body or interactive input. The helper discards both output streams. The working
   directory is the directory of each program.
3. Keep the policy, executables, interpreters, dependencies and parent directories under
   administrator control. None may be writable by the helper, other tenants or a file
   transfer identity. Use absolute paths on a local filesystem. Linux executables may
   include operator-supplied scripts with a fixed interpreter and absolute paths.
   Windows requires local `.exe` files. Do not install a generic shell, interpreter,
   dispatcher that takes instructions from writable files, or privilege broker as a task.
   Keep secrets out of paths, aliases, source files and job data.
4. Add this entry to the local helper policy. Choose a short alias describing the change.

```json
{
  "tasks": {
    "task.refresh-index": {
      "run": "/opt/maintenance/refresh-index",
      "verify": "/opt/maintenance/check-index"
    }
  }
}
```

## Register and grant

Run `ssh-runner task-digests /etc/agentkit/helper.json` on the target. This reads the
programs without executing them and prints a JSON map of SHA-256 digests over each name,
both paths and both program hashes. Verify this map independently. Copy the selected
entries into `taskDigests` on the runner target alongside the corresponding `actions`.

```json
{
  "actions": [{ "actionId": "task.refresh-index" }],
  "taskDigests": { "task.refresh-index": "<verified 64-character lowercase SHA-256>" }
}
```

Run `ssh-runner check` with the runner configuration. The read-only probe verifies the
pin against the target. Pair the runner and grant this exact action to the intended
client. An agent with `ssh:run` can then preview `ssh_run_action` with this actionId,
the targetId and `dryRun: true`. Each real invocation requires a unique idempotency
key and a separate console approval, unless the owner [pre-approved](../../docs/adr/0087-ssh-preapproved-actions.md)
that pinned version. Inspect the name and pinned version before approving either way.
To update a task, revoke the previous grant and runner, verify new pins and pair again.
The helper recomputes the pin at execution. A changed executable stops the job before it runs.
The pin covers the two direct programs. Keep their dependency chain immutable as well.

A verified receipt means the change and its check both exited successfully. A timeout,
nonzero exit or lost response after dispatch can leave `outcome_unknown`. Inspect the
job, the target and its logs before deciding whether a new change is needed. Never retry
the change automatically.

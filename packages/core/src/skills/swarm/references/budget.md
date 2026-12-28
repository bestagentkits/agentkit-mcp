# Limits and approval

Amounts are in micro-dollars: 1000000 is 1 USD. Tell people USD. Always add that costs are simulated and AgentKit charges nothing. When the model runs through the person's own OpenCode Go subscription, also say that the run uses its allowance, or its paid balance.

## Limits

The person may have a limit for each run, each day and each month, and the same three for single apps, or none. Without one, a run has no limit unless you name it. The operator of the gateway can set a daily limit too.

- Leave `capMicros` out: the run then gets what the limits leave. Name an amount only when the person does.
- When they name more than the gateway allows, `swarm_start` refuses with `gateway_limit`. Say what is left, from `message`, and ask.
- A limit covers what the AI model costs and, for coding, the time the agent's workspace runs. It is not a price or an estimate. Workspace time lost through a failure of the platform is paid by the platform, but still counts toward the limit. Say so when the person asks what is included.
- `swarm_limits` without arguments reads the limits: `perRunMicros`, `perDayMicros`, `perMonthMicros`, `leftTodayMicros` and `leftThisMonthMicros`. Null means no limit. `apps` holds limits for single apps. The day and the month end in UTC, at `dayEndsAt` and `monthEndsAt`: say them in the person's time zone.
- To lower one, call it with the new amount, only when the person asks; add your `clientId` when the limit is for this app only. It works at once, for runs that start from then on. When `workingRuns` lists a run, say that it goes on as it started and offer to cancel it.
- To raise or remove one, give the person `settingsUrl`. You cannot do it, and neither can the console. Without that link, whoever runs the gateway can help.

## Tokens and tool calls

Name `maxTokens` or `maxToolCalls` in `swarm_start` only when the person asks for such a limit; there is no preset. All agents of the run share them, and `counts` in `swarm_status` shows what is used. A run that reaches one ends that work (`token_limit_reached`, `tool_call_limit_reached`) and keeps what was saved. It cannot be raised: offer a new run with a higher limit.

`maxTokens` is at least 50,000, which holds little more than one model call: each call reserves the most it can use before it is sent. So suggest several hundred thousand. In a run with several issues or tasks, say: None of these are kept for the closing review.

## Approval

Most runs start at once. `swarm_start` answers `approval_required` with an `approval` only when the run would pass a limit of the person, or when little of their day is left. Nothing runs and nothing is spent yet.

1. Give the person the link to the console. `message` has it and says why you ask. Otherwise call `server_info`, take the address in `resource` and replace its path with `/console/swarm`. If you cannot tell the address, say "your AgentKit gateway console".
2. Say what they approve: the goal, the limit in USD, and until when (`expiresAt`, in their time zone). Name attached files, and say how long the results stay, from the `notes` of `dataHandling`. For a private run, [say all of this](files.md#private-runs) first.
3. Say that they come back to this chat afterwards. The run starts when you repeat the call, not when they approve. For overnight work they need to do both before they leave. If they raise the limit instead, repeat the call too: it then starts without an approval.
4. When they are back, repeat `swarm_start` with the same arguments. Still `approval_required`? The approval has not arrived: say so. Do not repeat it in a loop.

If they do not find the request, say that the work has not started, and help them look: open **Swarm** in the console menu, signed in with the same account as in this app, before `expiresAt`. If that time has passed, ask whether they still want it, then ask again with a new `idempotencyKey`. Only if Swarm is missing from the menu or locked, whoever runs the gateway has to help.

An approval covers exactly these terms, also when the gateway later changes its model or prices: the run starts with what the person saw, or it does not start. If the person wants another goal, limit, file or privacy before the start, ask again with a new `idempotencyKey`, and tell them to refuse the old request.

- `approval_denied`: the person refused it, or it was withdrawn when Swarm was stopped or this app's access was revoked. You cannot tell which, so do not say that they refused. Ask whether they still want it and what to change. If they do, ask again with a new `idempotencyKey`, also for the same work.
- `approval_expired`: it took too long, or the AI model, its prices or the spending limits changed since you asked. The message says which. Nothing was started or spent. Ask whether they still want it, then ask again with a new `idempotencyKey`: the new request shows the terms of today.
- `approval_mismatch`: your arguments changed. Send the original ones.
- `too_many_approvals`: older requests wait in the console. The person decides those first. If the console shows none, they are from before a limit was lowered: ask again in 30 minutes.

You cannot approve, and a "yes" in this chat is not an approval.

## While it runs

`spend` in `swarm_status`:

- `chargedMicros`: the cost so far, never above the limit. Report this one.
- `capMicros`: the limit of the run, null without one. `remainingMicros`: what is left of it.
- `heldMicros`, `unknownMicros`: reserved for model calls and workspace time not counted yet, or whose cost is unclear.
- `modelMicros`, `workspaceMicros`: how `actualMicros` splits, where workspace time counts. Name both when the person asks what cost so much.
- `noticePercent`: 50, 80 or 95 once that share of the limit is used. Mention it when you report.

## Over budget

`waiting_budget` means that the rest of the limit does not cover the next step. The run waits and keeps its work.

Tell the person what was done and spent, and let them choose:

- raise the limit of this run in the console, as far as the gateway allows; the run then goes on by itself
- cancel it, which you do with `swarm_control`. It then cannot go on, and **a private run loses everything at once, attached files included**: [say so before they choose](deletion.md#cancel-a-run), also when you do not know whether it is private

Never cancel, start a second run or cut the goal on your own to get past the limit. The working time goes on while the run waits.

## Final cost

`swarm_result` has the final `spend`. While `spendSettled` is false the cost may still change: say so. When `heldMicros` or `unknownMicros` is above 0, name that amount too. Held is workspace time that is still being counted. Unknown may have been spent, on requests whose answer never arrived or on workspace time nobody could confirm: it can stay unknown, so never report it as nothing.

# Approval and budget

Amounts are in micro-dollars: 1000000 is 1 USD. Tell people USD. Always add that costs are simulated and nobody is charged.

## Cap

- Leave `capMicros` out to use the preset. Name an amount only when the person does.
- When they name more than the largest cap, say what the largest is and ask.
- The cap limits what the AI model may cost. It is not a price or an estimate, and sandbox time is not counted yet. Say so when the person asks what is included, and never call it the most the whole run can cost.

## Approval

The first `swarm_start` answers `approval_required` with an `approval`. Nothing runs and nothing is spent yet.

1. Give the person the link to the console. When the answer contains a link, use it. Otherwise call `server_info`, take the address in `resource` and replace its path with `/console/swarm`. If you cannot tell the address, say "your AgentKit gateway console".
2. Say what they approve: the goal, the cap in USD, and until when (`expiresAt`, in their time zone). Name attached files, and say how long the results stay, from the `notes` of `dataHandling`. For a private run, [say all of this](files.md#private-runs) first.
3. Say that they come back to this chat afterwards. The run starts when you repeat the call, not when they approve. For overnight work they need to do both before they leave.
4. When they are back, repeat `swarm_start` with the same arguments. Still `approval_required`? The approval has not arrived: say so. Do not repeat it in a loop.

If they do not find the request, say that the work has not started, and help them look: open **Swarm** in the console menu, signed in with the same account as in this app, before `expiresAt`. If that time has passed, ask whether they still want it, then ask again with a new `idempotencyKey`. Only if Swarm is missing from the menu or locked, whoever runs the gateway has to help.

An approval covers exactly these terms, also when the gateway later changes its model or prices: the run starts with what the person saw, or it does not start. If the person wants another goal, cap, file or privacy before the start, ask again with a new `idempotencyKey`, and tell them to refuse the old request.

- `approval_denied`: the person refused it, or it was withdrawn when Swarm was stopped or this app's access was revoked. You cannot tell which, so do not say that they refused. Ask whether they still want it and what to change. If they do, ask again with a new `idempotencyKey`, also for the same work.
- `approval_expired`: it took too long, or the AI model, its prices or its limits changed since you asked. The message says which. Nothing was started or spent. Ask whether they still want it, then ask again with a new `idempotencyKey`: the new request shows the terms of today.
- `approval_mismatch`: your arguments changed. Send the original ones.
- `too_many_approvals`: older requests wait in the console. The person decides those first. If the console shows none, they are from before a limit was lowered: ask again in 30 minutes.

You cannot approve, and a "yes" in this chat is not an approval.

## While it runs

`spend` in `swarm_status`:

- `chargedMicros`: the cost so far, never above the cap. Report this one.
- `capMicros`: the cap. `remainingMicros`: what is left of it.
- `heldMicros`, `unknownMicros`: reserved for calls in flight, or whose cost is unclear.
- `noticePercent`: 50, 80 or 95 once that share of the cap is used. Mention it when you report.

## Over budget

`waiting_budget` means that the rest of the cap does not cover the next step. The run waits and keeps its work.

Tell the person what was done and spent, and let them choose:

- raise the cap in the console, up to the largest cap; the run then goes on by itself
- cancel it, which you do with `swarm_control`. It then cannot go on, and **a private run loses everything at once, attached files included**: [say so before they choose](deletion.md#cancel-a-run), also when you do not know whether it is private

Never cancel, start a second run or cut the goal on your own to get past the cap. The working time goes on while the run waits.

## Final cost

`swarm_result` has the final `spend`. While `spendSettled` is false the cost may still change: say so. When `unknownMicros` is above 0, name that amount too: it may have been charged for requests whose answer never arrived, for example because a restart or a pause cut them off and they were sent again.

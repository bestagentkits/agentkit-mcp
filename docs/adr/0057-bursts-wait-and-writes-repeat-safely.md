# ADR 0057: Bursts wait, and a write can be repeated safely

Status: accepted for [#292](https://github.com/bestagentkits/agentkit-mcp/issues/292) on 2026-12-23
by the owner-directed run that implemented it.

## Context

Past 60 tool calls a minute the gateway answered `rate_limited`, up to a minute away from the next free
window, and every agent had to write its own wait. When an answer was lost, an agent could not tell
whether repeating a write would do it twice, so an unattended run either stopped or took the risk.

## Decision

1. **A call over the short limit waits inside its own request.** `consumeOrWait` in
   [`rate-limit.ts`](../../packages/core/src/modules/gateway/rate-limit.ts) sleeps until the window ends
   and tries again, for at most 25 seconds. With an upstream's own 30-second deadline that stays under the
   60 seconds many MCP clients wait. Past it, or when the day is used up, the answer is `rate_limited`
   with `retryAfter`, as before. All tools that share the tool call budget wait; completions follow the
   user's typing and do not. At most 100 calls of one owner wait in one runtime instance, and a caller
   that leaves stops waiting. A call that waited and then ran is no refusal, so it is not audited as one.
2. **The presets fit a long run.** The short limit is 30 calls per 10 seconds instead of 60 per
   minute: a burst of about 90 calls completes, and the wait is seconds instead of most of a minute. The
   day is 20,000 calls instead of 5,000, one every four seconds around the clock; 5,000 ended a steady
   agent's day after a few hours. The day stays a hard bound that nothing waits for.
3. **`idempotencyKey` names a write.** `mcp_call_tool` takes a key of the caller's choice. The gateway
   sends the call once per owner, client and key within 24 hours, and gives a repeat the first answer,
   marked with when it was sent (`_meta["best.agentkit/sentAt"]`). The key is ignored for reads. A repeat
   with other arguments is refused (`idempotency_conflict`), also while the first call waits for a
   person. One that arrives while the first still runs waits up to 5 seconds, then answers
   `call_in_progress`. Approvals bind the key, so a held write named with a key is asked for once and
   answered once, whether the gateway or the agent sent it.
4. **An upstream that takes a key is given one.** When the tool's input schema has a string property
   spelled like `Idempotency-Key` (a declared header of an API operation included, optional ones too), the
   gateway fills it with a value derived from the owner, the client, the tool and the key, unless the caller
   gave one that is not empty. If the answer is then lost, the same call may be repeated: the upstream
   sees the same key again. Only that upstream: a repeat whose server address, or API operation and
   environment, changed since is `unknown` instead. The gateway cannot see that a connection was signed in
   to another account. An upstream that takes keys of another shape is treated as taking none.
5. **Without that guarantee the gateway says so.** A write whose answer was lost is `unknown` and is
   not sent again under its key; the error says that the upstream takes no key, to check the effect, and to
   use a new key if it did not happen. An error answer, a JSON-RPC error included, is kept like any first
   answer, because a tool can fail after it changed something. The key is freed only when nothing can have
   happened (the call was never sent, or an API refused the request with HTTP 4xx), or when the upstream has
   the key and may be asked again.
6. **Little is stored, for a day.** `call_keys` (migration `0071_call_keys`) holds a digest of the key
   and the answer sealed with the data key: up to 64 KiB each, about the latest 1,000 of an owner (one claim in 32 trims them). A repeat whose
   answer is gone is told that the call was sent. After 24 hours an answer is never given again, and its row
   is deleted by a later keyed call of any owner, so the scheduled run has nothing to add. Rows go with
   their connection.
7. **A batch shares one wait.** The items of `api_call_batch` wait up to 25 seconds together, and only when
   the database queries that adds still fit the request's budget.
8. **A replay is a new call.** The call history records the arguments the caller gave, not a key the gateway
   added. `api_history_replay` gives such an upstream a key of the replay's own; a new `idempotencyKey`
   replays the call once more.

## Rejected alternatives

- **Waiting for a whole minute window.** The wait would pass most clients' own timeout, so the call
  would run with nobody listening.
- **Treating identical calls as repeats without a key.** Sending the same message twice can be meant.
- **Retrying a lost write in the gateway.** Only the upstream knows whether it ran.

## Consequences

- A waiting call holds its request open for up to 25 seconds longer.
- Directly listed tools have the upstream's own schema, so a call through them takes no key; the agent uses
  `mcp_call_tool` for a write it may have to repeat. Batches, workflows and Code Mode do not take keys yet.
- A key is per client: an agent that signs in again under a new client id starts afresh.

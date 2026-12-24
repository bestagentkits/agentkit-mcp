# Handoff: AgentKit Swarm (#246)

State on 2026-12-24, 10:40 UTC. The issues own the acceptance criteria and GitHub owns the live state, so
check both before you rely on this page. The [plan](plan.md) records order and ownership.

## Where it stands

- `dev` is at `f4c844c`. Everything before the open pull request below is merged.
- First milestone reached: one request from a chat app became one draft pull request on staging.
- A run with three issues also worked: three drafts in 4 min 46 s for 0.041 USD, with a closing review.
  Evidence: [#246](https://github.com/bestagentkits/agentkit-mcp/issues/246#issuecomment-8028677340) and
  [#250](https://github.com/bestagentkits/agentkit-mcp/issues/250#issuecomment-8028677664).
- None of the 16 sub-issues is closed. #247 is `done` and waits for `main`. #261 and #262 are not started.
- Swarm is off in production. On staging only the owner can use it.

Not shown on real infrastructure yet: recovery after a killed container during a run, a run overnight, ten
issues in one run, and a deployment while an agent works.

## Open pull request

[#357](https://github.com/bestagentkits/agentkit-mcp/pull/357) fixes the three findings of
[#356](https://github.com/bestagentkits/agentkit-mcp/issues/356): the final cost came late, drafts described
steps of the system as gaps, and commits were named "Changes for issue #2".

| Check                                             | Result                                                                  |
| ------------------------------------------------- | ----------------------------------------------------------------------- |
| Independent reviews                               | Approved. The four minor points of the last review are fixed since then |
| `swarm-github`                                    | 124 delivery and policy tests pass after the last change; 145 before it |
| `core` 4853 and `swarm-runtime` 369               | Passed before the commit, with the same code in these packages          |
| Lint                                              | Passes                                                                  |
| `pnpm test:changed`                               | **Not finished.** It was stopped on request while `core` was running    |
| CI `checks`                                       | Was still running at the time of writing                                |
| Whether a real model follows the new instructions | Not shown. The next staging run has to show it                          |

## Next steps, in this order

1. Finish #357: read CI and comments, run `pnpm test:changed`, post the review evidence on the pull request,
   mark it ready and merge it. Then label #356 `done`.
2. Deploy to staging. CI deploys the gateway after the push to `dev`. Deploy the GitHub, sandbox and runtime
   Workers by hand with `pnpm deploy:swarm:staging`. Check first that no `dev` run is in progress and that no
   staging run is active.
3. Wait until [#255](https://github.com/bestagentkits/agentkit-mcp/issues/255) says that the counted benchmark
   series ended. It uses the same model account. Post there before and after every staging run.
4. Test recovery: kill the container while an agent works on a longer issue. Prepare the watcher first,
   because agents finish small issues within minutes.
5. Run the MVP scenario: ten issues from one request, one shared limit of 20 USD, computer off, review from a
   phone the next morning. A run of 20 USD needs the whole daily allowance of the owner, so use a UTC day
   without another run, or a slightly smaller limit.
6. After the MVP: live terminal output in gateway and console, Live Preview (ADR 0069), #310, then the G3 and
   G4 work.

## Decisions that stay valid

- Order of work: MVP first, then the rest. No acceptance criterion is dropped
  ([#246](https://github.com/bestagentkits/agentkit-mcp/issues/246#issuecomment-8021247370)).
- Supervised staging runs may cost 25 USD in total, and about 0.07 USD is spent. The system does not enforce
  this total, so set a limit for each run and add up what was spent.
- The benchmark (up to 40 USD) belongs to another session, with `apps/swarm-runtime/test/benchmark/`,
  `apps/swarm-sandbox/test/docker/stack.ts`, `docs/swarm-benchmark.md` and `test/swarm-benchmark/`. An AI
  grades it, and every result must say so
  ([#255](https://github.com/bestagentkits/agentkit-mcp/issues/255#issuecomment-8021247058)).
- Spending limits and approvals: [#287](https://github.com/bestagentkits/agentkit-mcp/issues/287#issuecomment-7985922393).
- Production and live payments need the explicit approval of the owner.

## Traps

- An older `dev` run that is still in progress overwrites a gateway deployed by hand.
- Do not deploy the runtime or the sandbox during a run. Objects that are active keep their old code for up to
  8 hours, so a new version must also work with those.
- `pnpm test:changed` stops at the first package that fails. Read the number of tests: a wrong filter runs
  nothing and still exits with 0.
- Many log lines about aborted Durable Objects in the tests of `swarm-runtime` are expected.
- In the benchmark pilot the model provider refused 34 calls with "too many requests" with three agents.
  Expect the same with ten issues.
- Next free numbers at the time of writing: ADR 0070 and migration 0076. Check open branches first.

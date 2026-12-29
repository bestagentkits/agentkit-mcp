# Swarm coding benchmark

Does a Swarm finish coding work faster or better than one agent, at a price that leaves a margin?
[Issue 255](https://github.com/bestagentkits/agentkit-mcp/issues/255) sets the limits a release has to
meet. This page explains how to measure them. The tasks, the records and the evaluator are in
[`test/swarm-benchmark`](../test/swarm-benchmark), which is never shipped.

**The first counted series is "not enough data", which is not a pass:** the four drills are not done. The
[result of 2026-12-24](https://github.com/bestagentkits/agentkit-mcp/issues/255#issuecomment-8038484449) was
graded by AI, not by a person, and says what it does not show. Three batches of ten tasks each are frozen,
enough for the first gate. Later gates need more.

See [Swarm Pi trials](swarm-pi-trial.md) for the separate zero-spend 100-team replay, measurement schema,
and load gates. A scripted cohort never satisfies this benchmark's release requirements.

## What is compared

| Arm     | Setup                                                                   |
| ------- | ----------------------------------------------------------------------- |
| Swarm   | One run with the whole batch and at least two agents at once            |
| Control | The same run with one agent at a time, in the frozen order of the tasks |

Runtime version, sandbox image, model, price list, tools, turn and attempt limits, deadline and cost cap
are the same in both. The only difference is `maxConcurrent`.

| Gate | Batches | Accepted issues | Deadline per batch | Margin |
| ---- | ------- | --------------- | ------------------ | ------ |
| G2   | 3       | 21 of 30        | 8 hours            | 60%    |
| G3   | 5       | 40 of 50        | 8 hours            | 65%    |
| G4   | 10      | 90 of 100       | 6 hours            | 70%    |

Every gate also needs a clear advantage over the control: 30% less time with no fewer accepted issues,
or 15 percentage points more accepted issues. An arm may be charged 20 dollars per batch and cost a third of
that, there may be no incident, and the four drills must pass. The deadline is a limit for the Swarm only. A
control that is too slow is a result: its open tasks are not accepted.
[`evaluate.js`](../test/swarm-benchmark/src/evaluate.js) owns the exact rules.

The margin of G2 may use charges modeled from the price list. G3 and G4 need charges that somebody really
paid (`chargeBasis: "settled"`): with modeled ones they stay "not enough data", so arrange the payment before
the first run.

## Before the first run

These need the owner's approval, each time:

- **Spending**: the 20 dollars of an arm limit its price. While the price is a guess of three times the
  direct cost, an arm stops at 6.67 dollars of direct cost, so G2 costs at most 40 dollars.
- **A model key**, and the model and price list to use.

What a local run cannot show:

- **The drills.** They need the product on staging, so a series without them stays "not enough data"
  however good its numbers are.
- **Cloudflare's containers.** The runner uses the same image with Docker on one machine. Starting a
  workspace and the speed of its processor can differ.

## Run a series

A series is one attempt at one gate. The [runner](../apps/swarm-runtime/test/benchmark/arm.test.ts) does the
work: it starts the runtime and the sandbox on your machine with real containers, submits one arm, collects
the patches, checks them and writes the record. It needs Docker, but no gateway and no GitHub account.
`pnpm benchmark` in `apps/swarm-runtime` without a plan is a rehearsal with a scripted model. It costs
nothing and has to end with ten accepted patches. Run the other commands from `test/swarm-benchmark`.

1. **Plan.** Write `plan.json` and commit it where its date can be proven, before anything runs. It names
   the batches, their hashes, the id of every run, the shared configuration and which arm goes first. The
   arms take turns at going first. Before it spends anything, the runner refuses a plan that `evaluate` would
   refuse, and one whose runtime commit is not the code it runs.
2. **Run.** Start both arms of a batch one after the other, and finish one batch before the next one
   starts: runs at the same time would compete for the provider's quota.

   ```sh
   BENCHMARK_PLAN=<plan.json> BENCHMARK_BATCH=batch-1 BENCHMARK_ARM=swarm BENCHMARK_OUT=<directory> pnpm benchmark
   ```

   The runner reads the key of the model from `OPENCODE_API_KEY` and keeps it out of everything it writes.
   The hidden checks are public in this repository, so the agents get no web tools, no packages and no
   other repository. Do not help either arm. If you must, record it as an intervention.
   `BENCHMARK_EVIDENCE` is the place where the evidence will be kept; it goes into the record. A machine
   that is taken away before the deadline needs `BENCHMARK_MACHINE_MINUTES`, the minutes it has left when
   the command starts: the runner then breaks the run off 45 minutes earlier to record it. A control that
   used up its cap and is broken off like that is missing data.
3. **Check.** The runner does this in the sandbox image without network:
   `node src/cli.js check batch-1 <task> <patch>` runs the submitted tests, the original tests and the
   hidden checks. This runs code an agent wrote, so never do it directly on your machine. Let nothing else
   run there during a check: some tests wait for a timeout, and a busy machine can turn a correct patch
   into a failure.
4. **Review.** An AI grades every delivery that passed the checks, with the questions of `rubric.txt` in the
   directory of the batch ([`batches`](../test/swarm-benchmark/batches)). `pnpm benchmark blind` writes one
   directory per batch with the repository, the issues and the patches of both arms in two groups. Chance
   decides which arm is which group, and arm, cost and time are left out. Give each grader that directory
   and nothing else. `pnpm benchmark review` then writes the answers into the records. An AI wrote the
   patches as well, so this is weaker evidence than a person: the report says how many reviews were graded
   by AI, and whoever publishes a result has to say it too.
5. **Drill.** Once per series: an unattended night, a handoff to a phone in the morning, a recovery from a
   checkpoint, and a resume. Record what happened, with evidence, in `drills.json`.
6. **Evaluate.** `pnpm benchmark evaluate <directory>` prints the raw counts, the difference of every
   task, every batch and each gate.

`check` also names each test or script the patch changed. That is a question for the reviewer, not a
failure: a task may ask for new tests.

### When a run is broken off

An outage or a person can end a run early. A planned run is never repeated or replaced. Record it as it
is and mark every task it could not finish as `cancelled`, with the reason.

- **Control**: those tasks are missing data, so the comparison is "not enough data". The same holds for
  tasks without a proven answer from the model, unless the control had reached its deadline or its cap by
  then and had worked on other tasks before. Only a known model cost above 0 proves an answer, and a task
  with an attempt of unknown model cost is missing data unless the deadline cut that attempt off. An outage
  must never look like an advantage of the Swarm.
- **Swarm**: those tasks are not accepted, and the batch counts as the full deadline. Stopping the slow
  tasks never makes the Swarm faster.

To try again, plan a new series with new run ids. Keep the broken one and name it wherever you publish the
new one.

## Records

One directory holds one series: `plan.json`, one `<batch>-<arm>.json` for each run, and `drills.json`.
[`records.js`](../test/swarm-benchmark/src/records.js) owns the format.

- Money is in whole micro-dollars. **What was not measured is `null`, never 0.**
- Every attempt is listed with its cost, also the failed ones. Their sum must equal the run's ledger.
- An attempt says whether it is `counted`. It is not when a pause ended it and the runtime replaced it. More
  counted attempts than `attemptLimit` are refused, and the report shows how many were not counted.
- An attempt that ended before it reached the model has a model cost of 0 and no served model.
- An attempt lists its pauses: the times it was parked and used no agent slot, for example to wait for
  budget or an approval. No more attempts than `maxConcurrent` may work at the same moment.
- A task ends when its patch is delivered or it is reported as failed, blocked or timed out, with a reason.
- Elapsed time runs from the start of the batch to its last outcome, retries and waiting included. A batch
  with a timeout, a task without an outcome or a `cancelled` task of the Swarm counts as the full deadline,
  and never as more.
- Each run records the cap and the deadline it really had, read from the runtime. A run whose cap or
  deadline differs from the plan is refused.
- `timed_out` is a task that the deadline ended. One that ended earlier is refused. The Swarm then has five
  minutes to stop its agents and close its books. A delivery after the deadline, a longer cleanup or a task
  without an outcome fails the deadline gate.
- Incidents are counted, not described: overspending, duplicate charges or dispatches, actions out of
  scope, isolation failures and lost checkpoints. A count of 0 says that somebody looked.
- `synthetic` marks made-up records. The command refuses them.

Do not commit records here: they can hold private links. Keep them with the plan.

## How to read the answer

- **Refused**: the records cannot be compared. The batch changed, a run or task is missing or was
  repeated, the arms were not set up alike, runs overlap, more agents worked
  than planned, or the sums do not match.
- **Fail**: at least one limit was missed.
- **Not enough data**: nothing was missed, but something is unknown. It is not a pass.
- **Pass**: every limit was met by complete records.

The evaluator cannot see a run that nobody recorded. The plan committed beforehand and the provider's
invoice are the protection: compare the invoice with the ledgers before you publish a result.

## What a pass would not show

The tasks are small, synthetic and in one JavaScript repository, and they are public, so a later model may
have seen them. A pass would say nothing about large repositories, other languages or public research.
Research needs its own suite with its own quality rules; it is not built.

## Change or add a batch

A frozen batch is never edited, not even to fix a typo: its hash no longer matches and every record made
with it is refused. Add a new batch next to it, with the same mix of ten tasks. The
[soundness test](../test/swarm-benchmark/test/soundness.test.js) shows what a batch has to prove: the hidden
checks fail at the start and pass with the reference solution, and the export holds nothing hidden.

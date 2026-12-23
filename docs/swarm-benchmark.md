# Swarm coding benchmark

Does a Swarm finish coding work faster or better than one agent, at a price that leaves a margin?
[Issue 255](https://github.com/bestagentkits/agentkit-mcp/issues/255) sets the limits a release has to
meet. This page explains how to measure them. The tasks, the records and the evaluator are in
[`test/swarm-benchmark`](../test/swarm-benchmark), which is never shipped.

**Nothing has been measured. No arm has run, so there is no result and no claim to make.** Two
batches of ten tasks are frozen, `batch-1` and `batch-3`. The first gate needs three, so no gate can pass
before another one exists.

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
or 15 percentage points more accepted issues. Each arm may cost 20 dollars per batch, there may be no
incident, and the four drills must pass. The deadline is a limit for the Swarm only. A control that is too
slow is a result: its open tasks are not accepted. [`evaluate.js`](../test/swarm-benchmark/src/evaluate.js) owns
the exact rules.

The margin of G2 may use charges modeled from the price list. G3 and G4 need charges that somebody really
paid (`chargeBasis: "settled"`): with modeled ones they stay "not enough data", so arrange the payment before
the first run.

## Before the first run

These need the owner's approval, each time:

- **Spending**: up to 20 dollars per arm and batch, so up to 120 dollars for G2.
- **A model key**, and the model and price list to use.
- **The target repository**: a new private one that holds only the exported fixture.
- **A deployment** of the runtime and the sandbox to staging, if they are not there yet.

Four things in the product stand in the way today:

- The gateway's presets start one agent at a time and end a run after two hours
  ([`limits.ts`](../packages/core/src/swarm/limits.ts)). Either they are raised for the benchmark, or an
  operator submits the run to the runtime directly, within its contract.
- The runtime does not hand files to the gateway yet, so the operator has to collect each patch another
  way, for example from its draft pull request.
- The time of a sandbox is not counted yet. Without it the cost cap and the margin stay "not enough data".
- The model adapter and the sandbox have not been tried live on Cloudflare.

## Run a series

A series is one attempt at one gate. Run the commands from `test/swarm-benchmark`.

1. **Export.** `pnpm benchmark export batch-1 <new directory>` writes the starting repository and the
   issues. Push that repository to the private target and open the issues with the exact text. The hidden
   checks are public in this repository, so give the agents no web tools and no other repository, and
   leave out `sandbox.packages`; the fixture has no dependencies.
2. **Plan.** Write `plan.json` and commit it where its date can be proven, before anything runs. It names
   the batches, their hashes, the id of every run, the shared configuration and which arm goes first. The
   arms take turns at going first.
3. **Run.** Start both arms of a batch from the same commit, one after the other, each with a fresh
   repository, workspace and history. Finish one batch before the next one starts: runs at the same time
   would compete for the provider's quota. Do not help either arm. If you must, record it as an
   intervention. Let a run go on until every task has an outcome or the deadline ends it, also when its
   cap is used up.
4. **Check.** `node src/cli.js check batch-1 <task> <patch>` runs the submitted tests, the original tests
   and the hidden checks. This runs code an agent wrote: do it in the sandbox image without network, never
   directly on your machine. The commands `verify`, `export` and `check` need only Node and Git.
   Let nothing else run on that machine during a check: some checks and submitted tests wait for a timeout,
   and a busy machine can turn a correct patch into a failure.
5. **Review.** A person, not an agent, answers the questions of the `rubric.txt` of the batch under review
   for every delivery. Each [batch](../test/swarm-benchmark/batches) has its own, because its issues leave
   different things open. Mix the pull requests of both arms and hide which is which where possible. The
   best reviewer did not run the benchmark. Record the time a review takes; it is not part of the elapsed
   time.
6. **Drill.** Once per series: an unattended night, a handoff to a phone in the morning, a recovery from a
   checkpoint, and a resume. Record what happened, with evidence, in `drills.json`.
7. **Evaluate.** `pnpm benchmark evaluate <directory>` prints the raw counts, the difference of every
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

# Planning a run

## Goal

- `goal`: the outcome in one or two sentences, as the person would say it. They read it in the console.
- `instructions`: only when the agent needs more, such as sources, format, language, or what to leave out. Left out, it is the goal.
- Name the language of the result, and how to tell that it is done.
- The agent cannot see this chat or ask questions. Put in every fact it needs, and no secrets.
- `files`: only when the agent needs the person's own files. See [files.md](files.md#attach-files).
- `privacy`: leave it out, unless the person wants the content deleted soon after the run. When they only say that the work is confidential, [explain both choices and ask](files.md#private-runs). `private` can be [refused](recovery.md#refusals).

For several issues or research tasks, see [several-issues.md](several-issues.md). Do not add a dependency only so that tasks can talk. Other separate work: ask which comes first, and start the next one after it ends.

## Research

`profile` `research` is the preset. It takes no `repository`. It can read attached files and, where available, search and read public web pages. With [connected tools](skills-and-tools.md#connected-tools) it can read the private data those tools return and has no web tools.

Without connected tools, `swarm_preview` says who receives the search terms and what a search costs, or that the web is not available here: tell the person before you start, and do not promise sources then. A finished web research run has report.md (findings with source ids, contradictions, missing evidence) and sources.json among its [files](files.md#fetch-files). Hand over what the report marks as unsupported or missing, too. A source id shows where to look; nobody checked that the page says it.

```json
{
  "name": "swarm_start",
  "arguments": {
    "idempotencyKey": "compare-email-tools",
    "goal": "Compare three email tools for a small shop: price, limits and Vietnamese support. Answer in Vietnamese with links to the sources."
  }
}
```

## Coding

`profile` `coding` works on one GitHub repository in a sandbox. It can read code, run commands and usually install packages. With [connected reads](skills-and-tools.md#connected-tools), the agent edits and tests offline, without package downloads, live previews or draft pull requests. The change comes as a patch file, which you can [fetch](files.md#fetch-files) if the gateway stores files.

When `terms.capabilities` in `swarm_preview` includes `repo.publish_draft`, a successful run can also open one draft pull request, or one for each issue. The person agreed to that when they connected GitHub, so do not ask again. Say it when you start the run: everyone who can read the repository sees the change, the title of the issue (without an issue the start of the goal) and the agent's summary, checks, open points and cost. It is never merged. Without that entry there is only the patch. If the person expects a pull request, ask whether a patch is enough before starting.

Look at the input of `swarm_preview`: gateways take `repository` in one of two forms.

**By name.** When `repository` has no `repositoryId`, send only what the person told you. The gateway finds the rest, and the person must be able to push there:

- `repository`: owner and name
- `issue`: the number of an open issue, if there is one; for several, [`issues`](several-issues.md#ask-for-it)
- `baseBranch`: only when it is not the default branch

```json
{
  "name": "swarm_preview",
  "arguments": {
    "goal": "Find out why the date picker shows the wrong day and propose a tested fix.",
    "profile": "coding",
    "repository": { "repository": "example/shop", "issue": 42 }
  }
}
```

If the answer is `github_not_connected`, give the person the link in it. They connect GitHub once, come back, and you repeat the same call. Connecting also allows draft pull requests. You cannot connect it for them. When they disconnect it, coding runs that still work end.

**With exact values.** When `repositoryId` is required, look the values up with a GitHub tool; never guess or make one up:

- `repositoryId`: the numeric id of the repository
- `repository`: owner and name
- `issue`: the issue number, or null
- `baseBranch`: usually the default branch
- `baseSha`: the full commit id at the tip of that branch

Without a tool that can read GitHub, say that this app needs a GitHub connection first. Do not ask a non-technical person for ids.

```json
{
  "name": "swarm_preview",
  "arguments": {
    "goal": "Find out why the date picker shows the wrong day and propose a tested fix.",
    "profile": "coding",
    "repository": {
      "provider": "github",
      "repositoryId": 123456,
      "repository": "example/shop",
      "issue": 42,
      "baseBranch": "main",
      "baseSha": "0123456789abcdef0123456789abcdef01234567"
    }
  }
}
```

## Preview

`swarm_preview` starts nothing and spends nothing. `terms` is what the run would get, `approvalRequired` tells whether a person is asked first, and `dataHandling` says who sees the content and when it is deleted. Send the same work to `swarm_start`.

`blockedBy` tells why a start would be refused now. For a repository, the last two can come as a refusal with the same code instead:

- `runtime_unavailable` means the runtime could not confirm a configured model. Stop here. No run or reservation was created. With no provider connected, the person connects one in the console under Swarm, Model providers. Otherwise ask the operator.
- `run_limit`: another run is still working. Say which one, from `swarm_status`. Offer to wait or to cancel it, say that [cancelling a private run deletes everything](deletion.md#cancel-a-run), attached files included, and let the person choose. If it is not in your list, it was started from another app or sign-in, and you can neither follow nor cancel it: the person does that there or in the console, or waits. A staging team can have up to 12 hours, so check the deadline. Otherwise the wait is normally at most 2 hours, or 8 with several issues or research tasks. A cancel can take some minutes to end the block. If it still blocks after that time, or 30 minutes after a cancel, whoever runs the gateway has to check the Swarm service.
- `emergency_stopped`: the owner stopped Swarm, or all their agents. Only they can allow new runs, in the console.
- `app_stopped`: the person stopped this app. Only they can allow it again, on the Swarm page of the console.

## Limits

These are the defaults. Check the quote for the actual limits. A staging gateway can allow two runs per person, four attempts per assignment including the first, and up to 12 hours for a team. A single task still has two hours. A retry shares the original budget and never renews a tool grant.

| Limit | Value |
| --- | --- |
| Runs working at the same time | 1 |
| Agents working at the same time in a run | 1 |
| The same with several issues or tasks | 3 |
| Issues or tasks in one request, at most, where the gateway allows it | 10 |
| Tries after a lost agent, the first included | 2 |
| Working time of a run | 2 hours |
| The same with several issues or tasks | 8 hours |
| Step-by-step events readable after that, at most | 24 hours |
| Amount a person is asked for when you name none, at most | 5 USD |
| Time to approve, and again to start | 30 minutes |
| Requests waiting for approval from this app | 5 |
| Goal | 8,000 characters |
| Instructions | 16,000 characters |
| Steering text | 4,000 characters |
| Files attached to a run | 10 |
| One attached file | 2 MiB |
| All attached files together | 8 MiB |
| Skills in one run | 3 |
| Connected tools in one run | 10 |
| Files a run hands over, or 10 for each agent when that is more | 40 |
| One file it hands over | 10 MiB |
| All of those together | 50 MiB |

How long results and files stay is not a fixed limit: [the operator sets it](files.md#how-long-it-stays).

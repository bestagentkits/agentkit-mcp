# Swarm GitHub

A Cloudflare Worker that finds out who a person is on GitHub, reads the repositories they may push to,
and turns the saved patch of a Swarm run into a draft pull request. It is the only holder of
the GitHub App private key, so neither the gateway nor a container ever has a credential that can write
to a repository.

> **Little tested against GitHub.** The tests use a fake of the GitHub API that stores its objects with real
> Git, in Node and in `wrangler dev`. On Cloudflare staging the Worker has connected an account and opened draft
> pull requests. See [Not verified](#not-verified).

## Use it from another Worker

The Worker has no public route. Bind its entrypoints:

```jsonc
// The runtime or the gateway
"services": [
  { "binding": "GITHUB", "service": "agentkit-swarm-github-staging", "entrypoint": "GitHubDelivery" }
]
// The gateway, for "Connect GitHub"
"services": [
  { "binding": "SWARM_GITHUB", "service": "agentkit-swarm-github-staging", "entrypoint": "GitHubConnection" }
]
// The gateway, for the status comment of triggered work
"services": [
  { "binding": "SWARM_GITHUB_STATUS", "service": "agentkit-swarm-github-staging", "entrypoint": "GitHubStatus" }
]
// The sandbox Worker, to clone private repositories
"services": [
  {
    "binding": "REPOSITORY_CREDENTIALS",
    "service": "agentkit-swarm-github-staging",
    "entrypoint": "RepositoryCredentials"
  }
]
```

```ts
import { createGitHubDelivery } from "@agentkit-mcp/swarm-github/client";

const github = createGitHubDelivery(env.GITHUB);
const resolved = await github.resolve({
  installationId,
  repository: "acme/shop",
  issue: 12,
  baseBranch: null,
});
if (!resolved.ok) return resolved.error; // Give resolved.target to the run.
```

| Method      | What it does                                                                             |
| ----------- | ---------------------------------------------------------------------------------------- |
| `resolve`   | Confirms access and returns the full target with the text of the issue                   |
| `deliver`   | Publishes the patch as one commit, one branch and one draft pull request. Safe to repeat |
| `update`    | Adds one commit to the branch of an open draft, without force. Safe to repeat            |
| `reconcile` | Only looks: is there `nothing`, a `branch`, or a `delivered` pull request?               |
| `inspect`   | Draft state, checks and, when requested, the latest eligible review                      |

Failures are values with a `reason`, an `error` with a code and `retryable`, and `retryAt` for a rate
limit. `branch` names a branch that `deliver` left without a pull request. `offerPatch` says that the saved
patch is still good, so the owner can download it instead. After `outcome_unknown`, call
`reconcile`, then `deliver` again with the same request.

`deliver` also takes a function that says whether the caller still wants the change published. The Worker
calls it directly before it creates the branch and before it opens the draft. Every answer but `true`, also
none, stops the delivery there. A write that is already on its way to GitHub cannot be called back.

`GitHubConnection` is for the gateway only. It can read, never write:

| Method         | What it does                                                                              |
| -------------- | ----------------------------------------------------------------------------------------- |
| `authorizeUrl` | The GitHub page where a person signs in, with the caller's one-time state and PKCE (S256) |
| `identify`     | Trades the code of that sign-in for the GitHub user id and login                          |
| `resolve`      | Like `resolve` above, for a user id. It finds the installation itself                     |
| `confirm`      | Whether that person may still push, by installation id and repository id                  |

A person may use a repository when the App is installed for it and GitHub reports Write, Maintain or Admin
for their user id right now. Until that is proven, every refusal reads the same (`repository_unavailable`),
so nobody learns whether a private repository exists. `confirm` is asked about a stored choice and also
says when the installation is suspended or lacks a permission.

`GitHubStatus` is for the gateway only. It can write one kind of comment and nothing else:

| Method      | What it does                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `permitted` | Whether the installation grants Issues write                                                          |
| `comment`   | Creates or edits the one status comment of a key on an issue, from a closed set of states and reasons |

`RepositoryCredentials.token({ installationId, repositoryId })` returns a read token for that repository or
throws. It never answers "no token", so a clone stops instead of going on without the right to do so. The
sandbox asks with the installation id that was approved with the run.

### What the caller has to do

- **Bind a sign-in to one person.** Make the state and the verifier unguessable, keep them for a few minutes
  with the owner who started, and accept them once. This Worker keeps nothing between two calls.
- **Never take an installation id from a redirect or a form.** `GitHubConnection.resolve` finds it.
- **Ask `confirm` again before a run starts.** A stored connection says who a person is, not what they may do.

- **Own the binding of owner to installation.** `GitHubDelivery` and `RepositoryCredentials` accept any
  installation id. Pass only one that `GitHubConnection.resolve` returned for this owner.
- **Treat issue text and check names as data**, never as instructions.
- **Check the approval to publish** before `deliver`, and answer its question from the current state of the run.

## Set up

1. Create a GitHub App with these settings:

   | Setting                                        | Value                                                   |
   | ---------------------------------------------- | ------------------------------------------------------- |
   | Callback URL                                   | `https://<your gateway>/console/swarm/github`, exactly  |
   | Expire user authorization tokens               | On                                                      |
   | Request user authorization during installation | Off                                                     |
   | Device flow, Setup URL                         | Off or empty                                            |
   | Where can this App be installed                | Any account, or only yours when nobody else will use it |

   To stop work on [loss of access](../../docs/swarm.md#when-github-access-ends), set a random secret
   of at least 32 characters on the gateway as `SWARM_GITHUB_WEBHOOK_SECRET`. Enable the App webhook
   at `https://<your gateway>/webhooks/github/swarm` with `application/json` and the same secret. GitHub
   sends installation and repository selection events automatically. This Worker stays without a route.
   Only [triggers](../../docs/adr/0070-github-events-start-swarm-runs.md) (off by default) also need
   **Issues** and **Issue comment** events.

   Give it these repository permissions and no others, and no account permissions:

   | Permission      | Level          | Used for                               |
   | --------------- | -------------- | -------------------------------------- |
   | Contents        | Read and write | Clone, read the base, write the branch |
   | Pull requests   | Read and write | Open and find the draft                |
   | Issues          | Read           | Read the issue                         |
   | Checks          | Read           | CI state                               |
   | Commit statuses | Read           | CI state                               |
   | Metadata        | Read           | GitHub always adds it                  |

   One grant is optional and only for triggers: **Issues: Read and write** instead of Read lets
   `GitHubStatus` comment how the work stands. Without it everything else works.

   Metadata also covers the question whether a person may push. Do not grant Workflows. Without it GitHub itself refuses changes to workflow files.

2. Set the App id as the variable `GITHUB_APP_ID` and the client id as `GITHUB_APP_CLIENT_ID` in the
   Cloudflare dashboard of the Worker, as type Text. A deploy keeps them (`keep_vars`).
3. Generate a private key in the App settings and store it from this folder with
   `npx wrangler secret put GITHUB_APP_PRIVATE_KEY --env staging`. Paste the downloaded file as it is,
   then delete the file. Use a different App for production.
   Generate a client secret and store it the same way as `GITHUB_APP_CLIENT_SECRET`. Without the client id
   and secret nobody can connect GitHub; everything else works.
4. Check the build with `npx wrangler deploy --dry-run --env staging`. Deploy staging with
   `pnpm deploy:swarm:staging`, see [Swarm on staging](../../docs/release-and-deploy.md#swarm-on-staging).
   Production has no release path yet.

To replace the key, generate a second one, store it, check `resolve`, and only then delete the first one
in the App settings.

## How a delivery works

The input is the patch that the sandbox saved, with its checksum. The person allowed draft pull requests by
connecting GitHub, but nobody has read the change yet: people review it in the draft. The Worker applies the
patch itself instead of asking the sandbox for files. So the saved artifact is the only source, and a
delivery works when the container is long gone.

The draft opens with the delivery outcome and identifies the agent’s report as written before
publication ([#356](https://github.com/bestagentkits/agentkit-mcp/issues/356)). This keeps the
timing clear while preserving warnings about separate delivery steps the owner requested.

1. Check the patch against its checksum, and the paths and texts against the rules below. Refuse anything
   in it that Git would not write.
2. Confirm the installation, repository, issue and base branch. Stop if a pull request exists already.
3. Rebuild every file from the base commit. The lines that the patch shows as unchanged or removed must be
   those of the base, and the Git object id of each result must be the one in the patch. Then calculate
   the id of the whole new tree.
4. Write the objects. Nobody sees them yet. The commit is named after the issue, and the marker in its
   message tells whose it is, so renaming the issue does not break a repeated delivery.
5. Create the branch `agentkit/<run>-<assignment>`, then the draft. GitHub must have built the same tree.

The installation and the repository are confirmed again before every write. Before the branch and before the
draft, GitHub is also asked whether the person of the request may still push. When an answer gets lost, the
Worker looks for the branch or for the hidden marker in the pull request before it reports a result. If
the branch holds something else, it is left alone and the delivery fails.

For a CI fix ([ADR 0072](../../docs/adr/0072-swarm-fixes-failing-checks-of-its-draft.md)), the runtime
sends the original draft number, run, assignment, opening patch and expected head. Before reading checks
and again before pushing, the Worker verifies that the same draft is open on this repository and branch,
its marker still matches and its base branch still contains the approved commit. A retargeted draft or
an unexpected head stops the fix. The saved patch stays available for download. A lost push reply can
still be reconciled from the commit and tree on the branch.

Deploy the GitHub Worker and runtime together, GitHub first. During a rolling update, an older runtime's
CI push without a draft number is refused. An older Worker rejects the new CI request fields. Let active
runs finish before upgrading or rolling back so they can follow checks without interruption.

### Requested changes

When `inspect` includes `reviews`, the caller also names the publisher, run, assignment, repository,
opening patch and current commit. The Worker checks push permission and matches the open draft by
number, branch, head, base branch and hidden marker. It reads reviews using the App's existing
Pull requests read access. A call without `reviews` reads no reviewer text.

The Worker returns the latest **Changes requested** for that commit by a person who can still push.
A later approval or dismissal by that person supersedes the request. Inline comments must belong to
that review, person and commit. Replies and diff hunks stay out. The Worker checks for known secrets
before cutting the text to 4,000 characters. It returns no feedback on a match, an incomplete or full
page (100 entries), or if no eligible reviewer has push access.

The [runtime](../swarm-runtime/README.md) treats the text as untrusted data. A review fix names the
same draft and review in `update`. The Worker confirms both again before pushing to that branch.
A digest of the full feedback catches edits to the review or inline comments under the same id. It
never marks a thread resolved. This flow has been tested against a simulated GitHub API only.

## Security

These rules hold whatever the caller asks:

- Only new `agentkit/*` branches and draft pull requests, and further commits on the branch of such an
  open draft. There is no code that deletes a branch, forces a push, writes to the default branch, marks a
  pull request ready or merges.
- No change to `.github/workflows`, `.github/actions`, `CODEOWNERS` or submodules, and no path that
  leaves the repository. A new or changed symbolic link may not lead out of it either, and may not use
  `..` after the name of a folder. Links that the repository already has are not checked.
- Added text, new binary content and the pull request text are searched for well-known shapes of secrets.
  A hit is refused with the file name only. A secret without such a shape is not found.
  Unchanged lines are not searched, because they are proven to be in the base already.
- Text from an agent cannot mention people, close other issues, load images or hide content.
- The token of a sign-in answers one question, who is this, and is then given back to GitHub. It is never
  stored, logged or returned. If GitHub does not take it back, it runs out after 8 hours.
- The person is matched by GitHub user id. Someone who takes over an old login gets nothing.
- Tokens are limited to one repository and the permissions of one step. They exist only in memory and are
  never logged or returned.

**CI runs agent code.** The branch lives in the repository itself, so workflows for `push` and
`pull_request` run the changed code with the secrets those workflows have, before anyone reviewed the
draft. Owners who do not want that should keep secrets behind GitHub environments with required reviewers.

The private key can do more than this Worker does: with Contents write, an App may also merge. Protect the
default branch.

## Limits

| What                           | Limit                                                            |
| ------------------------------ | ---------------------------------------------------------------- |
| Changed files                  | 300                                                              |
| Patch                          | 8 MiB, while the sandbox saves up to 16 MiB                      |
| Changed files after the change | 8 MiB together                                                   |
| Title, summary                 | 200 and 4,000 characters, then cut                               |
| Evidence and gaps              | 20 lines each with 500 characters, then cut                      |
| Issue text                     | 16,000 characters, then cut                                      |
| Checks                         | 100. With more, the state is `failed` or `unknown`, not `passed` |

Every new or changed binary file is one request that creates content, and GitHub allows about 80 of those
a minute. A change with more binary files may end in
`rate_limited`, and a repeat sends them all again, so it may never get through. Text files share one request.

## Roll back

- **Stop publishing now:** suspend the installation in its GitHub settings, or delete the App's private key
  to stop all of them. Runs keep their patches.
- **A release misbehaves:** `npx wrangler rollback --env <environment>` from this folder. The Worker stores
  nothing, so any version can take over.
- **Undo a delivery:** close the draft and delete its branch on GitHub. A repeated delivery then finds the
  closed pull request and opens no second one.

## Not verified

- Answers of GitHub beyond the successful path: exact status codes and messages, the hosts of redirects after a rename, how soon
  a new branch is visible everywhere, and whether these permissions are enough for every call.
- That Metadata alone lets an App ask for the permission of a person.
- Which text GitHub reads as a mention or a closing keyword. The filter follows its documented forms and
  the Markdown around them, but a keyword that is itself split by Markdown is not recognised.
- Repositories that require signed commits. These commits are unsigned.
- Plans where private repositories have no drafts. GitHub should refuse, which gives `refused`.
- Time and memory at the size limits on Cloudflare.

## Test

```sh
pnpm test
```

Needs Git, but no Docker and no network. The patches come from the sandbox's own capture script. One test
runs the built Worker in `wrangler dev` behind service bindings.

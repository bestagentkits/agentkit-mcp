import { holdsSecret, textRange } from '@agentkit-mcp/swarm';
import { answer, checked } from './answer.js';
import { decodeUtf8, hexDigest, toByteString } from './bytes.js';
import { blobSha, changedTree, type TreeEntry } from './git-objects.js';
import type { CallOptions, GitHub, Repository, Scope } from './github.js';
import { applyChange, buildsOnOld, type FileChange, invalid, parsePatch, SYMLINK_MODE, tooLarge } from './patch.js';
import {
  BRANCH_PREFIX,
  branchName,
  checkChange,
  checkSymlink,
  commitMessage,
  isCommitOf,
  marker,
  pullRequestText,
  quoted,
  refuseSecrets,
  titleText,
} from './policy.js';
import {
  type CheckResult,
  DELIVERY_LIMITS,
  type DeliverRequest,
  DeliverRequestSchema,
  Failure,
  type GitHubDeliveryRpc,
  type InspectRequest,
  InspectRequestSchema,
  type MayPublish,
  type PullRequest,
  type ReadPinnedRequest,
  ReadPinnedRequestSchema,
  type ReconcileRequest,
  ReconcileRequestSchema,
  type ResolveRequest,
  ResolveRequestSchema,
  type UpdateRequest,
  UpdateRequestSchema,
} from './protocol.js';
import { latestReview } from './reviews.js';

const AUTHOR = { name: 'AgentKit Swarm', email: 'noreply@agentkit.best' };

/** Implements the delivery entrypoint. It keeps no state: GitHub itself is the record of what was done. */
export class GitHubDelivery implements GitHubDeliveryRpc {
  constructor(private readonly github: GitHub) {}

  readPinned(input: ReadPinnedRequest) {
    return answer(async () => {
      const request = checked(ReadPinnedRequestSchema, input);
      const file = await this.github.readPinned(request);
      if (!request.range) return file;
      const { text, ...page } = textRange(file.text, request.range.offset, request.range.items);
      return { text, page };
    }, false);
  }

  resolve(input: ResolveRequest) {
    return answer(async () => {
      const { installationId, repository, issue, baseBranch } = checked(ResolveRequestSchema, input);
      const access = await Access.open(this.github, installationId, repository);
      const branch = baseBranch ?? access.repository.defaultBranch;
      const baseSha = await access.branchHead(branch);
      if (!baseSha) throw new Failure('base_missing');
      const { id, name } = access.repository;
      return {
        issue: issue === null ? null : await access.openIssue(issue),
        target: {
          provider: 'github' as const,
          repositoryId: id,
          repository: name,
          issue,
          baseBranch: branch,
          baseSha,
        },
      };
    });
  }

  deliver(input: DeliverRequest, mayPublish: MayPublish) {
    return answer(async () => {
      const request = checked(DeliverRequestSchema, input);
      const { target, installationId, patch } = request;
      const changes = await checkedChanges(patch, request.patchSha256);
      const text = pullRequestText(request);
      const branch = branchName(request);

      const access = await Access.open(this.github, installationId, target.repositoryId);
      const existing = await access.findPullRequest(branch, request);
      if (existing) return { pullRequest: existing, created: false };
      // People recognise their issue by its own title. What the caller sends may be a whole instruction.
      if (target.issue !== null) text.title = titleText((await access.openIssue(target.issue)).title);
      await access.checkBase(target.baseBranch, target.baseSha);

      const confirmed = () => access.confirmPublishing(request.userId, mayPublish);
      const base = await access.read(`/git/commits/${target.baseSha}`, { 404: 'base_moved' });
      const plan = await planTree(access, base.tree.sha, changes);
      const expected = { parent: target.baseSha, message: commitMessage(text.title, request) };
      if (!(await access.branchHead(branch))) {
        const commit = await writeCommit(access, base, plan, expected);
        await access.createBranch(branch, commit, confirmed);
      }
      try {
        // Also when this call created it: another delivery or a person may have been faster.
        await access.checkBranch(branch, request, plan.tree);
        return await access.createPullRequest({ ...text, branch, base: target.baseBranch }, request, confirmed);
      } catch (error) {
        if (error instanceof Failure && error.reason !== 'delivery_conflict') error.branch = branch;
        throw error;
      }
    });
  }

  update(input: UpdateRequest, mayPublish: MayPublish) {
    return answer(async () => {
      const request = checked(UpdateRequestSchema, input);
      const { target, installationId, patch, previousHead } = request;
      const changes = await checkedChanges(patch, request.patchSha256);
      // The PR description belongs to the opening patch and may have since been edited by a person.
      // Attach only an allowlisted verdict bound to this commit, never untrusted log or tool text.
      const title = request.review ? 'Address requested changes' : 'Fix failing checks';
      const status =
        /^Verification: (TEST_PASSED|TEST_FAILED|BASELINE_FAILED|NOT_VERIFIED|DEPENDENCY_FAILED|NETWORK_BLOCKED|RUNTIME_MISSING)\. Base ([a-f0-9]{40}), patch ([a-f0-9]{64})\.$/.exec(
          request.evidence[0] ?? '',
        );
      const verified = status && status[2] === target.baseSha && status[3] === request.patchSha256;
      const message = commitMessage(
        verified ? title + '\n\n' + status[0] + ' See the test report on the run.' : title,
        request,
      );
      const branch = branchName(request);

      const access = await Access.open(this.github, installationId, target.repositoryId);
      const original = { ...request, patchSha256: request.openedPatchSha256 };
      const opened = await access.findPullRequest(branch, original);
      if (!opened || opened.number !== (request.review?.pullRequest ?? request.pullRequest))
        throw new Failure('pull_request_missing');
      const head = await access.branchHead(branch);
      if (!head) throw new Failure('pull_request_closed');
      const base = await access.read(`/git/commits/${target.baseSha}`, { 404: 'base_moved' });
      const plan = await planTree(access, base.tree.sha, changes);
      if (head !== previousHead) {
        // Either this very update landed already, or someone else pushed, whose work stays untouched.
        const commit = await access.read(`/git/commits/${head}`);
        const own =
          isOnly(commit, previousHead) && isCommitOf(commit.message, request) && commit.tree.sha === plan.tree;
        if (!own) throw new Failure('delivery_conflict');
        return { headSha: head, changed: true };
      }
      const checkDraft = async () => {
        await access.checkBase(target.baseBranch, target.baseSha);
        const draft = await access.checkDraft(opened.number);
        access.requireDraft(draft, opened.number, previousHead, original);
        if (!request.review) return;
        const current = await access.review(opened.number, previousHead);
        if (current?.id !== request.review.id || current.sha256 !== request.review.sha256) {
          throw new Failure('delivery_conflict', 'The requested review is no longer current or could not be confirmed');
        }
      };
      await access.checkPerson(request.userId);
      await checkDraft();
      const previous = await access.read(`/git/commits/${previousHead}`);
      if (!isCommitOf(previous.message, { ...request, patchSha256: request.previousPatchSha256 })) {
        throw new Failure('delivery_conflict');
      }
      if (previous.tree.sha === plan.tree) return { headSha: previousHead, changed: false };
      const commit = await writeCommit(access, base, plan, { parent: previousHead, message });
      await access.confirmPublishing(request.userId, mayPublish);
      await checkDraft();
      // Base, draft and review checks take several requests. A stop or a revoked grant wins.
      await access.confirmPublishing(request.userId, mayPublish);
      await access.advanceBranch(branch, commit);
      return { headSha: commit, changed: true };
    });
  }

  reconcile(input: ReconcileRequest) {
    return answer(async () => {
      const request = checked(ReconcileRequestSchema, input);
      const access = await Access.open(this.github, request.installationId, request.target.repositoryId);
      const branch = branchName(request);
      const pullRequest = await access.findPullRequest(branch, request);
      if (pullRequest) return { state: 'delivered' as const, pullRequest };
      if (!(await access.branchHead(branch))) return { state: 'nothing' as const, pullRequest: null };
      await access.checkBranch(branch, request);
      return { state: 'branch' as const, pullRequest: null };
    });
  }

  inspect(input: InspectRequest) {
    return answer(async () => {
      const request = checked(InspectRequestSchema, input);
      const { installationId, repositoryId, pullRequest: number, userId, baseSha } = request;
      const access = await Access.open(this.github, installationId, repositoryId);
      if (userId !== undefined) await access.checkPerson(userId);
      const found = await access.read(`/pulls/${number}`, { 404: 'pull_request_missing' });
      const draft = request.reviews ?? request.ci;
      if (draft) {
        access.requireDraft(found, number, draft.headSha, { ...draft, installationId });
        await access.checkBase(draft.target.baseBranch, draft.target.baseSha);
      } else if (found.head?.repo?.id !== repositoryId || !found.head.ref.startsWith(BRANCH_PREFIX)) {
        throw new Failure('pull_request_missing');
      }
      const pullRequest = access.describe(found);
      const review = request.reviews ? await access.review(number, request.reviews.headSha) : undefined;
      const commit = `/commits/${pullRequest.headSha}`;
      const page = `per_page=${DELIVERY_LIMITS.checks}`;
      const [runs, statuses] = await Promise.all([
        access.read(`${commit}/check-runs?${page}`, {}, 'status'),
        access.read(`${commit}/status?${page}`, {}, 'status'),
      ]);
      const all: (CheckResult & { run?: CheckRun })[] = [
        ...runs.check_runs.map((run: CheckRun) => ({
          name: run.name,
          outcome: outcomeOf(run.status === 'completed' ? run.conclusion : 'pending'),
          run,
        })),
        ...statuses.statuses.map((status: { context: string; state: string }) => ({
          name: status.context,
          outcome: outcomeOf(status.state),
        })),
      ].map(({ name, outcome, run }: { name: string; outcome: CheckResult['outcome']; run?: CheckRun }) => ({
        name: String(name),
        outcome,
        ...(run && outcome === 'failed' ? { run } : {}),
      }));
      const isMoot = (run: CheckRun | undefined) => MOOT.includes(run?.conclusion ?? '');
      const mayFix = all.some((check) => check.outcome === 'failed' && !isMoot(check.run));
      const onBase = mayFix && baseSha ? await access.failedOn(baseSha) : new Set<string>();
      const has = (outcome: CheckResult['outcome']) => all.some((check) => check.outcome === outcome);
      const total = runs.total_count + statuses.total_count;
      const ci = has('failed')
        ? 'failed'
        : total > all.length
          ? 'unknown'
          : has('pending')
            ? 'pending'
            : has('passed')
              ? 'passed'
              : 'none';
      // Failures first, so that the cut never hides one.
      const order = ['failed', 'pending', 'passed'];
      all.sort((a, b) => order.indexOf(a.outcome) - order.indexOf(b.outcome));
      let described = 0;
      const checks = await Promise.all(
        all.slice(0, DELIVERY_LIMITS.checks).map(async ({ run, ...found }: CheckResult & { run?: CheckRun }) => {
          const unfixable = found.outcome === 'failed' && (isMoot(run) || onBase.has(found.name));
          // Looked for in the whole name, because a cut could leave half a secret that is not recognised.
          const name = holdsSecret(found.name) ? HIDDEN_NAME : found.name.slice(0, 200);
          const check: CheckResult = { name, outcome: found.outcome, ...(unfixable && { unfixable }) };
          if (!run || unfixable || described >= DESCRIBED_CHECKS) return check;
          described += 1;
          const detail = await access.checkDetail(run);
          return detail ? { ...check, detail } : check;
        }),
      );
      return { pullRequest, ci: ci as typeof ci, checks, ...(review && { review }) };
    }, false);
  }
}

/** Failed checks that are described, and how many notes of each are read. */
const DESCRIBED_CHECKS = 5;
const ANNOTATIONS = 10;
/** Conclusions that say nothing about the change. */
const MOOT = ['cancelled', 'action_required', 'stale'];
const HIDDEN_NAME = 'a check with a hidden name';

interface CheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  output?: { title?: string | null; summary?: string | null; annotations_count?: number };
}

/** The changes of a patch that is the reviewed one and may be published. */
async function checkedChanges(patch: Uint8Array, sha256: string): Promise<FileChange[]> {
  if (patch.byteLength > DELIVERY_LIMITS.patchBytes) throw tooLarge();
  if ((await hexDigest('SHA-256', patch)) !== sha256) throw invalid();
  const changes = parsePatch(patch);
  for (const change of changes) checkChange(change);
  return changes;
}

function isOnly(commit: { parents: { sha: string }[] }, parent: string): boolean {
  return commit.parents.length === 1 && commit.parents[0]?.sha === parent;
}

/** Every request of one delivery to one repository. */
class Access {
  private constructor(
    private readonly github: GitHub,
    private readonly installationId: number,
    public repository: Repository,
  ) {}

  static async open(github: GitHub, installationId: number, repository: number | string): Promise<Access> {
    return new Access(github, installationId, await github.access(installationId, repository));
  }

  /** `on` says what a status means for this path; null returns null. */
  read(path: string, on: CallOptions['on'] = {}, scope: Scope = 'read') {
    return this.request(scope, 'GET', path, { on });
  }

  /** Asks GitHub again whether the grant still stands. Comes before every single write. */
  async confirm(): Promise<void> {
    this.repository = await this.github.access(this.installationId, this.repository.id);
  }

  async checkPerson(userId: number): Promise<void> {
    if (!(await this.github.collaborator(this.installationId, this.repository, userId))) {
      throw new Failure('person_not_allowed');
    }
  }

  /** Only the exact draft, branch and opening patch may trigger or receive an automatic fix. */
  requireDraft(
    pull: {
      number: number;
      state: string;
      merged_at: string | null;
      draft: boolean;
      head: { ref: string; sha: string; repo: { id: number } | null };
      base: { ref: string };
      body: string | null;
    },
    number: number,
    head: string,
    opened: ReconcileRequest,
  ): void {
    if (
      pull.number !== number ||
      pull.state !== 'open' ||
      pull.merged_at ||
      pull.draft !== true ||
      pull.head?.repo?.id !== opened.target.repositoryId ||
      pull.head.ref !== branchName(opened) ||
      pull.head.sha !== head ||
      pull.base?.ref !== opened.target.baseBranch ||
      !pull.body?.includes(`<!-- ${marker(opened)} -->`)
    )
      throw new Failure('pull_request_missing');
  }

  async review(number: number, head: string) {
    return latestReview(
      number,
      head,
      (path) => this.request('read', 'GET', path, { singlePage: true }),
      async (userId) => !!(await this.github.collaborator(this.installationId, this.repository, userId)),
    );
  }

  /**
   * Asks as well whether the person may still push here and whether the caller still wants this. Comes
   * before every write that others can see, because storing the objects of a large change takes minutes.
   */
  async confirmPublishing(userId: number, mayPublish: MayPublish): Promise<void> {
    await this.confirm();
    await this.checkPerson(userId);
    // A caller that cannot be asked any more may have been stopped.
    const wanted = await (async () => mayPublish())().catch(() => false);
    if (wanted !== true) throw new Failure('stopped');
  }

  /** Stores one object, which nobody sees until a branch points at it. */
  async store(path: string, body: object) {
    await this.confirm();
    return this.request('push', 'POST', path, { body });
  }

  request(scope: Scope, method: 'GET' | 'POST' | 'PATCH', path: string, options: CallOptions) {
    const name = this.repository.name.split('/').map(encodeURIComponent).join('/');
    return this.github.call(this.installationId, this.repository.id, scope, method, `/repos/${name}${path}`, options);
  }

  async branchHead(branch: string): Promise<string | null> {
    // 409 is an empty repository.
    const ref = await this.read(`/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, {
      404: null,
      409: null,
    });
    return ref?.object?.sha ?? null;
  }

  async openIssue(number: number) {
    const missing = 'issue_missing' as const;
    const issue = await this.read(`/issues/${number}`, { 301: missing, 404: missing, 410: missing });
    if (issue.pull_request) throw new Failure(missing);
    if (issue.state !== 'open') throw new Failure('issue_closed');
    const body = String(issue.body ?? '');
    return {
      title: String(issue.title).slice(0, DELIVERY_LIMITS.issueChars),
      body: body.slice(0, DELIVERY_LIMITS.issueChars),
      truncated: body.length > DELIVERY_LIMITS.issueChars,
    };
  }

  /** New commits on the base branch are fine. A base that lost our commit would add foreign ones to the change. */
  async checkBase(branch: string, sha: string): Promise<void> {
    const head = await this.branchHead(branch);
    if (!head) throw new Failure('base_missing');
    if (head === sha) return;
    // The second page leaves out the list of files.
    const comparison = await this.read(`/compare/${sha}...${head}?per_page=1&page=2`, { 404: 'base_moved' });
    if (comparison.status !== 'ahead') throw new Failure('base_moved');
  }

  /** Only an open draft takes further commits: once a person took it over, it is theirs. */
  async checkDraft(number: number) {
    const pull = await this.read(`/pulls/${number}`, { 404: 'pull_request_missing' });
    if (pull.state !== 'open' || pull.draft !== true) throw new Failure('pull_request_closed');
    return pull;
  }

  /** Moves the branch forward. Without `force` GitHub refuses when anything else got there first. */
  async advanceBranch(branch: string, sha: string): Promise<void> {
    if (branch === this.repository.defaultBranch) throw new Failure('refused');
    const path = `/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
    try {
      await this.request('push', 'PATCH', path, { body: { sha, force: false } });
    } catch (error) {
      const found = await this.landed(error, async () => ((await this.branchHead(branch)) === sha ? sha : null));
      if (!found) throw error;
    }
  }

  /** What CI said about a failed check. Best effort: without it the name alone is told. */
  async checkDetail({ id, output }: CheckRun): Promise<string | undefined> {
    const said = [output?.title, output?.summary];
    if (id && output?.annotations_count) {
      const found = await this.read(`/check-runs/${id}/annotations?per_page=${ANNOTATIONS}`, {}, 'status').catch(
        () => [],
      );
      for (const note of found) said.push(`${note.path}:${note.start_line} ${note.message}`);
    }
    const text = said.filter(Boolean).join('\n');
    // Before the cut, which could leave half a secret that is not recognised.
    return text && !holdsSecret(text) ? text.slice(0, DELIVERY_LIMITS.itemChars * 4) : undefined;
  }

  /** The names of what fails on a commit, as far as it can be read. */
  async failedOn(sha: string): Promise<Set<string>> {
    const page = `per_page=100`;
    const [runs, statuses] = await Promise.all([
      this.read(`/commits/${sha}/check-runs?${page}`, {}, 'status').catch(() => null),
      this.read(`/commits/${sha}/status?${page}`, {}, 'status').catch(() => null),
    ]);
    const failed = [
      ...(runs?.check_runs ?? [])
        .filter((run: CheckRun) => run.status === 'completed' && !MOOT.includes(run.conclusion ?? ''))
        .map((run: CheckRun) => ({ name: run.name, outcome: outcomeOf(run.conclusion) })),
      ...(statuses?.statuses ?? []).map((status: { context: string; state: string }) => ({
        name: status.context,
        outcome: outcomeOf(status.state),
      })),
    ].filter(({ outcome }) => outcome === 'failed');
    return new Set(failed.map(({ name }) => String(name)));
  }

  /** The pull request an earlier call opened. One for another change is a conflict, not a success. */
  async findPullRequest(branch: string, request: ReconcileRequest): Promise<PullRequest | null> {
    const [owner = ''] = this.repository.name.split('/');
    const head = encodeURIComponent(`${owner}:${branch}`);
    const pulls = await this.read(`/pulls?state=all&per_page=100&head=${head}`);
    const own = pulls.filter(
      (pull: { head: { ref: string; repo: { id: number } | null } }) =>
        pull.head.ref === branch && pull.head.repo?.id === this.repository.id,
    );
    if (own.length === 0) return null;
    const marked = own.find((pull: { body: string | null }) => pull.body?.includes(`<!-- ${marker(request)} -->`));
    if (!marked) throw new Failure('delivery_conflict');
    return this.describe(marked);
  }

  async createBranch(branch: string, sha: string, confirmed: () => Promise<void>): Promise<void> {
    await confirmed();
    if (branch === this.repository.defaultBranch) throw new Failure('refused');
    try {
      await this.request('push', 'POST', '/git/refs', { body: { ref: `refs/heads/${branch}`, sha } });
    } catch (error) {
      if (!(await this.landed(error, () => this.branchHead(branch)))) throw error;
    }
  }

  /** The branch may hold only the one expected commit on top of the base. */
  async checkBranch(branch: string, request: ReconcileRequest, tree?: string): Promise<void> {
    const head = await this.branchHead(branch);
    if (!head) {
      // A repository that is out of reach looks the same as a missing branch.
      await this.confirm();
      throw new Failure('outcome_unknown');
    }
    const commit = await this.read(`/git/commits/${head}`);
    const same =
      isCommitOf(commit.message, request) &&
      commit.parents.length === 1 &&
      commit.parents[0].sha === request.target.baseSha &&
      commit.tree.sha === (tree ?? commit.tree.sha);
    if (!same) throw new Failure('delivery_conflict');
  }

  async createPullRequest(
    { title, body, branch, base }: { title: string; body: string; branch: string; base: string },
    request: ReconcileRequest,
    confirmed: () => Promise<void>,
  ) {
    await confirmed();
    try {
      const draft = { title, body, head: branch, base, draft: true };
      const pull = await this.request('propose', 'POST', '/pulls', { body: draft });
      try {
        return { pullRequest: this.describe(pull), created: true };
      } catch {
        // GitHub accepted the write, so an answer that cannot be read must not count as a refusal.
        throw new Failure('unavailable');
      }
    } catch (error) {
      const pullRequest = await this.landed(error, () => this.findPullRequest(branch, request));
      if (!pullRequest) throw error;
      return { pullRequest, created: false };
    }
  }

  describe(pull: {
    number: number;
    state: string;
    merged_at: string | null;
    draft: boolean;
    head: { ref: string; sha: string };
  }): PullRequest {
    return {
      number: pull.number,
      url: `https://github.com/${this.repository.name}/pull/${pull.number}`,
      state: pull.merged_at ? 'merged' : pull.state === 'open' ? 'open' : 'closed',
      draft: pull.draft === true,
      branch: pull.head.ref,
      headSha: pull.head.sha,
    };
  }

  /**
   * After a write without a clear answer, or one refused because its result exists already, looks for
   * that result. An unclear write that is not visible yet may still arrive, so it stays unknown.
   */
  private async landed<T>(error: unknown, look: () => Promise<T | null>): Promise<T | null> {
    const unclear = error instanceof Failure && error.reason === 'unavailable';
    if (!unclear && !(error instanceof Failure && error.reason === 'refused')) throw error;
    try {
      const found = await look();
      if (found || !unclear) return found;
    } catch (problem) {
      if (!unclear || (problem instanceof Failure && problem.reason === 'delivery_conflict')) throw problem;
    }
    throw new Failure('outcome_unknown');
  }
}

interface TreePlan {
  baseTree: string;
  tree: string;
  files: { change: FileChange; sha: string | null; content: Uint8Array | null }[];
}

/** Rebuilds every changed file and checks it against the object ids in the patch. Reads only. */
async function planTree(access: Access, baseTree: string, changes: FileChange[]): Promise<TreePlan> {
  const unchanged = new Map<string, string>();
  const readTree = async (sha: string): Promise<TreeEntry[]> => {
    const answer = await access.read(`/git/trees/${sha}`);
    if (answer.truncated) throw new Failure('change_refused', 'A folder of the repository has too many files');
    return answer.tree;
  };
  const tree = await changedTree(baseTree, changes, readTree, unchanged);
  if (!tree) throw new Failure('change_refused', 'The change deletes every file');
  const files: TreePlan['files'] = [];
  let size = 0;
  for (const change of changes) {
    const old =
      change.old?.sha && [change.deletion, change.usesOld ? change.content : undefined].some(buildsOnOld)
        ? await access.request('read', 'GET', `/git/blobs/${change.old.sha}`, { raw: true })
        : new Uint8Array();
    // A deletion must show what it deletes.
    if (change.deletion && (await applyChange(change.deletion, old)).byteLength > 0) throw invalid();
    if (!change.new) {
      files.push({ change, sha: null, content: null });
      continue;
    }
    if (change.new.sha === null) {
      files.push({ change, sha: unchanged.get(change.path) ?? null, content: null });
      continue;
    }
    const content = await applyChange(change.content, change.usesOld ? old : new Uint8Array());
    if ((await blobSha(content)) !== change.new.sha) throw invalid();
    size += content.byteLength;
    if (size > DELIVERY_LIMITS.contentBytes) throw tooLarge();
    if (change.new.mode === SYMLINK_MODE) checkSymlink(change.path, decodeUtf8(content));
    const added = 'hunks' in change.content ? change.content.hunks.map((hunk) => hunk.added).join('') : null;
    refuseSecrets(quoted(change.path), added ?? toByteString(content));
    files.push({ change, sha: change.new.sha, content });
  }
  return { baseTree, tree, files };
}

/**
 * Writes the objects of the commit. They stay invisible until a branch points at them, so an interrupted
 * call can simply be repeated. After a renamed issue that leaves an unused commit; the branch decides.
 */
async function writeCommit(
  access: Access,
  base: { committer: { date: string } },
  plan: TreePlan,
  expected: { parent: string; message: string },
): Promise<string> {
  const entries: object[] = [];
  for (const { change, sha, content } of plan.files) {
    const { path } = change;
    // GitHub ignores the mode of a deleted file but requires one.
    const entry = { path, mode: change.new?.mode ?? '100644', type: 'blob' };
    const text = content && content.byteLength > 0 ? decodeUtf8(content) : null;
    if (text !== null && !text.includes('\0')) {
      entries.push({ ...entry, content: text });
      continue;
    }
    if (content) {
      const blob = await access.store('/git/blobs', {
        content: btoa(toByteString(content)),
        encoding: 'base64',
      });
      if (blob.sha !== sha) throw new Failure('unavailable', 'GitHub stored other content than it was sent');
    }
    entries.push({ ...entry, sha });
  }
  const tree = await access.store('/git/trees', { base_tree: plan.baseTree, tree: entries });
  if (tree.sha !== plan.tree) throw new Failure('unavailable', 'GitHub built another tree than the reviewed one');
  const author = { ...AUTHOR, date: base.committer.date };
  const commit = await access.store('/git/commits', {
    message: expected.message,
    tree: plan.tree,
    parents: [expected.parent],
    author,
    committer: author,
  });
  return commit.sha;
}

function outcomeOf(result: string | null): CheckResult['outcome'] {
  if (result === 'pending') return 'pending';
  return ['success', 'neutral', 'skipped'].includes(result ?? '') ? 'passed' : 'failed';
}

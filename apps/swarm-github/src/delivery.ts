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
  type ReconcileRequest,
  ReconcileRequestSchema,
  type ResolveRequest,
  ResolveRequestSchema,
} from './protocol.js';

const AUTHOR = { name: 'AgentKit Swarm', email: 'noreply@agentkit.best' };

/** Implements the delivery entrypoint. It keeps no state: GitHub itself is the record of what was done. */
export class GitHubDelivery implements GitHubDeliveryRpc {
  constructor(private readonly github: GitHub) {}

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
      if (patch.byteLength > DELIVERY_LIMITS.patchBytes) throw tooLarge();
      if ((await hexDigest('SHA-256', patch)) !== request.patchSha256) throw invalid();
      const changes = parsePatch(patch);
      for (const change of changes) checkChange(change);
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
      const expected = { tree: plan.tree, parent: target.baseSha, message: commitMessage(request) };
      if (!(await access.branchHead(branch))) {
        const commit = await writeCommit(access, base, plan, expected);
        await access.createBranch(branch, commit, confirmed);
      }
      try {
        // Also when this call created it: another delivery or a person may have been faster.
        await access.checkBranch(branch, expected);
        return await access.createPullRequest({ ...text, branch, base: target.baseBranch }, request, confirmed);
      } catch (error) {
        if (error instanceof Failure && error.reason !== 'delivery_conflict') error.branch = branch;
        throw error;
      }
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
      await access.checkBranch(branch, { parent: request.target.baseSha, message: commitMessage(request) });
      return { state: 'branch' as const, pullRequest: null };
    });
  }

  inspect(input: InspectRequest) {
    return answer(async () => {
      const { installationId, repositoryId, pullRequest: number } = checked(InspectRequestSchema, input);
      const access = await Access.open(this.github, installationId, repositoryId);
      const found = await access.read(`/pulls/${number}`, { 404: 'pull_request_missing' });
      if (found.head?.repo?.id !== repositoryId || !found.head.ref.startsWith(BRANCH_PREFIX)) {
        throw new Failure('pull_request_missing');
      }
      const pullRequest = access.describe(found);
      const commit = `/commits/${pullRequest.headSha}`;
      const page = `per_page=${DELIVERY_LIMITS.checks}`;
      const [runs, statuses] = await Promise.all([
        access.read(`${commit}/check-runs?${page}`, {}, 'status'),
        access.read(`${commit}/status?${page}`, {}, 'status'),
      ]);
      const all: CheckResult[] = [
        ...runs.check_runs.map((run: { name: string; status: string; conclusion: string | null }) => ({
          name: run.name,
          outcome: outcomeOf(run.status === 'completed' ? run.conclusion : 'pending'),
        })),
        ...statuses.statuses.map((status: { context: string; state: string }) => ({
          name: status.context,
          outcome: outcomeOf(status.state),
        })),
      ].map(({ name, outcome }) => ({ name: String(name).slice(0, 200), outcome }));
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
      return { pullRequest, ci: ci as typeof ci, checks: all.slice(0, DELIVERY_LIMITS.checks) };
    });
  }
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

  /**
   * Asks as well whether the person may still push here and whether the caller still wants this. Comes
   * before every write that others can see, because storing the objects of a large change takes minutes.
   */
  async confirmPublishing(userId: number, mayPublish: MayPublish): Promise<void> {
    await this.confirm();
    if (!(await this.github.collaborator(this.installationId, this.repository, userId))) {
      throw new Failure('person_not_allowed');
    }
    // A caller that cannot be asked any more may have been stopped.
    const wanted = await (async () => mayPublish())().catch(() => false);
    if (wanted !== true) throw new Failure('stopped');
  }

  /** Stores one object, which nobody sees until a branch points at it. */
  async store(path: string, body: object) {
    await this.confirm();
    return this.request('push', 'POST', path, { body });
  }

  request(scope: Scope, method: 'GET' | 'POST', path: string, options: CallOptions) {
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
  async checkBranch(branch: string, expected: { tree?: string; parent: string; message: string }): Promise<void> {
    const head = await this.branchHead(branch);
    if (!head) {
      // A repository that is out of reach looks the same as a missing branch.
      await this.confirm();
      throw new Failure('outcome_unknown');
    }
    const commit = await this.read(`/git/commits/${head}`);
    const same =
      commit.message === expected.message &&
      commit.parents.length === 1 &&
      commit.parents[0].sha === expected.parent &&
      commit.tree.sha === (expected.tree ?? commit.tree.sha);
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
 * Writes the objects of the commit. They stay invisible until a branch points at them, and the same
 * request always gives the same ids, so an interrupted call can simply be repeated.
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

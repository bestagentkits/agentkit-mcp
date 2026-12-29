import { DurableObject } from 'cloudflare:workers';
import {
  type Capability,
  type Checkpoint,
  type LiveOutput,
  OutputBuffer,
  type OutputCursor,
  READ_LIMITS,
  type ReadBatch,
  type ReadPage,
  type ReadRange,
  type RepositoryTarget,
  RepositoryTargetSchema,
  type Result,
  refuse,
  type SandboxCommandResult,
  type StoredOutput,
  textRange,
  validRanges,
  WORKSPACE_SLICE_MS,
  WORKSPACE_START_SLICES,
  workspaceProfile,
} from '@agentkit-mcp/swarm';
import { canKeepPatch } from '@agentkit-mcp/swarm/credentials';
import { PACKAGE_HOSTS, REPOSITORY_HOST, type RepositoryCredentials } from './egress.js';
import { Jobs } from './jobs.js';
import { deleteSnapshot } from './native-snapshots.js';
import { closedPreview, PREVIEW_LIMITS, PreviewServer } from './preview.js';
import { PreviewForwarder, type Socket } from './preview-forward.js';
import {
  type ExecRequest,
  type JobCommand,
  type OpenRequest,
  PREVIEW_VISIT_HEADERS,
  type PreviewCloseReason,
  type PreviewRequest,
  type PreviewState,
  SandboxError,
  type WorkspaceMeter,
  type WorkspaceRpc,
} from './protocol.js';
import { READ_RANGES } from './read-script.js';
import { LOCKED_NPM } from './registry-cache.js';
import {
  APPLY,
  CAPTURE,
  CHECKOUT,
  DIRECTORY,
  EXIT,
  READ,
  REAP,
  REAP_SPARING,
  RUN,
  RUN_SPARING,
  WRITE,
} from './scripts.js';

export interface SandboxEnv {
  SWARM_LONG_JOBS?: string;
  SWARM_REGISTRY_POLICY?: string;
  /** Optional: without it only public repositories can be checked out. */
  REPOSITORY_CREDENTIALS?: RepositoryCredentials;
  NATIVE_SNAPSHOTS?: string;
  DEPLOY_ENV?: string;
  SWARM_G2_LIMITS_ENABLED?: string;
  SWARM_PACKAGE_CACHE?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  SNAPSHOT_API_TOKEN?: string;
}

const ROOT = '/workspace';
const USER = 'node';
const CA = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';
const COMMAND_ENV = {
  HOME: '/home/node',
  LANG: 'C.UTF-8',
  NODE_EXTRA_CA_CERTS: CA,
  GIT_SSL_CAINFO: CA,
  PIP_CERT: CA,
  SSL_CERT_FILE: CA,
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
  UV_PYTHON_DOWNLOADS: 'never',
  npm_package_config_node_gyp_nodedir: '/usr/local',
  YARN_ENABLE_TELEMETRY: '0',
  GIT_TERMINAL_PROMPT: '0',
  // These would call addresses the workspace may not reach.
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
};
/** Runs as root and reaps orphans, so the workspace user cannot end the container by accident. */
const ENTRYPOINT = ['sh', '-c', 'trap "exit 0" TERM; while :; do sleep 3600 & wait $!; done'];
/** The tree of a workspace that starts without a repository. Git knows this id by itself. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** A service binding carries at most 32 MiB per call. */
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_COMMAND_MS = 60 * 60_000;
const SETUP_MS = 5 * 60_000;
/** How long the container may take to answer beyond the work itself. */
const GRACE_MS = 15_000;
/** How long the container may take to end. */
const DESTROY_MS = 60_000;
/** How long after its commands the end of a container may be reported. */
const END_REPORT_MS = 1_000;
/** How long a cancel that came before its command is remembered. */
const EARLY_CANCEL_MS = 60_000;
/** One stored value holds at most 2 MB. */
const CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS = MAX_CONTENT_BYTES / CHUNK_BYTES;

const RETRY_MS = 60_000;
const SAVE_ATTEMPTS = 5;
/** This long before the paid time ends, the change is saved and the container stops. */
const SAVE_BEFORE_MS = 4 * 60_000;
/** This long before the paid time ends, the container ends whatever it does. */
const END_BEFORE_MS = 60_000;
/** An unused workspace nobody destroyed removes itself after this time, and so does its receipt after that. */
const RETENTION_MS = 14 * 24 * 60 * 60_000;

// Unknown capture times on older records cannot establish remaining retention.
function snapshotDeadline(ledger?: Ledger): number {
  return ledger?.snapshots.reduce((deadline, item) => Math.min(deadline, item.expiresAt ?? 0), Infinity) ?? Infinity;
}

/** What exists for this workspace, and so what `destroy` has to remove. */
interface Ledger {
  priceVersion?: string;
  deadlineAt?: number;
  /** A replacement of the VM never inherits the previous instance's jobs. */
  instanceId?: string;
  target: RepositoryTarget | null;
  installationId: number | null;
  capabilities: readonly Capability[];
  imageDigest: string | null;
  /** Set once setup is complete; a container without it is thrown away. */
  ready: boolean;
  /**
   * The change saved when the container was stopped. `untouched` until a workspace is ready again: so
   * long nothing can have changed since.
   */
  parked: {
    at: number;
    chunks: number;
    untouched?: true;
    /** Only old saves lack all three fields. They cannot attest to a complete restore. */
    version?: 1;
    bytes?: number;
    sha256?: string;
  } | null;
  // One deadline for a chain. A child snapshot cannot extend the lifetime of its parent.
  snapshots: { id: string; imageDigest: string; expiresAt?: number }[];
}

/** `usedMs` and `platformMs` are without the container that runs now. */
interface StoredMeter extends WorkspaceMeter {
  /** When the record goes, if the workspace is destroyed or was never used. */
  keptUntil: number;
  /** Only a rejected first image may be replaced before the tariff is accepted. */
  refusedImage?: true;
}

/** How long to wait for the container's answer, and what happens without one. */
type Wait = <T>(call: Promise<T>) => Promise<T>;

interface RunOptions {
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  stderr: 'ignore' | 'combined';
  stdin?: Uint8Array | undefined;
  /** Called as soon as the command has ended, before anything else is asked of the container. */
  current?: () => boolean;
  onExit?: () => void;
  /** Gets all output as it arrives, also what is too much for the result. */
  onOutput?: (bytes: Uint8Array) => void;
}

interface Finished {
  exitCode: number;
  output: Uint8Array;
  truncated: boolean;
  timedOut: boolean;
}

/** What the end of a container for one of these reasons means for its preview. */
const ENDS: Record<string, PreviewCloseReason> = {
  stopped: 'workspace_stopped',
  'paid time ends': 'paid_time',
  'workspace destroyed': 'destroyed',
};

/**
 * One workspace and its container. Operations run one at a time, so a saved change always contains
 * every write that was acknowledged before it.
 */
export class SwarmSandbox extends DurableObject<SandboxEnv> implements WorkspaceRpc {
  protected readonly idleMs: number = 10 * 60_000;
  /** How long the preview server is waited for. */
  protected readonly previewLimits: typeof PREVIEW_LIMITS = PREVIEW_LIMITS;
  private tail: Promise<unknown> = Promise.resolve();
  private busy = 0;
  /** Grows with every `destroy`, which ends all operations accepted before it. */
  private generation = 0;
  // Never persisted. An old reader cannot follow a replacement workspace or survive a restart.
  private readSession?: string;
  private revision = crypto.randomUUID();
  private readonly commands = new Map<string, 'queued' | 'running' | 'cancelled' | 'unpaid'>();
  /** Until when a command is refused whose cancel came first. */
  private readonly cancelledEarly = new Map<string, number>();
  private reaping: Promise<void> = Promise.resolve();
  /** How long a call to the container may stay without an answer: longer while the container starts. */
  private answerMs = GRACE_MS;
  /** Loaded by `observe`. Changed in one step and then stored, because calls outside the queue use it too. */
  private meter: StoredMeter | null | undefined;
  /** Above 0 while a container is started or ended, when `running` and the meter may disagree. */
  private changing = 0;
  /** Whether this object ended the last container, whose end `running` may report late. */
  private ended = false;
  /** What the commands printed last. Loaded by `liveOutput`; null when there is nothing. */
  private live: OutputBuffer | null | undefined;
  /** While the alarm saves, no other call may ask for the save again. */
  private savingAtPaidEnd = false;
  private readonly preview: PreviewServer;
  private readonly jobs: Jobs;
  /** Grows with every `stopPreview`, which also ends a start that was asked for before it. */
  private previewStops = 0;
  private previewStopReason: 'stopped' | 'publishing' = 'stopped';
  /** How many `startPreview` calls are queued or at work. */
  private previewStarts = 0;
  /** Only in memory: what is open ends with this instance. */
  private readonly forwarder = new PreviewForwarder({
    connect: (port, url, init) =>
      (this.ctx.container as NonNullable<DurableObjectState['container']>).getTcpPort(port).fetch(url, init),
    pair: webSocketPair,
  });

  constructor(ctx: DurableObjectState, env: SandboxEnv) {
    super(ctx, env);
    this.preview = new PreviewServer(ctx, () => this.previewLimits);
    this.jobs = new Jobs(ctx, {
      serial: (work) => this.serial(work),
      kill: async () => {
        if (this.container().running) await this.end(this.container(), 'build stopped');
      },
      park: async () => {
        // Never acknowledge a late success when a concurrent teardown preempted the save.
        if (!this.container().running) throw stopped();
        await this.park('workspace_stopped');
        if (this.container().running) throw stopped();
      },
      alive: async (instance) => {
        const ledger = await ctx.storage.get<Ledger>('ledger');
        if (!this.container().running || !ledger || ledger.instanceId !== instance) return false;
        if (ledger.target && ledger.installationId !== null) {
          const service = this.env.REPOSITORY_CREDENTIALS;
          if (
            !service?.mayRestore ||
            !(await within(
              GRACE_MS,
              service.mayRestore(
                {
                  installationId: ledger.installationId,
                  repositoryId: ledger.target.repositoryId,
                },
                ledger.target.repository,
              ),
            ).catch(() => false))
          )
            return false;
        }
        // A long, quiet process can outlast the container's idle timeout. Refresh it at each alarm.
        await this.keepAlive(this.container(), this.orEnd);
        this.seen();
        if (this.meter) await ctx.storage.put('meter', this.meter);
        return (
          this.env.SWARM_LONG_JOBS === 'on' &&
          this.container().running &&
          ledger.ready &&
          ledger.instanceId === instance &&
          ledger.capabilities.includes('sandbox.exec') &&
          (ledger.deadlineAt ?? 0) > Date.now() &&
          this.paidLeft() > SAVE_BEFORE_MS &&
          !(await ctx.storage.get('destroying'))
        );
      },
    });
    const { container } = ctx;
    if (!container?.running) return;
    // Without an answer this object goes on, because it may have been started to end the container.
    void ctx.blockConcurrencyWhile(() =>
      this.keepAlive(container, briefly)
        .then(async () => {
          await this.observe();
          this.seen();
          if (this.meter?.priceVersion) {
            const ledger = await ctx.storage.get<Ledger>('ledger');
            if (ledger) await this.bindNetwork(ledger);
          }
          // Continues a server that the last instance left stopped, before any operation and without keeping
          // `destroy` or the output waiting.
          if (await this.preview.unsettled()) void this.serial(() => this.preview.settle()).catch(() => {});
        })
        .catch(() => console.warn('the container did not take its idle limit')),
    );
  }

  open(request: OpenRequest) {
    return this.operation(async () => {
      const target = checkedTarget(request);
      // A failed supervisor or replacement VM must be reconciled before a new opening.
      if (this.meter?.priceVersion) await this.jobs.check(!request.capabilities.includes('sandbox.exec'));
      this.readSession = request.readRanges ? crypto.randomUUID() : undefined;
      this.revision = crypto.randomUUID();
      if (this.meter?.final && this.meter.paidMs > 0) throw removed();
      const { checkpoint, installationId } = request;
      if ((checkpoint?.patch || checkpoint?.snapshotId) && checkpoint.baseSha !== (target?.baseSha ?? null)) {
        throw new SandboxError('checkpoint_invalid', 'The checkpoint belongs to another base commit');
      }
      const known = await this.ctx.storage.get<Ledger>('ledger');
      const profile = workspaceProfile(request.priceVersion);
      if ((known && known.priceVersion !== request.priceVersion) || request.priceVersion !== this.meter?.priceVersion)
        throw new SandboxError('state_conflict', 'The workspace was funded at a different rate');
      if (
        request.priceVersion !== undefined &&
        (!profile ||
          request.capabilities.includes('tools.read') ||
          !Number.isSafeInteger(request.deadlineAt) ||
          !request.deadlineAt ||
          request.deadlineAt <= Date.now() ||
          !this.meter?.paidMs ||
          this.meter.paidMs < WORKSPACE_START_SLICES * WORKSPACE_SLICE_MS)
      )
        throw new SandboxError('capability_denied', 'A priced workspace needs matching approval, time and funding');
      if (request.attachOnly && !(known?.ready && this.container().running)) throw stopped();
      if (known && !sameTarget(known.target, target)) {
        throw new SandboxError('state_conflict', 'This workspace belongs to another repository or commit');
      }
      if (known && known.installationId !== installationId) {
        throw new SandboxError('state_conflict', 'This workspace belongs to another GitHub installation');
      }
      // An offline restore never makes a Git request. Confirm the grant outside the container before
      // reusing any repository content. Even attachOnly hands back a fully functional workspace.
      if (target && installationId !== null && (known || checkpoint)) {
        const broker = this.env.REPOSITORY_CREDENTIALS;
        let allowed: boolean | undefined;
        try {
          if (broker?.mayRestore) {
            allowed = await within(
              GRACE_MS,
              broker.mayRestore({ installationId, repositoryId: target.repositoryId }, target.repository),
            );
          }
        } catch {
          // The binding can disappear during rollout. No upstream error crosses into the workspace.
        }
        if (allowed !== true && known?.priceVersion) await this.jobs.check(true);
        if (allowed === false) throw new SandboxError('access_revoked', 'GitHub no longer grants this repository');
        if (allowed !== true) {
          throw new SandboxError('sandbox_unavailable', 'Could not confirm GitHub access to restore this workspace');
        }
      }
      const container = this.container();
      const image = container.images.workspace;
      if (!image) throw new SandboxError('sandbox_unavailable', 'No workspace image is configured');
      if (
        profile &&
        (this.imageDigest(image) !== profile.image || (known?.ready && known.imageDigest !== profile.image))
      )
        throw new SandboxError('sandbox_unavailable', 'The workspace image differs from the quote');
      const ledger: Ledger = {
        imageDigest: null,
        parked: null,
        snapshots: [],
        ready: false,
        ...known,
        ...(profile && {
          priceVersion: profile.version,
          deadlineAt: Math.min(request.deadlineAt!, known?.deadlineAt ?? Infinity),
        }),
        target,
        installationId,
        capabilities: request.capabilities,
      };
      const confined = ledger.capabilities.includes('tools.read');
      await this.bindNetwork(ledger);
      if (container.running && ledger.ready && (await this.responds())) {
        await this.ctx.storage.put('ledger', ledger);
        return {
          origin: 'attached' as const,
          imageDigest: ledger.imageDigest,
          ...(profile && {
            priceVersion: profile.version,
            ...(this.env.SWARM_LONG_JOBS === 'on' && { jobsV2: true as const }),
          }),
          verificationV1: true as const,
          ...(this.readSession && { readSession: this.readSession }),
          ...(confined && { offlineCheckout: true as const }),
        };
      }
      if (request.attachOnly) throw stopped();
      if (profile) await this.jobs.idle();
      if (installationId !== null && !this.env.REPOSITORY_CREDENTIALS) {
        throw new SandboxError('invalid_request', 'This sandbox cannot read repositories through GitHub');
      }
      ledger.ready = false;
      ledger.imageDigest = this.imageDigest(image);
      ledger.instanceId = crypto.randomUUID();
      await this.ctx.storage.put('ledger', ledger);
      const origin = await this.restore(ledger, image, checkpoint, request.patch);
      if (ledger.parked) delete ledger.parked.untouched;
      await this.ctx.storage.put('ledger', { ...ledger, ready: true } satisfies Ledger);
      return {
        origin,
        imageDigest: ledger.imageDigest,
        ...(profile && {
          priceVersion: profile.version,
          ...(this.env.SWARM_LONG_JOBS === 'on' && { jobsV2: true as const }),
        }),
        verificationV1: true as const,
        ...(this.readSession && { readSession: this.readSession }),
        ...(confined && { offlineCheckout: true as const }),
      };
    });
  }

  /** Older rules cannot be removed. Replace every rule, including the repository broker, on each grant change. */
  private async bindNetwork(
    { target, installationId, capabilities, priceVersion, deadlineAt }: Ledger,
    verification?: ExecRequest['verification'],
    checkout = false,
    durationMs = 0,
  ) {
    const packages =
      !capabilities.includes('tools.read') &&
      capabilities.includes('sandbox.exec') &&
      capabilities.includes('sandbox.packages') &&
      (verification?.packages ?? true);
    const scoped = packages && this.env.SWARM_PACKAGE_CACHE === 'on' && verification?.cacheScope;
    const pins = verification?.npmPins;
    const install = priceVersion &&
      packages &&
      durationMs > 0 &&
      verification?.packages &&
      this.env.SWARM_REGISTRY_POLICY === LOCKED_NPM &&
      pins &&
      Object.keys(pins).length <= 128 &&
      JSON.stringify(pins).length <= 48_000 && {
        version: LOCKED_NPM as typeof LOCKED_NPM,
        attempt: this.ctx.id.toString(),
        pins,
        expiresAt: Math.min(deadlineAt ?? 0, Date.now() + durationMs, Date.now() + 300_000),
      };
    const gateway = this.ctx.exports.OutboundGateway({
      props: {
        repository:
          verification || (capabilities.includes('tools.read') && !checkout)
            ? null
            : target && { repositoryId: target.repositoryId, repository: target.repository, installationId },
        packages: !!packages && !priceVersion,
        ...(install && { install }),
        ...(scoped && /^[a-f0-9]{64}$/.test(scoped) ? { cacheScope: scoped } : {}),
      },
    });
    for (const host of [REPOSITORY_HOST, ...PACKAGE_HOSTS]) {
      await this.answered(this.container().interceptOutboundHttps(host, gateway));
    }
  }

  async job(request: JobCommand) {
    try {
      const job = await this.serial(async () => {
        if (await this.ctx.storage.get('destroying')) throw removed();
        await this.observe();
        if (!this.meter?.priceVersion || this.meter.final) throw new SandboxError('not_found', 'No funded workspace');
        return this.jobs.handle(request, async ({ command }) => {
          const ledger = await this.readyLedger();
          if (
            this.env.SWARM_LONG_JOBS !== 'on' ||
            !ledger.instanceId ||
            !ledger.deadlineAt ||
            !workspaceProfile(ledger.priceVersion) ||
            !ledger.capabilities.includes('sandbox.exec') ||
            ledger.capabilities.includes('tools.read') ||
            !this.meter?.paidMs ||
            this.paidLeft() <= SAVE_BEFORE_MS ||
            command.verification
          ) {
            throw new SandboxError('capability_denied', 'No active build grant for this workspace');
          }
          this.revision = crypto.randomUUID();
          await this.preview.stop('workspace_stopped');
          const cwd = await this.directory(command.cwd);
          const generation = this.generation;
          return {
            instance: ledger.instanceId,
            deadlineAt: ledger.deadlineAt,
            run: (timeoutMs, onOutput, current) =>
              this.run(command.argv, {
                cwd,
                timeoutMs,
                maxBytes: command.maxOutputBytes,
                stderr: 'combined',
                onOutput,
                current: () => current() && generation === this.generation,
              }),
          };
        });
      });
      return { ok: true as const, job };
    } catch (error) {
      return failure(error);
    }
  }

  async jobLogs(id: string, cursor: OutputCursor | null) {
    try {
      const output = await this.serial(async () => {
        if (await this.ctx.storage.get('destroying')) throw removed();
        return this.jobs.logs(id, cursor);
      });
      return { ok: true as const, output };
    } catch (error) {
      return failure(error);
    }
  }

  exec(request: ExecRequest): Promise<Result<SandboxCommandResult>> {
    const { commandId, argv, cwd, timeoutMs, maxOutputBytes } = request;
    if ((this.cancelledEarly.get(commandId) ?? 0) > Date.now()) return Promise.resolve(failure(commandCancelled()));
    this.commands.set(commandId, 'queued');
    const { generation } = this;
    return this.operation(async () => {
      if (this.commands.get(commandId) === 'unpaid') throw paidTimeOver();
      const ledger = await this.readyLedger();
      const { capabilities } = ledger;
      if (!capabilities.includes('sandbox.exec')) {
        throw new SandboxError('capability_denied', 'This workspace may not run commands');
      }
      if (argv.length === 0 || argv.some((part) => part.includes('\0'))) {
        throw new SandboxError('invalid_request', 'argv must name a command');
      }
      const limit = ledger.priceVersion ? 600_000 : MAX_COMMAND_MS;
      if (!(timeoutMs > 0 && timeoutMs <= limit)) {
        throw new SandboxError('invalid_request', `timeoutMs must be above 0 and at most ${limit}`);
      }
      if (!(maxOutputBytes >= 0 && maxOutputBytes <= MAX_OUTPUT_BYTES)) {
        throw new SandboxError('invalid_request', `maxOutputBytes must be from 0 to ${MAX_OUTPUT_BYTES}`);
      }
      const directory = await this.directory(cwd);
      const live = (await this.liveOutput()) ?? new OutputBuffer();
      if (this.commands.get(commandId) === 'unpaid') throw paidTimeOver();
      if (this.commands.get(commandId) === 'cancelled') throw commandCancelled();
      this.revision = crypto.randomUUID();
      this.commands.set(commandId, 'running');
      let state: ReturnType<typeof this.commands.get>;
      let finished: Finished | undefined;
      let ended = false;
      live.begin(Date.now());
      if (generation === this.generation) this.live = live;
      try {
        if (request.verification) {
          await this.bindNetwork(ledger, request.verification, false, timeoutMs);
          const waiting = this.commands.get(commandId);
          if (waiting === 'unpaid') throw paidTimeOver();
          if (waiting === 'cancelled') throw commandCancelled();
        }
        finished = await this.run(argv, {
          cwd: directory,
          timeoutMs,
          maxBytes: maxOutputBytes,
          stderr: 'combined',
          onExit: () => {
            state = this.commands.get(commandId);
            // Also ends the rounds of `cancel`.
            this.commands.delete(commandId);
          },
          // A lost command may still print after its end, which must not mix with the next one.
          onOutput: (bytes) => {
            if (!ended && !request.verification) live.write(bytes, Date.now());
          },
        });
      } catch (error) {
        // The container may have ended with the command, and then its end may never be reported.
        const why = state ?? this.commands.get(commandId);
        if (why === 'unpaid') throw paidTimeOver();
        // The cleanup of a cancel can end a command before the container has reported its start.
        if (why === 'cancelled' && !(error instanceof SandboxError)) throw commandCancelled();
        throw error;
      } finally {
        ended = true;
        if (request.verification && generation === this.generation) await this.bindNetwork(ledger);
        live.finish(finished?.exitCode ?? null, Date.now());
        // Not awaited, because no command may wait for its display. After a `destroy` nothing may stay.
        if (generation === this.generation) {
          void this.ctx.storage.put('live', live.toStore()).catch(() => console.warn('the output was not stored'));
        }
      }
      // A last round still under way would end the next operation instead.
      await this.reaping;
      if (state === 'unpaid') throw paidTimeOver();
      if (state === 'cancelled') throw commandCancelled();
      const { exitCode, truncated, timedOut } = finished;
      return { exitCode, output: new TextDecoder().decode(finished.output), truncated, timedOut };
    }).finally(() => this.commands.delete(commandId));
  }

  async cancel(commandId: string): Promise<void> {
    if (!this.commands.has(commandId)) {
      const now = Date.now();
      for (const [id, until] of this.cancelledEarly) if (until <= now) this.cancelledEarly.delete(id);
      this.cancelledEarly.set(commandId, now + EARLY_CANCEL_MS);
      return;
    }
    await this.endCommand(commandId, 'cancelled');
  }

  /** The first reason to end a command is the one its caller hears. */
  private async endCommand(commandId: string, reason: 'cancelled' | 'unpaid'): Promise<void> {
    const state = this.commands.get(commandId);
    if (state !== 'queued' && state !== 'running') return;
    this.commands.set(commandId, reason);
    if (state === 'queued') return;
    this.reaping = this.reapUntilGone(commandId).catch(() => {});
    await this.reaping;
  }

  /** One serial slot covers the entire read, including pausing any live preview. */
  readRanges(session: string, items: readonly ReadRange[], revision?: string): Promise<Result<ReadBatch>> {
    const queued = this.revision;
    return this.operation(async () => {
      const ledger = await this.readyLedger();
      if (!this.readSession || session !== this.readSession) throw stopped();
      if (!ledger.capabilities.includes('repo.read'))
        throw new SandboxError('capability_denied', 'Reading is not authorized');
      if (!validRanges(items)) throw new SandboxError('invalid_request', 'Expected one to three file ranges');
      if (queued !== this.revision || (revision !== undefined && revision !== queued))
        throw new SandboxError('state_conflict', 'Workspace revision changed. Start a new read.');
      const preview = await this.preview.spared();
      const pages = await this.preview.atRest(async () => {
        const files = items.filter((item) => item.path !== null);
        const pages = files.length ? await this.filePages(files, items.length) : [];
        // Screen the full change, never just a fragment that might straddle a credential.
        const patch =
          files.length === items.length
            ? ''
            : new TextDecoder('utf-8', { fatal: true }).decode(await this.capture(ledger));
        let index = 0;
        return items.map((item) => {
          if (item.path === null) return textRange(patch, item.offset, items.length);
          const page = pages[index++];
          if (!page) throw new SandboxError('invalid_request', 'Incomplete workspace read');
          return page;
        });
      });
      // A preview can write between batches. A continuation can no longer prove the same revision.
      if (preview) this.revision = crypto.randomUUID();
      if (!this.container().running || session !== this.readSession) throw stopped();
      return { revision: queued, pages };
    });
  }

  private async filePages(files: readonly ReadRange[], count: number): Promise<ReadPage[]> {
    const limits = [files, Math.floor(READ_LIMITS.characters / count), READ_LIMITS.itemBytes, MAX_CONTENT_BYTES];
    const result = await this.run(['node', '--input-type=commonjs', '-e', READ_RANGES, JSON.stringify(limits)], {
      cwd: ROOT,
      timeoutMs: SETUP_MS,
      maxBytes: READ_LIMITS.bytes,
      stderr: 'ignore',
    });
    if (result.truncated || result.exitCode !== 0)
      throw new SandboxError(
        'invalid_request',
        'Expected readable UTF-8 files inside the workspace, up to 16 MiB each',
      );
    const pages: ReadPage[] = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.output));
    if (
      !Array.isArray(pages) ||
      pages.length !== files.length ||
      !pages.every(
        (page) =>
          typeof page.text === 'string' &&
          page.text.length <= Math.floor(READ_LIMITS.characters / count) &&
          Number.isSafeInteger(page.start) &&
          page.start >= 0 &&
          page.start + page.text.length === page.next &&
          typeof page.truncated === 'boolean' &&
          new TextEncoder().encode(JSON.stringify(page)).byteLength <= READ_LIMITS.itemBytes + 128,
      )
    )
      throw new SandboxError('invalid_request', 'Invalid workspace read result');
    return pages;
  }

  readFile(path: string) {
    return this.operation(async () => {
      await this.readyLedger();
      return { content: await this.files(READ, path, [String(MAX_CONTENT_BYTES)]) };
    });
  }

  writeFile(path: string, content: Uint8Array): Promise<Result<object>> {
    return this.operation(async () => {
      await this.readyLedger();
      if (content.byteLength > MAX_CONTENT_BYTES) throw tooLarge();
      this.revision = crypto.randomUUID();
      await this.files(WRITE, path, [String(content.byteLength)], content);
      return {};
    });
  }

  diff() {
    return this.operation(async () => {
      const ledger = await this.readyLedger();
      return { patch: await this.preview.atRest(() => this.capture(ledger)) };
    });
  }

  snapshot(): Promise<Result<{ snapshotId: string | null }>> {
    return this.operation(async () => {
      const ledger = await this.readyLedger();
      const { imageDigest } = ledger;
      // A full VM can contain untracked credentials. A priced build permits checked patches only.
      if (ledger.priceVersion || !this.snapshotsEnabled() || !imageDigest) return { snapshotId: null };
      const days = this.env.DEPLOY_ENV === 'staging' && this.env.SWARM_G2_LIMITS_ENABLED === 'true' ? 3 : 1;
      const expiresAt = Math.min(Date.now() + days * 86_400_000, snapshotDeadline(ledger));
      if (expiresAt <= Date.now()) return { snapshotId: null };
      let taken = undefined as Promise<{ id: string }> | undefined;
      try {
        // Not repeated: a restore compares a snapshot with its patch anyway, so an inexact one is never used.
        const { id } = await this.preview.atRest(
          async () => {
            // The workspace may have changed since the runtime checked the patch.
            await this.capture(ledger);
            // The name lets an operator find a snapshot whose id was lost in a crash before it is recorded.
            taken = this.container().snapshotContainer({ name: `swarm-${this.ctx.id.toString()}` });
            return within(SETUP_MS, taken);
          },
          { repeat: false },
        );
        ledger.snapshots.push({ id, imageDigest, expiresAt });
        await this.ctx.storage.put('ledger', ledger);
        return { snapshotId: expiresAt > Date.now() ? id : null };
      } catch {
        void taken
          ?.then(({ id }) => this.serial(() => this.recordLate(ledger, { id, imageDigest, expiresAt })))
          .catch(() => console.warn('a native snapshot could not be recorded'));
        console.warn('native snapshot failed; recovery uses the patch');
        return { snapshotId: null };
      }
    });
  }

  stop(): Promise<Result<object>> {
    return this.operation(async () => {
      await this.jobs.check(true);
      await this.park('workspace_stopped');
      return {};
    });
  }

  /** A visit to the preview server that started at the time the headers name. It is no operation. */
  override fetch(request: Request): Promise<Response> {
    const since = Number(request.headers.get(PREVIEW_VISIT_HEADERS.since));
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      if (name.startsWith('swarm-preview-') || name.startsWith('swarm-workspace-')) headers.delete(name);
    }
    return this.forwarder.fetch(request, headers, () => this.preview.visited(since));
  }

  startPreview({ argv, cwd, port }: PreviewRequest) {
    const stops = this.previewStops;
    const { generation } = this;
    this.previewStarts += 1;
    return this.operation(async () => {
      const { capabilities } = await this.readyLedger();
      this.revision = crypto.randomUUID();
      if (!capabilities.includes('sandbox.exec')) {
        throw new SandboxError(
          'capability_denied',
          'This workspace may not run commands. Open it with sandbox.exec to run a preview server',
        );
      }
      if (argv.length === 0 || argv.some((part) => part.includes('\0'))) {
        throw new SandboxError('invalid_request', 'argv must name a command');
      }
      if (!(Number.isSafeInteger(port) && port >= 1024 && port <= 65_535)) {
        throw new SandboxError('invalid_request', 'port must be from 1024 to 65535');
      }
      const interrupted = (): PreviewCloseReason | null => {
        if (generation !== this.generation) return 'destroyed';
        if (stops !== this.previewStops) return this.previewStopReason;
        if (this.paidLeft() <= SAVE_BEFORE_MS) return 'paid_time';
        return this.ctx.container?.running ? null : 'container_lost';
      };
      // A stop that was asked for meanwhile wins, before anything is started.
      const early = interrupted();
      if (early) return { preview: closedPreview(early, port) };
      // First, because the old server can disturb whatever runs as its user.
      await this.preview.clear();
      const directory = await this.directory(cwd);
      return {
        preview: await this.preview.start({ argv, cwd: directory, env: COMMAND_ENV, port, interrupted }),
      };
    }).finally(() => {
      this.previewStarts -= 1;
    });
  }

  async stopPreview(reason: 'stopped' | 'publishing' = 'stopped'): Promise<Result<{ preview: PreviewState }>> {
    this.previewStops += 1;
    this.previewStopReason = reason === 'publishing' ? reason : 'stopped';
    const asked = this.previewStopReason;
    try {
      // Not an `operation`: ending a server is no use of the workspace. Nothing here waits for one that runs.
      await this.preview.close(asked);
      if (this.busy === 0) await this.serial(() => this.preview.stop(asked));
      else await this.preview.end();
      const status = await this.previewStatus();
      // A start that has not got far enough to have a record still hears of this stop.
      if (status.ok && status.preview.state !== 'closed' && this.previewStarts > 0) {
        return { ok: true, preview: closedPreview(asked, null) };
      }
      return status;
    } catch (error) {
      return failure(error);
    }
  }

  async previewStatus(): Promise<Result<{ preview: PreviewState }>> {
    try {
      const meter = this.meter === undefined ? await this.ctx.storage.get<StoredMeter>('meter') : this.meter;
      const removed = meter?.final || (await this.ctx.storage.get('destroying'));
      return { ok: true, preview: removed ? closedPreview('destroyed', null) : await this.preview.status() };
    } catch (error) {
      return failure(error);
    }
  }

  async fund(paidMs: number, priceVersion?: string): Promise<Result<{ meter: WorkspaceMeter }>> {
    try {
      if (!(Number.isSafeInteger(paidMs) && paidMs >= 0)) {
        throw new SandboxError('invalid_request', 'paidMs must be a whole number of milliseconds, 0 or more');
      }
      await this.observe();
      if (paidMs || priceVersion !== undefined) {
        // A repeated payment can still read its final receipt. Never register a new tariff or
        // increase a payment once teardown starts.
        if (
          (!paidMs || paidMs > (this.meter?.paidMs ?? 0)) &&
          (this.meter?.final || (await this.ctx.storage.get('destroying')))
        )
          throw removed();
        if (this.meter && this.meter.priceVersion !== priceVersion && !(this.meter.refusedImage && priceVersion))
          throw new SandboxError('state_conflict', 'Cannot resize a workspace in place');
      }
      if (priceVersion !== undefined) {
        const profile = workspaceProfile(priceVersion);
        const image = this.ctx.container?.images.workspace;
        if (!profile || paidMs % WORKSPACE_SLICE_MS)
          throw new SandboxError('sandbox_unavailable', 'The workspace rate or image is unavailable');
        const refused = !image || profile.image !== this.imageDigest(image);
        // Persist a zero-use receipt before any reservation, or on a legacy caller's first
        // rejected payment. Never replace a meter that may have counted work.
        if ((!this.meter || this.meter.refusedImage) && (!paidMs || refused)) {
          this.meter = { ...newMeter(true), priceVersion, ...(refused && { refusedImage: true as const }) };
          await this.ctx.storage.put('meter', this.meter);
          await this.alarmBeforePaidEnd(this.meter.keptUntil);
        }
        if (refused) throw new SandboxError('sandbox_unavailable', 'The workspace rate or image is unavailable');
      }
      if (paidMs > (this.meter?.paidMs ?? 0)) {
        if (this.meter?.final) throw removed();
        this.meter ??= newMeter(true);
        delete this.meter.refusedImage;
        if (priceVersion) this.meter.priceVersion = priceVersion;
        this.meter.paidMs = Math.max(this.meter.paidMs, paidMs);
        this.meter.keptUntil = Date.now() + RETENTION_MS;
        await this.ctx.storage.put('meter', this.meter);
        await this.alarmBeforePaidEnd(this.meter.keptUntil);
      }
      if (!this.meter) {
        throw new SandboxError(
          'not_found',
          'There is no record of the time of this workspace, or it is not kept any more',
        );
      }
      const { keptUntil: _, refusedImage: _refused, ...meter } = this.meter;
      return { ok: true, meter: { ...meter, ...usedUntilNow(this.meter) } };
    } catch (error) {
      return failure(error);
    }
  }

  async output(cursor: OutputCursor | null): Promise<Result<{ output: LiveOutput | null }>> {
    try {
      return { ok: true, output: (await this.liveOutput())?.read(cursor, Date.now()) ?? null };
    } catch (error) {
      return failure(error);
    }
  }

  private async liveOutput(): Promise<OutputBuffer | null> {
    if (this.live === undefined) {
      const destroying = await this.ctx.storage.get('destroying');
      const stored = await this.ctx.storage.get<StoredOutput>('live');
      // Another call may have set it meanwhile.
      if (this.live === undefined) this.live = stored && !destroying ? new OutputBuffer(stored) : null;
    }
    return this.live;
  }

  async destroy(): Promise<Result<object>> {
    this.generation += 1;
    this.live = null;
    // Written first: if this instance dies now, the alarm finds the mark and finishes the work.
    await this.ctx.storage.put('destroying', true);
    await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    // At once, because the rest of the cleanup may need several rounds.
    await this.ctx.storage.delete('live');
    try {
      // Ends the running operation, which the cleanup would otherwise wait for.
      if (this.ctx.container?.running) await this.end(this.ctx.container, 'workspace destroyed');
      await this.serial(() => this.cleanUp());
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  }

  async alarm(): Promise<void> {
    const { generation } = this;
    const now = Date.now();
    let snapshotDue = Number.POSITIVE_INFINITY;
    // A `destroy` that came meanwhile has its own alarm.
    const setAlarm = async (time: number) => {
      if (generation === this.generation)
        await this.ctx.storage.setAlarm(this.beforePaidEnd(Math.min(time, snapshotDue)));
    };
    await this.observe();
    const saving = this.paidLeft() <= SAVE_BEFORE_MS;
    this.savingAtPaidEnd = saving;
    // Set before any work: if this object ends itself below, it can set no alarm any more, and the
    // platform repeats a failed one only a few times. Every way out replaces or deletes it.
    await setAlarm(now + RETRY_MS);
    try {
      if (await this.ctx.storage.get('destroying')) return await this.serial(() => this.cleanUp());
      const ledger = await this.ctx.storage.get<Ledger>('ledger');
      snapshotDue = snapshotDeadline(ledger);
      if (
        ledger?.priceVersion &&
        (await this.ctx.storage.get<{ job: { state: string } }>('activeJob'))?.job.state === 'running'
      ) {
        const next = await this.serial(() => this.jobs.check(saving));
        if (next !== undefined) {
          await setAlarm(next);
          return;
        }
      }
      if (snapshotDue <= now) {
        // Let cancellation and paid shutdown proceed even if the snapshot API is unavailable.
        snapshotDue = now + RETRY_MS;
        if (!saving && this.busy === 0) {
          await this.serial(async () => {
            const current = await this.ctx.storage.get<Ledger>('ledger');
            if (current && snapshotDeadline(current) <= Date.now()) {
              try {
                await this.removeSnapshots(current);
                snapshotDue = Number.POSITIVE_INFINITY;
              } catch {
                // Deletion is idempotent. The next alarm retries the remaining IDs.
              }
            }
          });
        }
      }
      const used = await this.ctx.storage.get<number>('lastUsed');
      const lastUsed = used ?? now;
      const running = this.ctx.container?.running === true;
      const nextRound = () => setAlarm(Math.max(lastUsed + this.idleMs, Date.now() + RETRY_MS));
      if (saving) {
        await this.stopAtPaidEnd();
        // It goes on when more was paid meanwhile.
        if (this.paidLeft() < Number.POSITIVE_INFINITY) await nextRound();
        else await setAlarm(lastUsed + RETENTION_MS);
      } else if (!running && this.busy === 0 && (used === undefined || this.meter?.final)) {
        // Destroyed, or paid for and never used: at most the record of its time is left.
        await this.serial(async () => {
          if (this.meter && now < this.meter.keptUntil) return await setAlarm(this.meter.keptUntil);
          // In one step, so a payment that comes now begins a new record instead of losing this one.
          this.meter = null;
          await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);
        });
      } else if (this.busy > 0 || (running && now - lastUsed < this.idleMs)) {
        // Keeps when the container last answered, for the case that this object restarts during a long command.
        if (this.meter && this.meter.startedAt !== null) await this.ctx.storage.put('meter', this.meter);
        await nextRound();
      } else if (running) {
        await this.untilPaidEnd(this.serial(() => this.parkIdle()));
        await setAlarm(lastUsed + RETENTION_MS);
      } else if (now - lastUsed >= RETENTION_MS) {
        await this.destroy();
      } else {
        await setAlarm(lastUsed + RETENTION_MS);
      }
    } catch (error) {
      console.warn('workspace maintenance failed; it will be retried', failure(error).error.code);
      await setAlarm(Date.now() + RETRY_MS);
    } finally {
      this.savingAtPaidEnd = false;
    }
  }

  /** Production reports an image as `…@sha256:…`; local development as a tag, which proves nothing. */
  protected imageDigest(image: string): string | null {
    return /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1] ?? null;
  }

  /** Off unless this Worker can also delete what it creates. */
  protected snapshotsEnabled(): boolean {
    const { NATIVE_SNAPSHOTS, CLOUDFLARE_ACCOUNT_ID, SNAPSHOT_API_TOKEN } = this.env;
    return NATIVE_SNAPSHOTS === 'on' && Boolean(CLOUDFLARE_ACCOUNT_ID && SNAPSHOT_API_TOKEN);
  }

  protected async deleteSnapshot(id: string): Promise<boolean> {
    const { CLOUDFLARE_ACCOUNT_ID: accountId, SNAPSHOT_API_TOKEN: token } = this.env;
    return Boolean(accountId && token) && deleteSnapshot({ accountId: accountId ?? '', token: token ?? '' }, id);
  }

  private container(): Container {
    if (!this.ctx.container) throw new SandboxError('sandbox_unavailable', 'This deployment has no containers');
    return this.ctx.container;
  }

  /**
   * Waits for the answer to a call that controls the container. The platform may run these calls one
   * after another, as local workerd does, and then one whose answer is lost blocks all later ones,
   * `destroy` included. Only a new object gets a new connection, so this one ends; what it stored stays.
   */
  private answered<T>(call: Promise<T>, milliseconds = this.answerMs): Promise<T> {
    return within(milliseconds, call, () => this.ctx.abort('the container stopped answering'));
  }

  private readonly orEnd: Wait = (call) => this.answered(call);

  private async end(container: Container, reason: string, failedSetup = false): Promise<void> {
    await this.observe();
    const startedAt = this.meter?.startedAt ?? null;
    await this.preview.close(ENDS[reason] ?? 'container_lost');
    this.changing += 1;
    try {
      await this.answered(container.destroy(reason), DESTROY_MS);
    } finally {
      this.changing -= 1;
    }
    // Another call may have ended it first, and a new container may run by now.
    if (this.meter?.startedAt !== startedAt) return;
    await this.preview.lost();
    this.ended = true;
    await this.stopCounting(failedSetup ? 'setup' : null);
  }

  /**
   * Ends a container whose setup failed, also one that did not even start. `earlier` is when the container
   * before it started: its time was no failed setup.
   */
  private async discard(earlier: number | null): Promise<void> {
    const own = this.meter?.startedAt !== earlier;
    if (this.container().running) await this.end(this.container(), 'setup failed', own);
    else await this.stopCounting(own ? 'setup' : 'lost');
  }

  /**
   * Brings the record of the time in line with the container. What cannot be known is counted up to now or
   * marked as incomplete, never left out.
   */
  private async observe(): Promise<void> {
    if (this.meter === undefined) {
      const stored = await this.ctx.storage.get<StoredMeter>('meter');
      // Such a workspace is older than the counting.
      const uncounted = !stored && (await this.ctx.storage.get('ledger')) !== undefined;
      if (this.meter === undefined) this.meter = stored ?? (uncounted ? newMeter(false) : null);
    }
    const { startedAt = null, seenAt = null, complete } = this.meter ?? {};
    if (complete && startedAt !== null && Date.now() < (seenAt ?? 0)) {
      // The clock went back, and nothing says by how much.
      Object.assign(this.meter ?? {}, { complete: false });
      await this.ctx.storage.put('meter', this.meter);
    }
    if (this.changing > 0) return;
    const running = this.ctx.container?.running === true;
    if (!running) await this.stopCounting('lost');
    else if (!this.ended && (this.meter?.startedAt ?? null) === null) {
      const now = Date.now();
      this.meter ??= newMeter(false);
      Object.assign(this.meter, { startedAt: now, seenAt: now, complete: false });
      await this.ctx.storage.put('meter', this.meter);
    }
  }

  private async stopCounting(failed: 'setup' | 'lost' | null): Promise<void> {
    if (!this.meter || this.meter.startedAt === null) return;
    Object.assign(this.meter, usedUntilNow(this.meter, failed), { startedAt: null });
    await this.ctx.storage.put('meter', this.meter);
  }

  private seen(): void {
    if (this.meter && this.meter.startedAt !== null) {
      this.meter.seenAt = Math.max(this.meter.seenAt ?? 0, Date.now());
    }
  }

  /** How long the running container is still paid for. Without a limit, or a container, there is no end. */
  private paidLeft(): number {
    if (!this.meter || this.meter.paidMs === 0 || this.meter.startedAt === null) return Number.POSITIVE_INFINITY;
    return this.meter.paidMs - usedUntilNow(this.meter).usedMs;
  }

  /** `time`, or the moment before it when the paid time asks for something. */
  private beforePaidEnd(time: number): number {
    const now = Date.now();
    const left = this.paidLeft();
    if (left > SAVE_BEFORE_MS) return Math.min(time, now + left - SAVE_BEFORE_MS);
    if (!this.savingAtPaidEnd) return now;
    return left > END_BEFORE_MS ? Math.min(time, now + left - END_BEFORE_MS) : time;
  }

  /** Moves the alarm forward if the paid time needs it earlier. */
  private async alarmBeforePaidEnd(withoutAlarm: number): Promise<void> {
    const { generation } = this;
    const alarm = await this.ctx.storage.getAlarm();
    const due = this.beforePaidEnd(alarm ?? withoutAlarm);
    // A `destroy` that came meanwhile has its own alarm.
    if (generation === this.generation && (alarm === null || due < alarm)) await this.ctx.storage.setAlarm(due);
  }

  /** Saves once and stops the container, whatever it is doing. It goes on only if that fails and more was paid. */
  private async stopAtPaidEnd(): Promise<void> {
    if (this.paidLeft() > END_BEFORE_MS) {
      // Takes its place in the queue first, so no command that comes now gets before it.
      await this.preview.close('paid_time');
      const saved = this.serial(() => this.park('paid_time'));
      for (const commandId of [...this.commands.keys()]) void this.endCommand(commandId, 'unpaid');
      await this.untilPaidEnd(saved).catch(() => console.warn('the change was not saved before the paid time ended'));
    }
    if (this.paidLeft() <= SAVE_BEFORE_MS) await this.end(this.container(), 'paid time ends');
  }

  /** Waits for `work`, but ends the container when its paid time is nearly over. */
  private async untilPaidEnd(work: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setInterval> | undefined;
    const over = new Promise<'over'>((resolve) => {
      timer = setInterval(() => {
        if (this.paidLeft() <= END_BEFORE_MS) resolve('over');
      }, 1_000);
    });
    const first = await Promise.race([work, over]).finally(() => clearInterval(timer));
    if (first === 'over') await this.end(this.container(), 'paid time ends');
  }

  /** `running` can lag behind a container that was lost. */
  private async responds(wait: Wait = briefly): Promise<boolean> {
    try {
      // As root: a preview server could stop a probe of its own user, and the container would pass for lost.
      const probe = await wait(this.container().exec(['true'], { cwd: '/', user: 'root', env: {}, stderr: 'ignore' }));
      const answers = (await within(GRACE_MS, probe.exitCode)) === 0;
      if (answers) this.seen();
      return answers;
    } catch {
      return false;
    }
  }

  /** Stops the container if this object is gone for so long that its own idle alarm did not run. */
  private keepAlive(container: Container, wait: Wait): Promise<void> {
    return wait(container.setInactivityTimeout(this.idleMs + 10 * RETRY_MS));
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    this.busy += 1;
    const result = this.tail.then(work).finally(() => {
      this.busy -= 1;
    });
    this.tail = result.catch(() => {});
    return result;
  }

  private async operation<T extends object>(work: () => Promise<T>): Promise<Result<T>> {
    const { generation } = this;
    const touch = async () => {
      if (generation !== this.generation) throw stopped();
      await this.observe();
      if (generation !== this.generation) throw stopped();
      const now = Date.now();
      await this.ctx.storage.put('lastUsed', now);
      // Keeps when the container last answered.
      if (this.meter && this.meter.startedAt !== null) await this.ctx.storage.put('meter', this.meter);
      await this.ctx.storage.delete('saveAttempts');
      const expiry = snapshotDeadline(await this.ctx.storage.get<Ledger>('ledger'));
      if (generation !== this.generation) throw stopped();
      const nextJob = this.meter?.priceVersion
        ? await this.ctx.storage.get<{ job: { state: string; deadlineAt: number } }>('activeJob')
        : undefined;
      const due = nextJob?.job.state === 'running' ? Math.min(now + 30_000, nextJob.job.deadlineAt) : Infinity;
      await this.ctx.storage.setAlarm(this.beforePaidEnd(Math.min(now + this.idleMs, Math.max(now, expiry), due)));
    };
    try {
      const value = await this.serial(async () => {
        if (await this.ctx.storage.get('destroying')) {
          throw new SandboxError('sandbox_unavailable', 'This workspace is being removed');
        }
        await touch();
        try {
          await this.preview.settle();
          return await work();
        } finally {
          await touch();
        }
      });
      return { ok: true, ...value };
    } catch (error) {
      return failure(error);
    }
  }

  private async readyLedger(): Promise<Ledger> {
    const ledger = await this.ctx.storage.get<Ledger>('ledger');
    if (!ledger?.ready || !this.container().running) throw stopped();
    if (ledger.priceVersion) await this.jobs.idle();
    return ledger;
  }

  /** Repeated, because the command may not have started yet when the first round runs. */
  private async reapUntilGone(commandId: string): Promise<void> {
    const container = this.container();
    while (this.commands.has(commandId) && container.running) {
      const options = { cwd: '/', user: USER, env: {}, stderr: 'ignore' } as const;
      const server = await this.preview.spared();
      const argv = server ? ['sh', '-c', REAP_SPARING, 'sh', String(server.sid), server.since] : ['sh', '-c', REAP];
      const { exitCode } = await this.answered(container.exec(argv, options));
      await within(GRACE_MS, exitCode);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Brings up a container with the workspace in it, or leaves none behind. */
  private async restore(ledger: Ledger, image: string, checkpoint: Checkpoint | null, saved: Uint8Array | null) {
    const { parked, target } = ledger;
    const earlier = this.meter?.startedAt ?? null;
    // Work parked after the checkpoint was taken already contains it.
    const useParked = parked !== null && (parked.untouched || !checkpoint || parked.at > checkpoint.createdAt);
    const expected = checkpoint?.patch ?? null;
    if (!useParked && checkpoint && this.canUseSnapshot(ledger, checkpoint)) {
      try {
        await this.boot({ containerSnapshot: { id: checkpoint.snapshotId ?? '' } });
        const actual = await this.capture(ledger);
        if (actual.byteLength === (expected?.bytes ?? 0) && (!expected || (await sha256(actual)) === expected.sha256)) {
          return 'snapshot' as const;
        }
        console.warn('the snapshot does not match its patch; using the patch');
      } catch {
        console.warn('the snapshot could not be restored; using the patch');
      }
      await this.discard(earlier);
    }
    const local = useParked ? await this.parkedPatch(parked) : null;
    const untouched = local !== null && parked?.untouched === true && parked.sha256 !== undefined;
    let patch: Uint8Array = new Uint8Array();
    if (local) patch = local;
    else if (useParked || expected) {
      // A damaged local copy may fall back to an independently verified checkpoint, never an empty tree.
      if (
        !expected ||
        !saved ||
        (useParked && !saved.byteLength) ||
        saved.byteLength > MAX_CONTENT_BYTES ||
        saved.byteLength !== expected.bytes ||
        (await sha256(saved)) !== expected.sha256 ||
        !canKeepPatch(saved)
      ) {
        throw new SandboxError('checkpoint_invalid', 'The saved patch is missing, damaged or unsafe to restore');
      }
      patch = saved;
    }
    try {
      await this.boot({ image });
      if (target) {
        const url = `https://${REPOSITORY_HOST}/${target.repository}.git`;
        // Only pristine image checkout gets this route. Restored snapshots and patches never do.
        const confined = ledger.capabilities.includes('tools.read');
        try {
          if (confined) await this.bindNetwork(ledger, undefined, true);
          await this.script(
            CHECKOUT,
            [url, target.baseSha],
            'The repository could not be checked out at the base commit',
          );
        } finally {
          if (confined) await this.bindNetwork(ledger);
        }
      } else await this.script('git init -q .', [], 'The workspace could not be created');
      if (patch.byteLength === 0) return untouched ? ('parked' as const) : ('fresh' as const);
      await this.script(APPLY, [baseOf(ledger)], 'The saved patch does not apply to the base commit', patch);
      return untouched ? ('parked' as const) : ('patch' as const);
    } catch (error) {
      await this.discard(earlier);
      throw error;
    }
  }

  /**
   * Only a snapshot this workspace took itself, of the same image. The platform would restore any
   * snapshot of the class, so this check is what keeps workspaces apart.
   */
  private canUseSnapshot(ledger: Ledger, checkpoint: Checkpoint): boolean {
    const { snapshots, imageDigest } = ledger;
    const own = snapshots.find(({ id }) => id === checkpoint.snapshotId);
    if (
      ledger.priceVersion ||
      !this.snapshotsEnabled() ||
      !own ||
      !imageDigest ||
      Date.now() >= snapshotDeadline(ledger)
    )
      return false;
    return own.imageDigest === imageDigest && checkpoint.imageDigest === imageDigest;
  }

  private async boot(source: { image: string } | { containerSnapshot: { id: string } }): Promise<void> {
    const { generation } = this;
    const container = this.container();
    if (container.running) await this.end(container, 'replaced');
    else await this.observe();
    if (await this.ctx.storage.get('destroying')) throw stopped();
    this.meter ??= newMeter(true);
    const { meter } = this;
    if (meter.paidMs > 0 && meter.paidMs - meter.usedMs <= SAVE_BEFORE_MS) {
      throw new SandboxError('budget_exhausted', 'The paid time of this workspace is too short to start it');
    }
    this.answerMs = SETUP_MS;
    this.changing += 1;
    try {
      // On disk first: after a crash the time is counted from here, even if nothing was started.
      const now = Date.now();
      const { seenAt } = meter;
      Object.assign(meter, { startedAt: now, seenAt: now, final: false });
      await this.ctx.storage.put('meter', meter);
      // The setup may last longer than the paid time, and this object may end during it.
      if (meter.paidMs > 0) await this.alarmBeforePaidEnd(now + this.idleMs);
      await this.ctx.storage.sync();
      // What ran in an earlier container is gone with it.
      await this.preview.close('container_lost');
      await this.preview.lost();
      // A `destroy` that came meanwhile found no container to end. Nothing may wait between this and the start.
      if (generation !== this.generation) {
        Object.assign(meter, { startedAt: null, seenAt });
        await this.ctx.storage.put('meter', meter);
        throw stopped();
      }
      container.start({
        ...source,
        instance: workspaceProfile(meter.priceVersion)?.instance ?? 'standard-1',
        entrypoint: ENTRYPOINT,
        enableInternet: false,
      });
      this.ended = false;
    } finally {
      this.changing -= 1;
    }
    await this.keepAlive(container, this.orEnd);
    this.seen();
  }

  /** Work that cannot be saved is not worth paying for without an end. */
  private async parkIdle(): Promise<void> {
    const attempts = (await this.ctx.storage.get<number>('saveAttempts')) ?? 0;
    if (attempts < SAVE_ATTEMPTS) {
      // Stored first, because an attempt that gets no answer ends this object.
      await this.ctx.storage.put('saveAttempts', attempts + 1);
      return await this.park('idle');
    }
    console.warn('idle workspace stopped without saving; the last checkpoint remains');
    // Nothing is asked of the container before this, because an unanswered call may block this one.
    await this.preview.close('idle');
    await this.end(this.container(), 'stopped');
  }

  /** Saves the change in this object and stops the container. */
  private async park(reason: PreviewCloseReason): Promise<void> {
    const container = this.container();
    if (!container.running) return;
    // For good, not paused: nothing of a preview outlives its container.
    await this.preview.stop(reason);
    const ledger = await this.ctx.storage.get<Ledger>('ledger');
    if (ledger?.ready) {
      const patch = await this.capture(ledger);
      const chunks = Math.ceil(patch.byteLength / CHUNK_BYTES);
      const parked = {
        at: Date.now(),
        chunks,
        untouched: true,
        version: 1,
        bytes: patch.byteLength,
        sha256: await sha256(patch),
      } as const;
      const entries: Record<string, unknown> = {
        ledger: { ...ledger, ready: false, parked } satisfies Ledger,
      };
      for (let i = 0; i < chunks; i++) entries[`patch:${i}`] = patch.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      // Earlier versions could have left chunks beyond the recorded end. Write and delete in
      // the same turn so Durable Object storage commits them atomically with the manifest.
      const stale = Array.from({ length: MAX_CHUNKS - chunks }, (_, i) => `patch:${chunks + i}`);
      await Promise.all([this.ctx.storage.put(entries), stale.length && this.ctx.storage.delete(stale)]);
    }
    await this.end(container, 'stopped');
  }

  private async parkedPatch(parked: NonNullable<Ledger['parked']>): Promise<Uint8Array | null> {
    const { chunks, bytes, sha256: digest } = parked;
    if (!Number.isSafeInteger(parked.at) || parked.at < 0) return null;
    if (!Number.isSafeInteger(chunks) || chunks < 0 || chunks > MAX_CHUNKS) return null;
    const keys = Array.from({ length: chunks }, (_, i) => `patch:${i}`);
    const parts = chunks ? await this.ctx.storage.get<Uint8Array>(keys) : new Map<string, Uint8Array>();
    const ordered: Uint8Array[] = [];
    for (const key of keys) {
      const part = parts.get(key);
      if (!(part instanceof Uint8Array) || !part.byteLength || part.byteLength > CHUNK_BYTES) return null;
      if (ordered.length < chunks - 1 && part.byteLength !== CHUNK_BYTES) return null;
      ordered.push(part);
    }
    const patch = concat(ordered);
    const legacy = parked.version === undefined && bytes === undefined && digest === undefined;
    if (!legacy && (parked.version !== 1 || patch.byteLength !== bytes || (await sha256(patch)) !== digest))
      return null;
    return canKeepPatch(patch) ? patch : null;
  }

  private async cleanUp(): Promise<void> {
    this.live = null;
    if (this.ctx.container?.running) await this.end(this.ctx.container, 'workspace destroyed');
    await this.observe();
    this.meter ??= newMeter(false);
    if (!this.meter.final) {
      // Also closes the count while another call still waits to hear that the container ended.
      const total = usedUntilNow(this.meter);
      Object.assign(this.meter, total, { startedAt: null, final: true, keptUntil: Date.now() + RETENTION_MS });
      await this.ctx.storage.put('meter', this.meter);
    }
    const ledger = await this.ctx.storage.get<Ledger>('ledger');
    if (ledger) await this.removeSnapshots(ledger);
    // Everything but the record of the time goes. It has no content, answers how long the containers ran,
    // and refuses a paid start that comes too late.
    const keys = [...(await this.ctx.storage.list()).keys()].filter((key) => key !== 'meter' && key !== 'destroying');
    for (let i = 0; i < keys.length; i += 100) await this.ctx.storage.delete(keys.slice(i, i + 100));
    // Keep the destruction fence until every batch has been removed, even across eviction.
    await this.ctx.storage.delete('destroying');
    await this.ctx.storage.setAlarm(this.meter.keptUntil);
  }

  private async removeSnapshots(ledger: Ledger) {
    // If a shorter window or a late ID cut the chain short, deleting that entry first must
    // never make any surviving parent eligible for restore again. Persist this with each removal.
    const deadline = snapshotDeadline(ledger);
    for (const item of ledger.snapshots) item.expiresAt = deadline;
    // Newest first, because a snapshot cannot be deleted while a later one builds on it. A refused one does
    // not hold up the others: an id that came late is listed as the newest although a later snapshot may
    // build on it. It is tried again in the next round.
    for (const { id } of ledger.snapshots.toReversed()) {
      if (!(await this.deleteSnapshot(id))) continue;
      ledger.snapshots = ledger.snapshots.filter((snapshot) => snapshot.id !== id);
      await this.ctx.storage.put('ledger', ledger);
    }
    if (ledger.snapshots.length) {
      throw new SandboxError('sandbox_unavailable', 'A snapshot is not deleted yet; cleanup continues by itself');
    }
  }

  /** A snapshot whose id came after the wait for it had ended. */
  private async recordLate(before: Ledger, snapshot: Ledger['snapshots'][number]): Promise<void> {
    const ledger = await this.ctx.storage.get<Ledger>('ledger');
    if (ledger) {
      ledger.snapshots.push(snapshot);
      await this.ctx.storage.put('ledger', ledger);
      const alarm = await this.ctx.storage.getAlarm();
      await this.ctx.storage.setAlarm(Math.min(alarm ?? Infinity, Math.max(Date.now(), snapshotDeadline(ledger))));
      return;
    }
    // The workspace is gone, so its removal goes on with what was missing.
    await this.ctx.storage.put({ destroying: true, ledger: { ...before, ready: false, snapshots: [snapshot] } });
    await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    await this.cleanUp();
  }

  private async capture(ledger: Ledger): Promise<Uint8Array> {
    const patch = await this.script(CAPTURE, [baseOf(ledger)], 'The change could not be read');
    if (!canKeepPatch(patch)) {
      throw new SandboxError(
        'invalid_request',
        'The patch could not be cleared of possible credentials. Check your changes',
      );
    }
    return patch;
  }

  private async script(program: string, args: string[], problem: string, stdin?: Uint8Array): Promise<Uint8Array> {
    const argv = ['sh', '-c', program, 'sh', ...args];
    const result = await this.run(argv, {
      cwd: ROOT,
      timeoutMs: SETUP_MS,
      maxBytes: MAX_CONTENT_BYTES,
      stderr: 'ignore',
      stdin,
    });
    if (result.exitCode === EXIT.nested) {
      throw new SandboxError(
        'invalid_request',
        'The workspace contains a nested Git repository, which cannot be saved',
      );
    }
    if (result.exitCode === EXIT.unreadable) {
      throw new SandboxError('invalid_request', 'A file or folder is not readable, so the change cannot be saved');
    }
    if (result.truncated) throw tooLarge();
    if (result.exitCode !== 0) {
      console.warn('workspace script failed', result.exitCode);
      throw new SandboxError('sandbox_unavailable', problem);
    }
    return result.output;
  }

  /** Runs a file program, which resolves `path` inside the workspace. */
  private async files(program: string, path: string, args: string[] = [], stdin?: Uint8Array): Promise<Uint8Array> {
    if (path === '' || /[\0\n]/.test(path)) throw new SandboxError('invalid_request', 'The path is not valid');
    const { exitCode, output } = await this.run(['sh', '-c', program, 'sh', ROOT, path, ...args], {
      cwd: ROOT,
      timeoutMs: SETUP_MS,
      maxBytes: MAX_CONTENT_BYTES,
      stderr: 'ignore',
      stdin,
    });
    if (exitCode === 0) return output;
    if (exitCode === EXIT.missing) throw new SandboxError('not_found', 'No such file or directory');
    if (exitCode === EXIT.outside) throw new SandboxError('invalid_request', 'The path is outside the workspace');
    if (exitCode === EXIT.notAFile) throw new SandboxError('invalid_request', 'The path is not a regular file');
    if (exitCode === EXIT.tooLarge) throw tooLarge();
    throw new SandboxError('invalid_request', 'The file could not be read or written');
  }

  private async directory(cwd: string | undefined): Promise<string> {
    return cwd === undefined ? ROOT : new TextDecoder().decode(await this.files(DIRECTORY, cwd));
  }

  private async run(argv: readonly string[], options: RunOptions): Promise<Finished> {
    const { cwd, timeoutMs, maxBytes, stderr, stdin } = options;
    const server = await this.preview.spared();
    if (options.current && !options.current()) throw stopped();
    const wrapper = server ? [RUN_SPARING, 'sh', String(server.sid), server.since] : [RUN, 'sh'];
    const started = Date.now();
    const command = this.container().exec(['sh', '-c', ...wrapper, String(timeoutMs / 1000), ...argv], {
      cwd,
      user: USER,
      env: COMMAND_ENV,
      stderr,
      ...(stdin ? { stdin: new Blob([new Uint8Array(stdin)]).stream() } : {}),
    });
    const process = await this.answered(command);
    this.answerMs = GRACE_MS;
    this.seen();
    const kept: Uint8Array[] = [];
    let room = maxBytes;
    let truncated = false;
    const finish = async () => {
      const reader = process.stdout?.getReader();
      // Reads to the end even when full, because a command blocks on a pipe nobody reads.
      for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
        this.seen();
        options.onOutput?.(next.value);
        const part = next.value.subarray(0, room);
        truncated ||= part.byteLength < next.value.byteLength;
        room -= part.byteLength;
        if (part.byteLength > 0) kept.push(part);
      }
      return process.exitCode;
    };
    // The container enforces the limit; this one ends the wait when the container itself is gone.
    const exitCode = await within(timeoutMs + GRACE_MS, this.whileRunning(finish()));
    options.onExit?.();
    // A lost container reports its commands as killed, which must not pass for their own result.
    if (exitCode > 128) {
      if (await this.hasEnded()) throw stopped();
      if (!(await this.responds(this.orEnd))) throw stopped();
    } else this.seen();
    // 124 and 137 come from `timeout`, but a command may also use them for itself.
    const timedOut = (exitCode === 124 || exitCode === 137) && Date.now() - started >= timeoutMs;
    return { exitCode, output: concat(kept), truncated, timedOut };
  }

  /**
   * Whether the container ends now. Asked before a probe, because a command that is started in a
   * container that is just ending may never get an answer.
   */
  private async hasEnded(): Promise<boolean> {
    const container = this.container();
    for (let waited = 0; container.running && waited < END_REPORT_MS; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return !container.running;
  }

  /** Ends the wait for a command soon after its container is gone, also when nobody reports its end. */
  private whileRunning<T>(command: Promise<T>): Promise<T> {
    const container = this.container();
    let lastSeen = Date.now();
    let timer: ReturnType<typeof setInterval> | undefined;
    const lost = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        if (container.running) lastSeen = Date.now();
        else if (Date.now() - lastSeen >= GRACE_MS) reject(stopped());
      }, 1_000);
    });
    return Promise.race([command, lost]).finally(() => clearInterval(timer));
  }
}

function checkedTarget({ target, installationId, capabilities }: OpenRequest): RepositoryTarget | null {
  if (installationId !== null && !(Number.isSafeInteger(installationId) && installationId > 0)) {
    throw new SandboxError('invalid_request', 'The GitHub installation is not valid');
  }
  if (!target) return null;
  const parsed = RepositoryTargetSchema.safeParse(target);
  if (!parsed.success || parsed.data.repository.split('/').some((part) => /^\.+$/.test(part))) {
    throw new SandboxError('invalid_request', 'The repository target is not valid');
  }
  if (!capabilities.includes('repo.read')) {
    throw new SandboxError('capability_denied', 'This workspace may not read a repository');
  }
  return parsed.data;
}

function sameTarget(a: RepositoryTarget | null, b: RepositoryTarget | null): boolean {
  return (
    a?.repositoryId === b?.repositoryId &&
    a?.baseSha === b?.baseSha &&
    a?.repository.toLowerCase() === b?.repository.toLowerCase()
  );
}

function baseOf({ target }: Ledger): string {
  return target?.baseSha ?? EMPTY_TREE;
}

function stopped(): SandboxError {
  return new SandboxError('sandbox_unavailable', 'The workspace is not running; open it again');
}

function removed(): SandboxError {
  return new SandboxError('state_conflict', 'This workspace was removed and cannot be used again');
}

function newMeter(complete: boolean): StoredMeter {
  const keptUntil = Date.now() + RETENTION_MS;
  return { paidMs: 0, usedMs: 0, platformMs: 0, startedAt: null, seenAt: null, final: false, complete, keptUntil };
}

/** The totals with the container that runs now, whose time may have `failed` as a setup or since its last answer. */
function usedUntilNow(meter: StoredMeter, failed: 'setup' | 'lost' | null = null) {
  if (meter.startedAt === null) return { usedMs: meter.usedMs, platformMs: meter.platformMs };
  // The clock may go back, but the container ran at least until its last answer.
  const now = Math.max(Date.now(), meter.seenAt ?? 0);
  const ran = Math.max(0, now - meter.startedAt);
  const usedMs = meter.usedMs + ran;
  const unpaid = meter.paidMs > 0 ? usedMs - meter.paidMs : 0;
  const lost = failed === 'setup' ? ran : failed === 'lost' ? now - (meter.seenAt ?? meter.startedAt) : 0;
  return { usedMs, platformMs: meter.platformMs + Math.min(ran, Math.max(0, lost, unpaid)) };
}

async function within<T>(milliseconds: number, work: Promise<T>, onLimit?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onLimit?.();
      reject(stopped());
    }, milliseconds);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

const briefly: Wait = (call) => within(GRACE_MS, call);

function commandCancelled(): SandboxError {
  return new SandboxError('cancelled', 'The command was cancelled');
}

function paidTimeOver(): SandboxError {
  return new SandboxError('budget_exhausted', 'The paid time of this workspace ended, so the command was stopped');
}

function tooLarge(): SandboxError {
  return new SandboxError('invalid_request', `The content is larger than ${MAX_CONTENT_BYTES} bytes`);
}

/** Only messages written here cross the boundary; anything else could quote workspace content. */
function failure(error: unknown): Extract<Result<object>, { ok: false }> {
  if (error instanceof SandboxError) return { ok: false, error: error.error };
  console.warn('the container stopped responding');
  return refuse('sandbox_unavailable', 'The workspace stopped responding; open it again');
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.byteLength;
  }
  return whole;
}

async function sha256(content: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(content)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function webSocketPair() {
  const pair = new WebSocketPair();
  return {
    server: pair[1] as unknown as Socket,
    answer: (headers: Headers) => new Response(null, { status: 101, webSocket: pair[0], headers } as ResponseInit),
  };
}

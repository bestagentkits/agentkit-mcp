import { closeSync, constants, existsSync, fchmodSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConsoleAssets } from '@agentkit-mcp/console';
import {
  builtinSkillFiles,
  collectorPolicyOf,
  createGatewayApp,
  createGatewayModule,
  createStaticSkillProvider,
  createSwarmModule,
  DEFAULT_MODULES,
  type GatewayConfig,
  type GatewayMaintenanceResult,
  type GatewayPurgeResult,
  type ModuleServices,
  PURGE_AUDIT_ROUNDS,
  PURGE_COUNTER_ROUNDS,
  parseConfig,
  sqlAuditSink,
  swarmRuntimeOverHttps,
  UNBOUNDED_RUN_BUDGET,
  withSkillxSkills,
} from '@agentkit-mcp/core';
import { createFsArtifactStorage } from '@agentkit-mcp/core/fs-storage';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { clientAddressOf } from './client-address.js';
import { databaseRuntime } from './database-runtime.js';
import { parseNodeOptions, withoutEmptyValues } from './options.js';
import { type BaseLookup, createPinnedFetch } from './pinned-egress.js';

/**
 * MCP Events webhook deliveries one Node maintenance run attempts: Node has no per-invocation
 * budget, and 25 deliveries of at most two 5-second waits each fit well inside the 15-minute timer.
 */
export const NODE_EVENT_DELIVERIES_PER_RUN = 25;

/** Fallback version when `APP_VERSION` is unset; matches the Worker adapter. */
export const VERSION = '0.0.0-development';

export interface NodeGateway {
  app: ReturnType<typeof createGatewayApp>;
  config: GatewayConfig;
  /**
   * Deletes expired audit events, payloads and rate limit counters. Present only when the gateway
   * module is enabled and available; the server runs it on a timer.
   */
  purgeExpired?: () => Promise<GatewayPurgeResult>;
  /**
   * One scheduled maintenance run, the same the Worker cron performs: purge expired data (at the
   * full purge size, not the Workers Free one), then refresh due upstream catalogs (at most
   * `SCHEDULED_REFRESH_LIMIT`). Present only when the gateway
   * module is enabled and available; the server runs it on a timer.
   */
  runScheduled?: () => Promise<GatewayMaintenanceResult>;
  /** Closes the database and pooled upstream connections. Call it only after serving stopped. */
  close(): void;
}

export interface NodeGatewayOptions {
  /** DNS lookup behind the connect-time address check of outbound requests (tests stub it). */
  lookup?: BaseLookup;
  /**
   * Receives every tool call's work and every immediate MCP Events delivery, so shutdown can wait
   * for calls whose stream was cancelled and for attempts in flight.
   */
  trackWork?: (work: Promise<unknown>) => void;
}

/** Scheduled runs never authenticate a request; module routes are not mounted on this path. */
const noRequestAuth: ModuleServices['authenticate'] = async () =>
  Response.json({ error: { code: 'unauthorized', message: 'Not available to scheduled runs' } }, { status: 401 });

function lookupOption(options: NodeGatewayOptions) {
  return options.lookup ? { lookup: options.lookup } : {};
}

/**
 * The same gateway the Worker serves, wired to Node: configuration from the environment through the
 * core `parseConfig`, the built-in skills plus any configured SkillX pins, and `node:sqlite` as the
 * gateway store. Throws on invalid configuration; error messages never echo secret values.
 */
export async function createNodeGateway(
  env: Record<string, string | undefined>,
  options: NodeGatewayOptions = {},
): Promise<NodeGateway> {
  const vars = withKeyringFile(withoutEmptyValues(env));
  const config = parseConfig(vars, { version: VERSION });
  const { databasePath, artifactsDir } = parseNodeOptions(vars);
  // Created (owner-only) before the database opens, so a bad ARTIFACTS_DIR fails startup cleanly.
  const artifactStorage = artifactsDir ? await createFsArtifactStorage(artifactsDir) : undefined;
  // SkillX registry requests get the same connect-time address check as upstreams, always without
  // the private-network opt-in: the registry is a public service. A long-lived process keeps
  // background refreshes alive on its own, so no onRefresh is needed.
  const builtin = await createStaticSkillProvider(builtinSkillFiles(config));
  // The console bundle ships inside the build; without it the console pages answer 503.
  const consoleAssets = config.consoleEnabled ? await loadConsoleAssets() : undefined;
  if (config.consoleEnabled && !consoleAssets) {
    console.warn('CONSOLE_ENABLED is on but this build has no console bundle; /console answers 503');
  }
  const registryEgress = createPinnedFetch({}, lookupOption(options));
  const skills = withSkillxSkills(builtin, config.skillx, { fetch: registryEgress.fetch });
  // Upstream connections go through the SSRF guard on top of a fetch that pins every socket to an
  // address the same policy allows, closing the gap between the DNS check and the connection.
  const egress = createPinnedFetch(
    { allowPrivateNetworks: config.upstreamAllowPrivateNetworks },
    // A long tool call may be silent for minutes; the gateway's own deadline ends every request.
    { ...lookupOption(options), patient: true },
  );
  // MCP Events webhooks, artifact pulls, rerank model providers and subscription providers get their own pinned connections
  // that always refuse private addresses: their destinations are public only, so the upstream
  // private-network opt-in must not reach them.
  const publicEgress = createPinnedFetch({}, lookupOption(options));
  // OTLP export pins every connection under the collector policy: public addresses, or the loopback
  // collector the operator configured.
  const telemetryEgress = createPinnedFetch(
    { allowPrivateNetworks: collectorPolicyOf(config).allowPrivateNetworks === true },
    lookupOption(options),
  );
  // A committed event's deliveries are attempted right after the commit; the process outlives the
  // request, and the tracker (when given) lets shutdown wait for the attempt.
  const gatewayModule = createGatewayModule({
    databaseRuntime,
    fetch: egress.fetch,
    eventsFetch: publicEgress.fetch,
    transferFetch: publicEgress.fetch,
    rerankFetch: publicEgress.fetch,
    subscriptionProviderFetch: publicEgress.fetch,
    clientAddress: clientAddressOf,
    background: options.trackWork ?? (() => undefined),
    // The process outlives its requests, so long tool calls simply go on in it (ADR 0064).
    callBackground: 'in-process',
  });
  const swarmModule = createSwarmModule({
    runtime: config.swarmEnabled ? swarmRuntimeOverHttps(config, publicEgress.fetch) : undefined,
  });
  const modules = DEFAULT_MODULES.map(
    (module) => [gatewayModule, swarmModule].find(({ id }) => id === module.id) ?? module,
  );
  if (databasePath !== ':memory:') prepareDatabaseFile(databasePath);
  const db = openNodeSqlite(databasePath);
  const close = () => {
    db.close();
    egress.close().catch(() => undefined);
    publicEgress.close().catch(() => undefined);
    registryEgress.close().catch(() => undefined);
    telemetryEgress.close().catch(() => undefined);
  };
  try {
    if (databasePath !== ':memory:') restrictSidecarFiles(databasePath);
    const app = createGatewayApp({
      config,
      skills,
      skillxFetch: registryEgress.fetch,
      otlpFetch: telemetryEgress.fetch,
      db,
      modules,
      clientAddress: clientAddressOf,
      ...(artifactStorage ? { artifactStorage } : {}),
      ...(options.trackWork ? { trackWork: options.trackWork } : {}),
      ...(consoleAssets ? { consoleAssets } : {}),
    });
    const gatewayOn = config.enabledModules.includes(gatewayModule.id) && Boolean(config.dataEncryptionKeys);
    const services: ModuleServices = {
      config,
      db,
      audit: sqlAuditSink(db),
      authenticate: noRequestAuth,
      ...(artifactStorage ? { artifactStorage } : {}),
    };
    return {
      app,
      config,
      ...(gatewayOn
        ? {
            purgeExpired: () => gatewayModule.purgeExpired(db, config),
            // Node has no per-invocation limit, so the purge keeps its full size and the run budget
            // is unbounded: SCHEDULED_REFRESH_LIMIT alone bounds the refresh.
            runScheduled: async () => {
              const swarm = await swarmModule.runScheduled(services, { runBudget: UNBOUNDED_RUN_BUDGET });
              const result = await gatewayModule.runScheduled(services, {
                runBudget: UNBOUNDED_RUN_BUDGET,
                purgeAuditRounds: PURGE_AUDIT_ROUNDS,
                purgeCounterRounds: PURGE_COUNTER_ROUNDS,
                eventDeliveryLimit: NODE_EVENT_DELIVERIES_PER_RUN,
              });
              return swarm?.failed ? { ...result, failed: [...result.failed, 'swarm'] } : result;
            },
          }
        : {}),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * Resolves `DATA_ENCRYPTION_KEYS_FILE` (for example a Docker secret under `/run/secrets`) into
 * `DATA_ENCRYPTION_KEYS`, so the keyring never has to sit in the container environment. Errors name
 * the variable and the failure code, never the path's contents.
 */
export function withKeyringFile(vars: Record<string, string | undefined>): Record<string, string | undefined> {
  const file = vars.DATA_ENCRYPTION_KEYS_FILE?.trim();
  if (!file) return vars;
  if (vars.DATA_ENCRYPTION_KEYS) {
    throw new Error('Set either DATA_ENCRYPTION_KEYS or DATA_ENCRYPTION_KEYS_FILE, not both');
  }
  let keyring: string;
  try {
    keyring = readFileSync(file, 'utf8').trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown error';
    throw new Error(`DATA_ENCRYPTION_KEYS_FILE could not be read (${code})`);
  }
  if (!keyring) throw new Error('DATA_ENCRYPTION_KEYS_FILE is empty');
  const { DATA_ENCRYPTION_KEYS_FILE: _file, ...rest } = vars;
  return { ...rest, DATA_ENCRYPTION_KEYS: keyring };
}

/** Owner-only access: the store holds sealed credentials, connection URLs, policies and audit. */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * Creates the database directory (owner-only when this call creates it) and the database file with
 * owner-only permissions, tightening an existing file too. SQLite gives the `-wal` and `-shm` files
 * it creates later the permissions of the database file.
 */
function prepareDatabaseFile(path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  restrictFile(path, constants.O_CREAT);
}

/** Tightens WAL sidecar files left behind by an earlier run that predates owner-only permissions. */
function restrictSidecarFiles(path: string): void {
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${path}${suffix}`)) restrictFile(`${path}${suffix}`, 0);
  }
}

/**
 * Opens `path` without following a symlink and sets owner-only permissions on the opened file, so
 * the mode change can never land on a symlink's target. A symlink at `path` is refused.
 */
function restrictFile(path: string, extraFlags: number): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | extraFlags, FILE_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error('DATABASE_PATH and its -wal and -shm files must not be symlinks');
    }
    throw error;
  }
  try {
    fchmodSync(fd, FILE_MODE);
  } finally {
    closeSync(fd);
  }
}

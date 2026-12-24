import type { AddressInfo } from 'node:net';
import { configWarnings, JOB_LEASE_MS } from '@agentkit-mcp/core';
import { type Http2Bindings, type HttpBindings, serve } from '@hono/node-server';
import { rememberClientAddress } from './client-address.js';
import { createNodeGateway } from './gateway.js';
import { createInFlightTracker } from './in-flight.js';
import { isLoopbackBind, parseNodeOptions, withoutEmptyValues } from './options.js';

/** In-flight requests get this long to finish on shutdown before their sockets are closed. */
export const SHUTDOWN_GRACE_MS = 8_000;
/**
 * After the sockets are closed, handlers still awaiting upstream I/O get this long to finish their
 * audit and state writes before the database closes. Grace plus drain stays under the 15 s
 * `stop_grace_period` in compose.yaml.
 */
export const SHUTDOWN_DRAIN_MS = 5_000;
/**
 * How often the gateway module's scheduled maintenance runs (as the Worker cron does): expired audit
 * and rate limit data is purged and due upstream catalogs are refreshed.
 */
export const PURGE_INTERVAL_MS = 15 * 60_000;

export interface RunningServer {
  /** Base URL the server listens on, e.g. `http://127.0.0.1:8787`. */
  url: string;
  port: number;
  /**
   * Stops accepting connections, lets in-flight requests finish (bounded by {@link SHUTDOWN_GRACE_MS}
   * and {@link SHUTDOWN_DRAIN_MS}), then closes the database. Idempotent.
   */
  close(): Promise<void>;
}

export interface StartOptions {
  /** Where non-fatal warnings go; defaults to `console.warn` (stderr). */
  warn?: (message: string) => void;
  /** Scheduled maintenance interval in ms; defaults to {@link PURGE_INTERVAL_MS} (tests shorten it). */
  purgeIntervalMs?: number;
  /** When the one extra run after the start happens, in ms; just past a job's lease by default (tests shorten it). */
  recoveryDelayMs?: number;
}

type Server = ReturnType<typeof serve>;

/**
 * Builds the gateway from the environment and serves it over HTTP. Resolves once the socket is
 * listening; rejects on invalid configuration or a bind failure, leaving nothing open.
 */
export async function startNodeServer(
  env: Record<string, string | undefined>,
  startOptions: StartOptions = {},
): Promise<RunningServer> {
  const warn = startOptions.warn ?? ((message: string) => console.warn(message));
  const options = parseNodeOptions(env);
  const loopbackBind = isLoopbackBind(options.hostname);
  // parseConfig limits AUTH_MODE=disabled to a loopback MCP_RESOURCE_URL, but the Host header is
  // client-controlled: on a non-loopback socket anyone who can reach it could claim that host.
  if (!loopbackBind && withoutEmptyValues(env).AUTH_MODE?.trim() === 'disabled') {
    throw new Error(
      `AUTH_MODE=disabled requires a loopback bind address; AGENTKIT_MCP_HOST is ${options.hostname}. ` +
        'Use AUTH_MODE=optional or required, or bind to 127.0.0.1.',
    );
  }
  const inFlight = createInFlightTracker();
  const gateway = await createNodeGateway(env, { trackWork: (work) => inFlight.hold(work) });
  let server: Server;
  let address: AddressInfo;
  try {
    ({ server, address } = await new Promise<{ server: Server; address: AddressInfo }>((resolve, reject) => {
      // Keep the platform Request/Response: the MCP SDK and the core build standard ones.
      const handle = inFlight.track((request) => gateway.app.fetch(request));
      const created = serve(
        {
          fetch: (request, bindings: HttpBindings | Http2Bindings) => {
            rememberClientAddress(request, bindings.incoming.socket.remoteAddress);
            return handle(request);
          },
          port: options.port,
          hostname: options.hostname,
          overrideGlobalObjects: false,
        },
        (info) => resolve({ server: created, address: info }),
      );
      created.once('error', reject);
    }));
  } catch (error) {
    gateway.close();
    throw error;
  }
  for (const message of configWarnings(gateway.config)) warn(`agentkit-mcp: ${message}`);
  if (!loopbackBind) {
    warn(
      `agentkit-mcp is listening on non-loopback address ${options.hostname}: other machines or containers ` +
        'that can reach this port can connect. Expected in a container that publishes the port on loopback; ' +
        'otherwise set AGENTKIT_MCP_HOST=127.0.0.1 or put a TLS reverse proxy in front.',
    );
  }

  // Scheduled maintenance for the gateway module, the same run the Worker cron makes (purge, then
  // catalog refresh): one run at start, then on an interval that never keeps the process alive.
  // Runs never overlap, and errors are logged by name only.
  let maintaining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const maintain = () => {
    if (!gateway.runScheduled || maintaining || closing) return;
    maintaining = gateway
      .runScheduled()
      .then(
        (result) => {
          if (result.failed.length > 0) {
            warn(`agentkit-mcp scheduled gateway maintenance failed: ${result.failed.join(', ')}`);
          }
        },
        (error: unknown) => warn(`agentkit-mcp scheduled gateway maintenance failed: ${errorName(error)}`),
      )
      .finally(() => {
        maintaining = undefined;
      });
  };
  const maintenanceTimer = gateway.runScheduled
    ? setInterval(maintain, startOptions.purgeIntervalMs ?? PURGE_INTERVAL_MS)
    : undefined;
  maintenanceTimer?.unref();
  // Calls a crash interrupted are settled once their leases ran out, which the first run is too early for.
  const recover = () => void Promise.resolve(maintaining).then(maintain);
  const recoveryTimer = setTimeout(recover, startOptions.recoveryDelayMs ?? JOB_LEASE_MS + 5_000);
  recoveryTimer.unref();
  maintain();

  const close = () => {
    clearInterval(maintenanceTimer);
    clearTimeout(recoveryTimer);
    closing ??= new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if ('closeAllConnections' in server) server.closeAllConnections();
      }, SHUTDOWN_GRACE_MS);
      timer.unref();
      server.close((error) => {
        clearTimeout(timer);
        // Sockets are gone, but a handler or a tool call whose stream was cancelled may still be
        // finishing upstream I/O and its audit write; both are counted until they settle. A
        // maintenance run gets the same drain window: a catalog refresh can take far longer, and
        // one cut short only fails its connection's refresh, whose lease then expires on its own.
        void Promise.all([inFlight.idle(SHUTDOWN_DRAIN_MS), settlesWithin(maintaining, SHUTDOWN_DRAIN_MS)]).then(
          ([drained, maintained]) => {
            if (!drained)
              warn(`agentkit-mcp closed the database with ${inFlight.count} request(s) or tool call(s) still running`);
            if (!maintained) warn('agentkit-mcp closed the database while scheduled gateway maintenance was running');
            try {
              gateway.close();
            } catch (closeError) {
              reject(closeError);
              return;
            }
            if (error) reject(error);
            else resolve();
          },
        );
      });
      // Idle keep-alive sockets would otherwise hold the server open until they time out.
      if ('closeIdleConnections' in server) server.closeIdleConnections();
    });
    return closing;
  };

  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return { url: `http://${host}:${address.port}`, port: address.port, close };
}

/** Resolves `true` once `work` settles (or when there is none), or `false` after `timeoutMs`. */
function settlesWithin(work: Promise<void> | undefined, timeoutMs: number): Promise<boolean> {
  if (!work) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
    void work.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

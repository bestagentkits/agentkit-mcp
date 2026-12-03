import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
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
/** How often the gateway module's expired audit and rate limit data is purged. */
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
  /** Purge interval in ms; defaults to {@link PURGE_INTERVAL_MS} (tests shorten it). */
  purgeIntervalMs?: number;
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
      const created = serve(
        {
          fetch: inFlight.track((request) => gateway.app.fetch(request)),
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
  if (!loopbackBind) {
    warn(
      `agentkit-mcp is listening on non-loopback address ${options.hostname}: other machines or containers ` +
        'that can reach this port can connect. Expected in a container that publishes the port on loopback; ' +
        'otherwise set AGENTKIT_MCP_HOST=127.0.0.1 or put a TLS reverse proxy in front.',
    );
  }

  // Housekeeping for the gateway module: one run at start, then on an interval that never keeps the
  // process alive. Runs never overlap, and errors are logged by name only.
  let purging: Promise<void> | undefined;
  const purge = () => {
    if (!gateway.purgeExpired || purging) return;
    purging = gateway
      .purgeExpired()
      .then(
        () => undefined,
        (error: unknown) => warn(`agentkit-mcp purge of expired gateway data failed: ${errorName(error)}`),
      )
      .finally(() => {
        purging = undefined;
      });
  };
  const purgeTimer = gateway.purgeExpired
    ? setInterval(purge, startOptions.purgeIntervalMs ?? PURGE_INTERVAL_MS)
    : undefined;
  purgeTimer?.unref();
  purge();

  let closing: Promise<void> | undefined;
  const close = () => {
    clearInterval(purgeTimer);
    closing ??= new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if ('closeAllConnections' in server) server.closeAllConnections();
      }, SHUTDOWN_GRACE_MS);
      timer.unref();
      server.close((error) => {
        clearTimeout(timer);
        // Sockets are gone, but a handler or a tool call whose stream was cancelled may still be
        // finishing upstream I/O and its audit write; both are counted until they settle.
        void Promise.all([inFlight.idle(SHUTDOWN_DRAIN_MS), purging]).then(([drained]) => {
          if (!drained)
            warn(`agentkit-mcp closed the database with ${inFlight.count} request(s) or tool call(s) still running`);
          try {
            gateway.close();
          } catch (closeError) {
            reject(closeError);
            return;
          }
          if (error) reject(error);
          else resolve();
        });
      });
      // Idle keep-alive sockets would otherwise hold the server open until they time out.
      if ('closeIdleConnections' in server) server.closeIdleConnections();
    });
    return closing;
  };

  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return { url: `http://${host}:${address.port}`, port: address.port, close };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

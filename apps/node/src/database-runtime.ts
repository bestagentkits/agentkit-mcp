import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { connect, Socket } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { managedDatabaseRuntime } from './databases/managed.js';
import { DatabaseError } from './databases/plan.js';
import { createGuardedLookup, createPinnedFetch } from './pinned-egress.js';

const lookup = createGuardedLookup({});
const d1 = createPinnedFetch({});

// pg calls stream.connect(port,host). Preserve the original TLS server name
// while checking the exact addresses used by Node's socket connection.
function pgStream() {
  const socket = new Socket();
  const start = socket.connect.bind(socket);
  socket.connect = ((port: number, host: string) => start({ port, host, lookup })) as Socket['connect'];
  return socket;
}

export function nodeDatabaseRuntime(root?: string) {
  const enabled = Boolean(root && isAbsolute(root));
  return managedDatabaseRuntime(
    (owner) => ({
      lookup,
      fetchD1: d1.fetch,
      pgStream,
      mysqlStream: (host, port) => connect({ host, port, lookup }),
      ...(root && enabled
        ? {
            snapshot: (id: string) => {
              // This tree must be read-only for the gateway process. Never read the
              // gateway data directory or follow an owner-controlled path or symlink.
              const dir = join(root, createHash('sha256').update(owner).digest('hex'));
              const path = join(dir, id);
              if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) throw new DatabaseError('invalid_source');
              return path;
            },
          }
        : {}),
    }),
    enabled,
  );
}

export const databaseRuntime = nodeDatabaseRuntime(process.env.DATABASE_SNAPSHOT_ROOT);

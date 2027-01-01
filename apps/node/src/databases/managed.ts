import { isIPv4 } from 'node:net';
import { assertPublicUrl, type DatabaseRuntime } from '@agentkit-mcp/core';
import { check, parseConfig } from '../database-runner/config.js';
import { serveRunner } from '../database-runner/index.js';
import { discoveredObjects } from './discovery.js';
import { inspectMetadata } from './driver.js';
import { DatabaseError, type DatabaseSource, type ManagedAccess } from './plan.js';
import { checkD1, sqlConnection } from './sql.js';

export { discoveredObjects } from './discovery.js';

// Only the gateway may construct a routed source. Private, nonstandard and
// non-TLS deployments remain on a separately registered runner.
function registered(input: DatabaseSource, access: ManagedAccess): DatabaseSource {
  const { engine, url, token } = input;
  const source = { engine, url, token, access };
  check(
    typeof url === 'string' &&
      url.length > 0 &&
      url.length <= 8192 &&
      !url.includes('\\') &&
      /^[\x21-\x7e]+$/.test(url),
  );
  if (engine === 'd1') {
    checkD1(source);
    check(typeof token === 'string' && token.length <= 4096 && /^[\x21-\x7e]+$/.test(token));
    return source;
  }
  check(token === undefined);
  if (engine === 'sqlite') {
    check(access.snapshot && /^[a-zA-Z0-9_-]{1,64}\.(db|sqlite|sqlite3)$/.test(url));
    return source;
  }
  const target = new URL(url);
  check(!target.hash && target.hostname.length <= 253 && target.port !== '0');
  check(
    ![target.username, target.password, target.pathname].some((value) => /\p{Cc}/u.test(decodeURIComponent(value))),
  );
  // Reject non-canonical hosts and URL encodings that a second driver parser could interpret
  // differently. A literal address must be a dotted IPv4 quad: it skips the guarded lookup, so
  // the static public-address check below is what covers it.
  check(
    isIPv4(target.hostname) ||
      /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(target.hostname),
  );
  assertPublicUrl(`https://${target.hostname}`);
  if (engine === 'mongodb') {
    check(/^\/[a-zA-Z0-9_-]{1,63}$/.test(target.pathname));
    check(target.username || !target.password);
    if (target.protocol === 'mongodb+srv:')
      check(!target.port && target.hostname.toLowerCase().endsWith('.mongodb.net'));
    else check(target.protocol === 'mongodb:');
    check(url === target.href);
  } else {
    check(engine === 'mysql' || engine === 'postgres' || engine === 'supabase');
    sqlConnection(source);
  }
  return source;
}

export function managedDatabaseRuntime(accessFor: (owner: string) => ManagedAccess, sqlite = false): DatabaseRuntime {
  function resolve(source: DatabaseSource, owner: string) {
    try {
      check(owner);
      return registered(source, accessFor(owner));
    } catch {
      throw new DatabaseError('invalid_source');
    }
  }
  return {
    engines: sqlite
      ? ['postgres', 'supabase', 'mysql', 'mongodb', 'd1', 'sqlite']
      : ['postgres', 'supabase', 'mysql', 'mongodb', 'd1'],
    async inspect(source, signal, owner) {
      const selected = resolve(source, owner);
      return discoveredObjects(selected, await inspectMetadata(selected, signal));
    },
    create(input, owner) {
      const config = parseConfig(input, true);
      config.source = resolve(config.source, owner);
      return serveRunner(config);
    },
  };
}

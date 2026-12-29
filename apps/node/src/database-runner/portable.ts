import { randomBytes } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { check, parseConfig, type RunnerConfig, record } from './config.js';

const FORMAT = 'agentkit.database-definitions/v1';

export function exportDefinitions(input: unknown) {
  // Positive selection keeps new local settings out of exported files by default.
  const { objects, operations } = parseConfig(input);
  return { format: FORMAT, objects, operations };
}

/** A portable document cannot grant access, change endpoints or set credentials. */
export function bindDefinitions(input: unknown, local: unknown): RunnerConfig {
  const definitions = record(input, ['format', 'objects', 'operations']);
  check(definitions.format === FORMAT && Array.isArray(definitions.operations));
  const { source, tenantField, grants } = record(local, ['source', 'tenantField', 'grants']);
  return parseConfig({
    source,
    tenantField,
    grants,
    revisionKey: randomBytes(32).toString('base64url'),
    objects: definitions.objects,
    operations: definitions.operations,
  });
}

function readLocal(path: string): unknown {
  const info = statSync(path);
  check(info.isFile() && info.size <= 2 * 1024 * 1024);
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function writePortable(args: string[]): void {
  const [command, input, third, fourth] = args;
  check(input && third);
  let output: string;
  let document: unknown;
  if (command === 'export' && args.length === 3) {
    document = exportDefinitions(readLocal(input));
    output = third;
  } else if (command === 'bind' && fourth && args.length === 4) {
    document = bindDefinitions(readLocal(input), readLocal(third));
    output = fourth;
  } else {
    throw new Error('Invalid database portability command');
  }
  // Never update a live runner or follow an existing destination symlink.
  writeFileSync(output, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

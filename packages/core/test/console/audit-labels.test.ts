import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUDIT_LABELS } from '../../../console/src/app/pages/audit-labels.js';

const SOURCES = fileURLToPath(new URL('../../src', import.meta.url));
const NAME = String.raw`'((?:gateway|ssh|swarm|signin|console|ema|build_with_ak)\.[a-z_]+(?:\.[a-z_]+)*)'`;
/** Uses of a dotted name that record no audit event: logs, spans, seal purposes and object keys. */
const NOT_RECORDED = [
  String.raw`\b(?:logFailure|startSpan|setAttribute|seal|sealData|openData|open)\(\s*${NAME}`,
  String.raw`\b(?:component:|\w*PURPOSE\w*\s*=)\s*${NAME}`,
  String.raw`${NAME}\s*:`,
];
/** Span attributes, rate limit keys and seal purposes that look like actions. */
const OTHER_NAMES = [
  'gateway.request.polled',
  'gateway.span.unfinished',
  'gateway.wait',
  'gateway.swarm_api_vault_grant',
  'gateway.swarm_granted_tools',
  'ssh.answer',
  'ssh.plan',
];
/** Actions built from a template, which the sources never spell out. */
const BUILT = [
  ...['list', 'connect', 'usage', 'refresh', 'diagnose', 'disconnect'].map((verb) => `gateway.subscription.${verb}`),
  ...['list', 'get', 'add', 'remove'].map((verb) => `gateway.api_vault.sync.source.${verb}`),
  ...['get', 'post', 'put', 'patch', 'delete'].map((method) => `gateway.api.${method}`),
  ...['overview', 'pair', 'runners', 'grants', 'revoke', 'preapprovals', 'decide', 'files'].map((op) => `ssh.${op}`),
  'ssh.runner.activate',
  'ssh.runner.revoke',
  'ssh.approval.approve',
  'ssh.approval.deny',
  'account.tool.call',
  'contributor.tool.call',
];

function recordedActions(): string[] {
  const files = readdirSync(SOURCES, { recursive: true, encoding: 'utf8' }).filter(
    // The contract only describes actions; telemetry names spans.
    (file) => file.endsWith('.ts') && !/^(openapi|telemetry)[/\\]/.test(file),
  );
  const found = new Set(BUILT);
  for (const file of files) {
    let code = readFileSync(`${SOURCES}/${file}`, 'utf8').replace(/^\s*(?:\*|\/\/|\/\*).*$/gm, '');
    for (const use of NOT_RECORDED) code = code.replace(new RegExp(use, 'g'), '');
    for (const match of code.matchAll(new RegExp(NAME, 'g'))) found.add(match[1] as string);
  }
  return [...found].filter((action) => !OTHER_NAMES.includes(action)).sort();
}

describe('activity labels', () => {
  it('has plain words for every action the gateway records', () => {
    const actions = recordedActions();
    expect(actions.length).toBeGreaterThan(250);
    // A new action fails here: give it a line in the console's audit-labels.ts.
    expect(actions.filter((action) => !Object.hasOwn(AUDIT_LABELS, action))).toEqual([]);
  });
});

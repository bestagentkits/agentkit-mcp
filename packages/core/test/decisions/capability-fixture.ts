import type { CapabilityKind } from '../../src/decisions/decision-config.js';
import type { Capability } from '../../src/decisions/decision-engine.js';

/** A synthetic capability for engine tests and the routing evaluation dataset. */
export function capability(
  kind: CapabilityKind,
  name: string,
  description: string,
  extra: { connection?: string; title?: string; tags?: string[] } = {},
): Capability {
  const connection = extra.connection ?? null;
  const source = kind === 'skill' ? 'skill' : connection ? 'upstream' : 'gateway';
  const ref = connection ? `${connection}/${name}` : name;
  return {
    kind,
    id: `${kind}:${ref}`,
    name,
    title: extra.title ?? null,
    description,
    connection,
    source,
    tags: extra.tags ?? [kind, source],
    version: kind === 'tool' ? '1' : null,
    digest: kind === 'tool' ? 'sha256:fixture' : null,
    risk: kind === 'tool' ? 'read' : null,
    approvalRequired: false,
    trust: source === 'skill' ? 'skill_source' : source,
    compatibility: { native: 'tools/call', fallback: null },
    use: { via: 'fixture', ref: { name } },
  };
}

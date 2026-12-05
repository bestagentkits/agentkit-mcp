import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_BRIDGE } from '../src/protocol/bridge.js';
import { PROTOCOL_ERAS, UPSTREAM_PROTOCOL_VERSIONS } from '../src/protocol/eras.js';
import { EXTENSION_REGISTRY } from '../src/protocol/extensions.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MATRIX_PATH = `${REPO}docs/conformance/compatibility-matrix.json`;
const SUPPORT_MATRIX = `${REPO}docs/support-matrix.md`;

const STATUSES = ['verified', 'verified-in-process', 'partial', 'refused', 'not verified here', 'unsupported'];
/** Hosts the support matrix must always carry a row for, verified or not. */
const REQUIRED_HOSTS = ['Claude Code', 'VS Code', 'ChatGPT', 'Codex CLI'];
const HOST_COLUMNS = ['modern', 'legacy', 'nativeSkills', 'compatTools', 'oauth'];

interface Cell {
  status: string;
  evidence: string[];
  runs?: string[];
  note?: string;
}
interface Matrix {
  registry: unknown;
  statuses: Record<string, string>;
  upstreams: Array<{
    id: string;
    clients: Record<string, Cell>;
    evidence: string[];
    steps?: string[];
  }>;
  hostProcedure: string[];
  hosts: Array<{ host: string; version: string | null; cells: Record<string, Cell>; connect: string[] }>;
}

/** The part of the matrix owned by the registry source: regenerated, never edited by hand. */
function registrySection() {
  return {
    protocolEras: PROTOCOL_ERAS.map(({ era, versions, discovery }) => ({ era, versions, discovery })),
    upstreamProtocolVersions: [...UPSTREAM_PROTOCOL_VERSIONS],
    extensions: EXTENSION_REGISTRY.map((entry) => ({
      id: entry.id,
      title: entry.title,
      stage: entry.stage,
      negotiation: entry.negotiation,
      downstream: { modern: entry.downstream.modern.mode, legacy: entry.downstream.legacy.mode },
      upstream: { modern: entry.upstream.modern.mode, legacy: entry.upstream.legacy.mode },
      fallback: entry.fallback.kind,
      compatibilityTools: [...entry.fallback.tools],
      condition: entry.requires?.condition ?? null,
      // Present only on an extension not yet verified end to end with a real client and identity provider.
      ...(entry.verified === false ? { verified: false } : {}),
    })),
    bridge: PROTOCOL_BRIDGE.map(({ id, treatment, clientEras, upstreamEras, evidence }) => ({
      id,
      treatment,
      clientEras,
      upstreamEras,
      evidence,
    })),
  };
}

function readMatrix(): Matrix {
  if (process.env.COMPAT_MATRIX_WRITE === '1') {
    const current = JSON.parse(readFileSync(MATRIX_PATH, 'utf8'));
    writeFileSync(MATRIX_PATH, `${JSON.stringify({ ...current, registry: registrySection() }, null, 2)}\n`);
  }
  return JSON.parse(readFileSync(MATRIX_PATH, 'utf8'));
}

const matrix = readMatrix();
const cells = (): Array<[string, Cell]> => [
  ...matrix.upstreams.flatMap((row) =>
    Object.entries(row.clients).map(([era, cell]): [string, Cell] => [`${row.id}/${era}`, cell]),
  ),
  ...matrix.hosts.flatMap((row) =>
    Object.entries(row.cells).map(([column, cell]): [string, Cell] => [`${row.host}/${column}`, cell]),
  ),
];

describe('compatibility matrix', () => {
  it('matches the protocol registry (regenerate with COMPAT_MATRIX_WRITE=1)', () => {
    expect(matrix.registry).toEqual(registrySection());
  });

  it('uses only defined statuses, and every status it defines', () => {
    expect(Object.keys(matrix.statuses).sort()).toEqual([...STATUSES].sort());
    for (const [where, cell] of cells()) expect(STATUSES, where).toContain(cell.status);
  });

  it('points every evidence entry at a file in the repository', () => {
    const paths = [
      ...PROTOCOL_BRIDGE.flatMap((rule) => rule.evidence),
      ...matrix.upstreams.flatMap((row) => row.evidence),
      ...cells().flatMap(([, cell]) => cell.evidence),
    ];
    for (const path of paths) expect(existsSync(`${REPO}${path}`), path).toBe(true);
  });

  it('marks a cell verified only with evidence, and a verified deployment cell only with a recorded run', () => {
    for (const [where, cell] of cells()) {
      if (['verified-in-process', 'partial', 'refused'].includes(cell.status)) {
        expect(cell.evidence.length, where).toBeGreaterThan(0);
      }
      if (cell.status === 'verified') expect(cell.runs?.length ?? 0, where).toBeGreaterThan(0);
      if (cell.status === 'partial') expect(cell.note, where).toBeTruthy();
    }
  });

  it('gives the owner exact steps for every row that is not verified here', () => {
    expect(matrix.hostProcedure.length).toBeGreaterThan(0);
    for (const row of matrix.hosts) {
      expect(Object.keys(row.cells), row.host).toEqual(HOST_COLUMNS);
      const unverified = Object.values(row.cells).some((cell) => cell.status === 'not verified here');
      if (unverified) expect(row.connect.length, row.host).toBeGreaterThan(0);
    }
    for (const row of matrix.upstreams) {
      if (Object.values(row.clients).some((cell) => cell.status === 'not verified here')) {
        expect(row.steps?.length ?? 0, row.id).toBeGreaterThan(0);
      }
    }
    expect(matrix.hosts.map((row) => row.host)).toEqual(expect.arrayContaining(REQUIRED_HOSTS));
  });

  it('is described by docs/support-matrix.md, which names every extension, rule, upstream and host', () => {
    const prose = readFileSync(SUPPORT_MATRIX, 'utf8');
    const names = [
      ...EXTENSION_REGISTRY.map((entry) => entry.id),
      ...PROTOCOL_BRIDGE.map((rule) => rule.id),
      ...matrix.upstreams.map((row) => row.id),
      ...matrix.hosts.map((row) => row.host),
    ];
    for (const name of names) expect(prose, name).toContain(name);
  });
});

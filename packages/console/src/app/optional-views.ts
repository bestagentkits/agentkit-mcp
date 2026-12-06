/**
 * Readers for answers of routes this gateway may not serve yet (the health snapshot and the
 * Attention Inbox). Their shape is not part of the typed contract here, so each field is checked at
 * runtime; anything missing or malformed reads as `unknown` instead of being guessed.
 */

export interface SignalView {
  name: string;
  status: string;
  reason: string | null;
  observedAt: string | null;
  count: number | null;
}

export interface SnapshotView {
  checkedAt: string | null;
  liveness: SignalView | null;
  readiness: SignalView | null;
  functionalStatus: string;
  functional: SignalView[];
  instance: SignalView[];
}

export interface IncidentView {
  id: string;
  title: string;
  summary: string | null;
  severity: string;
  status: string;
  lastSeenAt: string | null;
  resource: string | null;
  nextStep: string | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
const KNOWN_SIGNAL = new Set(['healthy', 'degraded', 'failing', 'unknown', 'disabled']);

function signal(name: string, value: unknown): SignalView | null {
  const v = record(value);
  if (!v) return null;
  const status = text(v.status);
  return {
    name,
    status: status && KNOWN_SIGNAL.has(status) ? status : 'unknown',
    reason: text(v.reason),
    observedAt: text(v.observedAt),
    count: typeof v.count === 'number' && Number.isInteger(v.count) ? v.count : null,
  };
}

function signals(value: unknown): SignalView[] {
  const v = record(value);
  if (!v) return [];
  return Object.entries(v)
    .map(([name, entry]) => signal(name, entry))
    .filter((entry): entry is SignalView => entry !== null);
}

export function readSnapshot(value: unknown): SnapshotView | null {
  const v = record(value);
  if (!v) return null;
  const functional = record(v.functional);
  const status = text(functional?.status);
  return {
    checkedAt: text(v.checkedAt),
    liveness: signal('liveness', v.liveness),
    readiness: signal('readiness', v.readiness),
    functionalStatus: status && KNOWN_SIGNAL.has(status) ? status : 'unknown',
    functional: signals(functional?.signals),
    instance: signals(v.instance),
  };
}

/** The incidents of a page answer; malformed entries are dropped and counted. */
export function readIncidents(value: unknown): { items: IncidentView[]; dropped: number; truncated: boolean } {
  const v = record(value);
  const raw = Array.isArray(v?.items) ? (v.items as unknown[]) : [];
  const items: IncidentView[] = [];
  for (const entry of raw) {
    const e = record(entry);
    const id = text(e?.id);
    const title = text(e?.title);
    if (!e || !id || !title) continue;
    const resource = record(e.resource);
    items.push({
      id,
      title,
      summary: text(e.summary),
      severity: text(e.severity) ?? 'unknown',
      status: text(e.status) ?? 'unknown',
      lastSeenAt: text(e.lastSeenAt),
      resource: text(resource?.name) ?? text(resource?.id),
      nextStep: text(record(e.nextStep)?.description),
    });
  }
  return { items, dropped: raw.length - items.length, truncated: v?.truncated === true };
}

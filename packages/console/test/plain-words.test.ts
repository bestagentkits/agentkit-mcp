import { describe, expect, it } from 'vitest';
import { classifyFailure } from '../src/app/api.js';
import { codeLabel, countOf, plainSentence, serverStatus } from '../src/app/format.js';
import { incidentStep, readIncidents } from '../src/app/optional-views.js';
import { sharedFailures } from '../src/app/outage.js';
import { labelEvery } from '../src/app/pages/audit-chart.js';
import { approvalLabel } from '../src/app/pages/waiting-items.js';

describe('plain words for reported codes', () => {
  it('words the codes it knows and spells out the rest', () => {
    expect(codeLabel('server_not_found')).toBe('Server not found');
    expect(codeLabel('schema_drift')).toBe('Tools changed');
    expect(codeLabel('catalogRefresh')).toBe('Tool list refresh');
    expect(codeLabel('some_new_code')).toBe('Some new code');
    expect(codeLabel('rateLimitHit')).toBe('Rate limit hit');
    expect(codeLabel('constructor')).toBe('Constructor');
    expect(codeLabel(null)).toBe('unknown');
    expect(approvalLabel('consumed')).toBe('Approved and run');
    expect(serverStatus({ status: 'auth_required', enabled: true })).toBe('Sign-in required');
    expect(serverStatus({ status: 'connected', enabled: false })).toBe('Off');
    expect(countOf(1, 'person', 'people')).toBe('1 person');
    expect(countOf(29, 'record')).toBe('29 records');
  });

  it('rewrites only the known codes inside a sentence', () => {
    expect(plainSentence('The last refresh ended in transport_error for my_server.')).toBe(
      'The last refresh ended in no answer from the server for my_server.',
    );
    expect(plainSentence('Your catalogRefresh signal and GitHub agree.')).toBe(
      'Your tool list refresh signal and GitHub agree.',
    );
  });
});

describe('where an incident is acted on', () => {
  const incident = (rule: string, type: string, name: string | null = 'Docs') => {
    const [item] = readIncidents({
      items: [{ id: 'i1', title: 'T', rule, resource: { type, id: 'r1', name } }],
    }).items;
    if (!item) throw new Error('incident missing');
    return incidentStep(item);
  };

  it('links the page of this console, never an API route', () => {
    expect(incident('connection_failure', 'connection')).toEqual({
      href: '/console/connections/r1',
      text: 'Open Docs',
    });
    expect(incident('api_latency', 'connection', null)).toEqual({
      href: '/console/api-vault/r1',
      text: 'Open the API',
    });
    expect(incident('approval_waiting', 'approvals')?.href).toBe('/console/approvals');
    expect(incident('job_failed', 'jobs')?.href).toBe('/console/observability/audit?action=gateway.job.*');
    expect(incident('artifact_quota', 'artifacts')).toBeNull();
  });
});

describe('one notice for one outage', () => {
  const read = (status: number, code: string) => ({
    result: classifyFailure(status, { error: code, message: 'The request failed.' }, 1),
  });

  it('groups the reads that failed the same way and leaves a single failure where it happened', () => {
    const down = [read(500, 'internal'), read(500, 'internal'), read(500, 'internal')];
    const alone = read(403, 'insufficient_scope');
    const groups = sharedFailures([...down, alone, { result: undefined }]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.reads).toEqual(down);
    expect(sharedFailures([alone])).toEqual([]);
  });
});

describe('audit chart labels', () => {
  it('leaves room for each label at the width shown', () => {
    expect(labelEvery(24, 1400)).toBe(3);
    expect(labelEvery(24, 330)).toBe(5);
    expect(labelEvery(12, 20)).toBe(12);
  });
});

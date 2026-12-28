import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { parseRoute } from '../src/app/router.js';
import { abilitiesLabel } from '../src/app/swarm.js';
import { closedPreviewLabel, entryAddress, isPreviewOpen, previewedAgents } from '../src/app/swarm-preview.js';

const run = (preview?: SwarmRunView['assignments'][number]['preview'], finished = false) =>
  ({ finished, assignments: [{ id: 'main', ...(preview ? { preview } : {}) }] }) as SwarmRunView;

describe('private previews in the console', () => {
  it('has its own page for the new tab', () => {
    expect(parseRoute('/console/swarm/run_1/preview/main')).toEqual({
      page: 'swarm_preview',
      id: 'run_1',
      assignmentId: 'main',
    });
    expect(parseRoute('/console/swarm/run_1/preview').page).toBe('not_found');
    expect(parseRoute('/console/swarm/run_1/preview/..').page).toBe('not_found');
  });

  it('marks a run only while a preview is ready', () => {
    expect(isPreviewOpen(run({ state: 'ready' }))).toBe(true);
    expect(isPreviewOpen(run({ state: 'starting' }))).toBe(false);
    expect(isPreviewOpen(run({ state: 'closed', reason: 'stopped' }))).toBe(false);
    expect(isPreviewOpen(run({ state: 'ready' }, true))).toBe(false);
    expect(previewedAgents(run())).toEqual([]);
  });

  it('says in plain words why a preview was closed, also for a reason it does not know yet', () => {
    expect(closedPreviewLabel('publishing')).toContain('publish');
    expect(closedPreviewLabel('something_new')).toBe('The preview was closed.');
    expect(abilitiesLabel(['sandbox.preview'])).toBe('open a private preview for you');
  });

  it('sends the new tab only to the entry page of a preview domain', () => {
    expect(entryAddress('https://open.preview.example/#app=a&grant=b')).toBe(
      'https://open.preview.example/#app=a&grant=b',
    );
    for (const url of [
      undefined,
      'http://open.preview.example/',
      'https://preview.example/',
      'https://user@open.preview.example/',
      'javascript:alert(1)',
      '/console',
    ]) {
      expect(entryAddress(url)).toBeNull();
    }
  });
});

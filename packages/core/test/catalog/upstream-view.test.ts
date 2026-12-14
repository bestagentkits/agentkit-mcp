import { describe, expect, it } from 'vitest';
import { toolFingerprint } from '../../src/catalog/fingerprint.js';
import {
  appCallable,
  isValidViewUri,
  MAX_VIEW_META_BYTES,
  MAX_VIEW_URI_CHARS,
  parseStoredView,
  storedView,
  upstreamToolView,
} from '../../src/catalog/upstream-view.js';

const tool = (ui: unknown, extra: Record<string, unknown> = {}) => ({ name: 't', _meta: { ui, ...extra } });

describe('upstream tool view links', () => {
  it('keeps only the view URI and a well-formed visibility', () => {
    expect(upstreamToolView(tool({ resourceUri: 'ui://app/main', permissions: { camera: {} }, csp: {} }))).toEqual({
      resourceUri: 'ui://app/main',
    });
    expect(upstreamToolView(tool({ resourceUri: 'ui://app/main', visibility: ['model', 'app'] }))).toEqual({
      resourceUri: 'ui://app/main',
      visibility: ['app', 'model'],
    });
    // The deprecated flat key still links a view.
    expect(upstreamToolView({ _meta: { 'ui/resourceUri': 'UI://app/x' } })).toEqual({ resourceUri: 'UI://app/x' });
  });

  it('drops a link that is missing, malformed, not ui:// or too large', () => {
    for (const ui of [
      undefined,
      'ui://app/main',
      { resourceUri: 42 },
      { resourceUri: 'https://app.example/view' },
      { resourceUri: 'ui://app/a b' },
      { resourceUri: 'ui://app/<x>' },
      { resourceUri: 'ui://app/\u0007' },
      { resourceUri: `ui://app/${'x'.repeat(MAX_VIEW_URI_CHARS)}` },
      { resourceUri: 'ui://app/main', visibility: 'model' },
      { resourceUri: 'ui://app/main', visibility: ['model', 'owner'] },
      { resourceUri: 'ui://app/main', pad: 'x'.repeat(MAX_VIEW_META_BYTES) },
    ]) {
      expect(upstreamToolView(tool(ui)), JSON.stringify(ui)?.slice(0, 60)).toBeNull();
    }
    expect(upstreamToolView({ name: 't' })).toBeNull();
    expect(upstreamToolView(null)).toBeNull();
    expect(isValidViewUri('ui://')).toBe(false);
  });

  it('keeps the visibility alone of a model-only tool that links no view, and nothing else', () => {
    expect(upstreamToolView(tool({ visibility: ['model'] }))).toEqual({ visibility: ['model'] });
    expect(upstreamToolView(tool({ resourceUri: 'https://app.example/view', visibility: ['model'] }))).toEqual({
      visibility: ['model'],
    });
    // The default visibility, or none at all, adds nothing, so those tools keep their fingerprint.
    for (const ui of [{ visibility: ['model', 'app'] }, { visibility: null }, {}, { csp: {} }]) {
      expect(upstreamToolView(tool(ui)), JSON.stringify(ui)).toBeNull();
    }
    expect(parseStoredView(storedView({ visibility: ['model'] }))).toEqual({ visibility: ['model'] });
  });

  it('lets a view call a tool only when its visibility includes "app"', () => {
    expect(appCallable(null)).toBe(true);
    expect(appCallable({ resourceUri: 'ui://app/main' })).toBe(true);
    expect(appCallable({ resourceUri: 'ui://app/main', visibility: ['app', 'model'] })).toBe(true);
    expect(appCallable({ visibility: ['model'] })).toBe(false);
    expect(appCallable({ resourceUri: 'ui://app/main', visibility: ['model'] })).toBe(false);
  });

  it('round-trips through storage and rereads a tampered column as no view', () => {
    const view = upstreamToolView(tool({ resourceUri: 'ui://app/main', visibility: ['model'] }));
    expect(parseStoredView(storedView(view))).toEqual(view);
    expect(parseStoredView('{"resourceUri":"https://x.example"}')).toBeNull();
    expect(parseStoredView('not json')).toBeNull();
    expect(parseStoredView(null)).toBeNull();
  });

  it('joins the fingerprint only when present', async () => {
    const base = { name: 't', inputSchema: { type: 'object' } };
    const plain = await toolFingerprint(base);
    expect(await toolFingerprint({ ...base, view: null })).toBe(plain);
    const linked = await toolFingerprint({ ...base, view: { resourceUri: 'ui://app/main' } });
    expect(linked).not.toBe(plain);
    expect(await toolFingerprint({ ...base, view: { resourceUri: 'ui://app/other' } })).not.toBe(linked);
  });
});

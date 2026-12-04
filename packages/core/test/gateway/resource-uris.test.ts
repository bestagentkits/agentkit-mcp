import { describe, expect, it } from 'vitest';
import {
  itemFingerprint,
  parseUriTemplate,
  sanitizePrompt,
  sanitizeResource,
} from '../../src/catalog/catalog-items.js';
import {
  expandFromWrapped,
  isGatewayUri,
  splitUpstreamUri,
  UPSTREAM_URI_PREFIX,
  unwrapResourceUri,
  wrapResourceUri,
  wrapUriTemplate,
} from '../../src/modules/gateway/resource-uris.js';

const SECRET = 'synthetic-secret-value-01';

/** The wrapped remainder a host produces by expanding the wrapped template with `values`. */
function hostExpansion(template: string, values: Record<string, string>): string {
  const parsed = parseUriTemplate(template);
  if (!parsed) throw new Error('bad template');
  const wrapped = wrapUriTemplate('c', parsed).slice(`${UPSTREAM_URI_PREFIX}c/`.length);
  return wrapped.replace(/\{([^}]*)\}/g, (_, body: string) => {
    const operator = /^[?&]/.test(body) ? body[0] : '';
    const names = body.replace(/^[+#./;?&]/, '').split(',');
    if (operator) return `${operator}${names.map((name) => `${name}=${values[name] ?? ''}`).join('&')}`;
    return names.map((name) => values[name] ?? '').join(',');
  });
}

describe('gateway resource URIs', () => {
  it('wraps a resource URI as one opaque segment and unwraps it', () => {
    const original = 'https://docs.example/a%20b?x=1&y=2#top';
    const wrapped = wrapResourceUri('docs', original);
    expect(wrapped).toBe('agentkit-mcp://upstream/docs/https%3A%2F%2Fdocs.example%2Fa%2520b%3Fx%3D1%26y%3D2%23top');
    const split = splitUpstreamUri(wrapped);
    expect(split?.connectionName).toBe('docs');
    expect(unwrapResourceUri(split?.rest ?? '')).toBe(original);
    expect(unwrapResourceUri('%E0%A4%A')).toBeNull();
  });

  it('refuses URIs that name no valid connection', () => {
    expect(splitUpstreamUri('agentkit-mcp://upstream/')).toBeNull();
    expect(splitUpstreamUri('agentkit-mcp://upstream/Bad Name/x')).toBeNull();
    expect(splitUpstreamUri('agentkit-mcp://upstream/docs/')).toBeNull();
    expect(splitUpstreamUri('agentkit-mcp://gateway/policy-summary')).toBeNull();
    expect(isGatewayUri('AGENTKIT-MCP://gateway/x')).toBe(true);
    expect(isGatewayUri('skill://x/SKILL.md')).toBe(false);
  });

  it.each([
    ['file:///repos/{owner}/{repo}/readme', { owner: 'octo', repo: 'hello' }, 'file:///repos/octo/hello/readme'],
    ['https://api.example/items{?q,page}', { q: 'cats', page: '2' }, 'https://api.example/items?q=cats&page=2'],
    ['big:{n}', { n: '100' }, 'big:100'],
    ['{scheme}://host/{path}', { scheme: 'https', path: 'a' }, 'https://host/a'],
  ])('recovers the original expansion of %s', (template, values, expected) => {
    const parsed = parseUriTemplate(template);
    expect(parsed).not.toBeNull();
    if (!parsed) return;
    expect(expandFromWrapped(hostExpansion(template, values), parsed)).toBe(expected);
  });

  it('refuses a remainder that is not an expansion of the template', () => {
    const parsed = parseUriTemplate('file:///repos/{owner}/readme');
    if (!parsed) throw new Error('bad template');
    expect(expandFromWrapped(encodeURIComponent('file:///other/x/readme'), parsed)).toBeNull();
    expect(
      expandFromWrapped(`${encodeURIComponent('file:///repos/')}x${encodeURIComponent('/readme')}tail`, parsed),
    ).toBeNull();
    expect(expandFromWrapped(encodeURIComponent('file:///repos/'), parsed)).toBeNull();
  });

  it('parses RFC 6570 templates and refuses malformed ones', () => {
    expect(parseUriTemplate('a{b}c{+d}{?e,f*}{g:3}')?.variables).toEqual(['b', 'd', 'e', 'f', 'g']);
    for (const bad of ['a{', 'a}b', 'a{}', 'a{b c}', `x${'{v}'.repeat(17)}`]) expect(parseUriTemplate(bad)).toBeNull();
  });
});

describe('catalog item sanitizing', () => {
  it('keeps a valid resource with scrubbed text and refuses unsafe URIs', () => {
    const resource = sanitizeResource({ uri: 'file:///a.txt', name: `n ${SECRET}`, description: 'd‮​', size: 3 }, [
      SECRET,
    ]);
    expect(resource).toMatchObject({ uri: 'file:///a.txt', name: 'n [redacted]', description: 'd', size: 3 });
    for (const uri of ['no-scheme', 'file:///a b', 'file:///a\u0000', `file:///${'a'.repeat(2048)}`, 42]) {
      expect(sanitizeResource({ uri, name: 'x' }, [])).toBeNull();
    }
  });

  it('skips a prompt whose arguments it could not validate exactly', () => {
    const ok = sanitizePrompt({ name: 'p', arguments: [{ name: 'a', required: true }, { name: 'b.c' }] }, []);
    expect(ok?.arguments).toEqual([
      { name: 'a', description: null, required: true },
      { name: 'b.c', description: null, required: false },
    ]);
    for (const args of [[{ name: 'bad name' }], [{ name: 'a' }, { name: 'a' }], [{}], 'x']) {
      expect(sanitizePrompt({ name: 'p', arguments: args }, [])).toBeNull();
    }
    expect(sanitizePrompt({ name: 'has space' }, [])).toBeNull();
  });

  it('fingerprints the full upstream definition, ignoring key order and fields nobody sees', async () => {
    const prompt = { name: 'p', description: 'd', arguments: [{ name: 'a', required: true }] };
    const base = await itemFingerprint('prompt', prompt);
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      await itemFingerprint('prompt', { arguments: prompt.arguments, description: 'd', name: 'p', icons: [] }),
    ).toBe(base);
    // A change hidden past a cap or in a stripped character still counts.
    for (const changed of [
      { ...prompt, description: `d\u200b` },
      { ...prompt, description: `d${' '.repeat(2000)}x` },
      { ...prompt, arguments: [{ name: 'a', required: false }] },
    ]) {
      expect(await itemFingerprint('prompt', changed)).not.toBe(base);
    }
    const template = { uriTemplate: 'file:///{x}', name: 't' };
    expect(await itemFingerprint('resource_template', template)).not.toBe(await itemFingerprint('resource', template));
  });
});

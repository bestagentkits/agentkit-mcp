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
  unwrapResourceUri,
  wrapResourceUri,
} from '../../src/modules/gateway/resource-uris.js';
import { isMatchableUriTemplate } from '../../src/modules/gateway/uri-template.js';

const SECRET = 'synthetic-secret-value-01';

const enc = encodeURIComponent;

/** The wrapped remainder of `template`: its literal text encoded, the expansions given in order. */
function wrappedRest(template: string, ...expansions: string[]): string {
  const parsed = parseUriTemplate(template);
  if (!parsed) throw new Error('bad template');
  let next = 0;
  return parsed.parts.map((part) => ('literal' in part ? enc(part.literal) : (expansions[next++] ?? ''))).join('');
}

function expand(template: string, rest: string): string | null {
  const parsed = parseUriTemplate(template);
  if (!parsed) throw new Error('bad template');
  return expandFromWrapped(rest, parsed);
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
    ['file:///repos/{owner}/{repo}/readme', ['octo', 'hello'], 'file:///repos/octo/hello/readme'],
    ['https://api.example/items{?q,page}', ['?q=cats&page=2'], 'https://api.example/items?q=cats&page=2'],
    ['https://api.example/items{?q,page}', ['?page=2'], 'https://api.example/items?page=2'],
    ['https://api.example/items{?q,page}', [''], 'https://api.example/items'],
    ['https://api.example/s{?q}', ['?q=two%20words%2Bmore'], 'https://api.example/s?q=two%20words%2Bmore'],
    ['big:{n}', ['100'], 'big:100'],
    ['https://{tenant}.api.example/v1/data', ['acme'], 'https://acme.api.example/v1/data'],
    ['file:///docs{/path*}', ['/a/b/c.md'], 'file:///docs/a/b/c.md'],
    ['file:///docs/{+path}', ['guides/intro.md'], 'file:///docs/guides/intro.md'],
    ['https://api.example/q{?x}{&y}', ['?x=1', '&y=2'], 'https://api.example/q?x=1&y=2'],
    ['file:///notes/{name}{.ext}', ['todo', '.md'], 'file:///notes/todo.md'],
    ['https://api.example/v{;ver}/x', [';ver=2'], 'https://api.example/v;ver=2/x'],
    ['https://api.example/page{#section}', ['#a/b?c'], 'https://api.example/page#a/b?c'],
    ['https://api.example/x/{id:3}', ['abc'], 'https://api.example/x/abc'],
    ['https://api.example/x/{a,b}', ['1,2'], 'https://api.example/x/1,2'],
    ['https://api.example/list/{items}', ['a,b,c'], 'https://api.example/list/a,b,c'],
    ['https://api.example/u/{name}', ['caf%C3%A9'], 'https://api.example/u/caf%C3%A9'],
  ])('recovers the original expansion of %s', (template, expansions, expected) => {
    expect(expand(template, wrappedRest(template, ...expansions))).toBe(expected);
  });

  it('refuses a remainder that is not an expansion of the template', () => {
    const template = 'file:///repos/{owner}/readme';
    expect(expand(template, enc('file:///other/x/readme'))).toBeNull();
    expect(expand(template, `${enc('file:///repos/')}x${enc('/readme')}tail`)).toBeNull();
    expect(expand(template, enc('file:///repos/'))).toBeNull();
  });

  it('refuses path traversal and fragment truncation through a simple expression', () => {
    const template = 'file:///repos/{owner}/{repo}/readme';
    // The text between the literals is not what a simple expansion produces: `..`, raw `/` and `#`.
    expect(expand(template, `${enc('file:///repos/')}..${enc('/')}../etc/passwd#${enc('/readme')}`)).toBeNull();
    expect(expand(template, wrappedRest(template, '..', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, '.', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a', '../../etc'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a', 'b#frag'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a', 'b?x=1'))).toBeNull();
  });

  it('refuses a host swap through an expression in the authority', () => {
    const template = 'https://{tenant}.api.example/v1/data';
    expect(expand(template, `${enc('https://')}evil.test/x?${enc('.api.example/v1/data')}`)).toBeNull();
    expect(expand(template, wrappedRest(template, 'evil.test%2Fx%3F'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'user@evil.test'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'evil.test:8080'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'evil.test%3A8080'))).toBeNull();
    // A reserved expansion in the authority could name any host: the template never matches.
    expect(expand('https://{+host}/x', wrappedRest('https://{+host}/x', 'api.example'))).toBeNull();
    // Nor does a template whose scheme is an expression.
    expect(expand('{scheme}://host/{path}', `https${enc('://host/')}a`)).toBeNull();
    // A path expansion cannot open an authority the template does not have.
    expect(expand('opaque:{/a}{/b}', 'opaque%3A//evil.test')).toBeNull();
  });

  it('refuses percent-encoded dot-segments, slashes and non-canonical encodings', () => {
    const template = 'file:///repos/{owner}/{repo}/readme';
    expect(expand(template, wrappedRest(template, '%2e%2e', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, '%2E%2E', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a%2fb', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a%2Fb', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a%5Cb', 'x'))).toBeNull();
    expect(expand(template, wrappedRest(template, 'a%252Fb', 'x'))).toBeNull();
    // `-` is unreserved: an expander never encodes it, so `%2D` is no expansion.
    expect(expand(template, wrappedRest(template, 'a%2Db', 'x'))).toBeNull();
    // Lowercase hex is no expansion either.
    expect(expand(template, wrappedRest(template, 'caf%c3%a9', 'x'))).toBeNull();
    expect(expand('file:///docs{/path*}', wrappedRest('file:///docs{/path*}', '/a/../../etc'))).toBeNull();
    expect(expand('file:///docs{/path*}', wrappedRest('file:///docs{/path*}', '/a/%2e%2e'))).toBeNull();
  });

  it('keeps a reserved expansion inside the path', () => {
    const template = 'file:///docs/{+path}';
    for (const path of ['../etc/passwd', 'a/./b', 'a/%2e%2e/b', 'a/b%2Fc', 'a/b#x', 'a?b', 'a%5C..']) {
      expect(expand(template, wrappedRest(template, path)), path).toBeNull();
    }
    expect(
      expand('https://api.example/x{?q}{+rest}', wrappedRest('https://api.example/x{?q}{+rest}', '?q=1', '?y')),
    ).toBe('https://api.example/x?q=1?y');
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

describe('template matchability', () => {
  it('tells templates some expansion can match from those none can', () => {
    const matchable = (template: string) => {
      const parsed = parseUriTemplate(template);
      return parsed !== null && isMatchableUriTemplate(parsed);
    };
    for (const template of [
      'file:///repos/{owner}/{repo}/readme',
      'big:{n}',
      'https://api.example/x{?q,page}',
      'https://{tenant}.example/x',
      'file:///{+path}',
    ]) {
      expect(matchable(template), template).toBe(true);
    }
    for (const template of [
      '{scheme}://docs.example/{page}',
      '{+uri}',
      'https://{+host}/x',
      'https://{host}{+rest}',
      'https://docs.example:{+port}/x',
    ]) {
      expect(matchable(template), template).toBe(false);
    }
  });
});

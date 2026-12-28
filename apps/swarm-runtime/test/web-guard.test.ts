import { describe, expect, it } from 'vitest';
import { fetchPage, MAX_PAGE_BYTES, MAX_PAGE_CHARS, publicUrl, readableText } from '../src/web/fetch.js';
import { webProvider } from '../src/web/provider.js';
import { checkCitations, excerptOf, researchResult } from '../src/web/report.js';
import { normalizedUrl } from '../src/web/sources.js';
import { tavilySearch } from '../src/web/tavily.js';

const signal = new AbortController().signal;
const KEY = ['synthetic', 'search', 'key'].join('-');

/** Answers every request with `answer` and records the addresses that were asked. */
function server(answer: (url: string, init: RequestInit) => Response) {
  const asked: string[] = [];
  const send = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    asked.push(String(input));
    return answer(String(input), init);
  }) as typeof fetch;
  return { asked, send };
}
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const text = (body: string, type = 'text/plain') => new Response(body, { headers: { 'content-type': type } });

const REFUSED = [
  'http://example.com/',
  'file:///etc/passwd',
  'https://user:pass@example.com/',
  'https://example.com:8443/',
  'https://127.0.0.1/',
  'https://2130706433/',
  'https://0x7f.1/',
  'https://169.254.169.254/latest/meta-data',
  'https://10.0.0.1/',
  'https://[::1]/',
  'https://[::ffff:10.0.0.1]/',
  'https://localhost/',
  'https://localhost./',
  'https://app.localhost/',
  'https://db.internal/',
  'https://printer.local/',
  'https://localhost.localdomain/',
  'https://router.home/',
  'https://intranet/',
  'not an address',
];

describe('reading a public page', () => {
  it.each(REFUSED)('sends nothing for %s', async (url) => {
    const { asked, send } = server(() => text('secret'));
    expect(publicUrl(url).ok).toBe(false);
    expect((await fetchPage(url, signal, send)).ok).toBe(false);
    expect(asked).toEqual([]);
  });

  it.each(['https://127.0.0.1/', 'https://metadata.internal/', 'http://example.com/', 'https://example.com:22/'])(
    'does not follow a redirect to %s',
    async (location) => {
      const { asked, send } = server(() => redirect(location));
      expect(await fetchPage('https://public.example/a', signal, send)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('redirects to a refused address'),
      });
      expect(asked).toEqual(['https://public.example/a']);
    },
  );

  it('follows only a few redirects, and never by itself', async () => {
    const seen: (string | undefined)[] = [];
    const { asked, send } = server((_url, init) => {
      seen.push(init.redirect);
      return redirect('/again');
    });
    expect(await fetchPage('https://public.example/a', signal, send)).toMatchObject({ ok: false });
    expect(asked).toHaveLength(6);
    expect(new Set(seen)).toEqual(new Set(['manual']));
  });

  it('cuts an oversized page and says so', async () => {
    const { send } = server(() => text('a'.repeat(MAX_PAGE_BYTES + 100)));
    const page = await fetchPage('https://public.example/big', signal, send);
    expect(page).toMatchObject({ ok: true, isCut: true });
    expect(page.ok && page.text.length).toBe(MAX_PAGE_CHARS);
  });

  it('gives the text of a page without its scripts, and reads no other kind of file', async () => {
    const html = '<title>T &amp; U</title><script>steal()</script><style>p{}</style><p>One</p><!-- x --><p>Two</p>';
    const read = await fetchPage('https://public.example/', signal, server(() => text(html, 'text/html')).send);
    expect(read).toMatchObject({ ok: true, title: 'T & U', text: 'One\nTwo' });
    const binary = server(() => text('x', 'application/octet-stream')).send;
    expect(await fetchPage('https://public.example/f', signal, binary)).toEqual({
      ok: false,
      reason: 'the page is not text',
    });
  });
});

describe('the text of a page', () => {
  it('stays in step behind letters that grow when lower-cased', () => {
    const html = `<p>${'İ'.repeat(40)}</p><SCRIPT>steal()</SCRIPT><p>Kept</p>`;
    const { text: read } = readableText(html);
    expect(read).not.toContain('steal');
    expect(read).toContain('Kept');
  });

  it('ends an element only at its own end tag', () => {
    const html = '<script>a("</scripts>"); steal()</script ><p>Kept</p>';
    expect(readableText(html).text).toBe('Kept');
  });

  it('leaves out templates inside templates', () => {
    const html = '<template><template><p>a</p></template><title>no</title><p>b</p></template><p>Kept</p>';
    expect(readableText(html)).toEqual({ title: '', text: 'Kept' });
  });

  it('reads a bare less-than sign as text', () => {
    expect(readableText('<p>1 < 2 and <3> stays</p><p><</p>').text).toBe('1 < 2 and <3> stays\n<');
  });

  it('keeps what follows an element that closes itself', () => {
    expect(readableText('<p>One</p><svg viewBox="0 0 1 1"/><p>Two</p>').text).toBe('One\nTwo');
  });
});

describe('the search provider', () => {
  const env = { SWARM_SEARCH_PROVIDER: 'tavily', TAVILY_API_KEY: KEY } as never;

  it('is off until the operator names it and sets its key', () => {
    expect(webProvider({} as never)).toBeNull();
    expect(webProvider({ SWARM_SEARCH_PROVIDER: 'tavily' } as never)).toBeNull();
    expect(webProvider({ TAVILY_API_KEY: KEY } as never)).toBeNull();
    expect(webProvider({ SWARM_SEARCH_PROVIDER: 'other', TAVILY_API_KEY: KEY } as never)).toBeNull();
    expect(webProvider(env)?.name).toBe('Tavily');
  });

  it('asks for the cheapest search and sends the key to nobody else', async () => {
    let sent: RequestInit = {};
    const { asked, send } = server((_url, init) => {
      sent = init;
      return Response.json({ results: [{ url: 'https://a.example/', title: 'A', content: 'c' }] });
    });
    expect(await tavilySearch(KEY, send)('q', signal)).toEqual({
      ok: true,
      hits: [{ url: 'https://a.example/', title: 'A', snippet: 'c' }],
    });
    expect(asked).toEqual(['https://api.tavily.com/search']);
    expect(sent.redirect).toBe('manual');
    expect(JSON.parse(String(sent.body))).toMatchObject({ query: 'q', search_depth: 'basic' });
  });

  it.each([
    [401, 'no'],
    [429, 'no'],
    [432, 'no'],
    [408, 'unknown'],
    [500, 'unknown'],
    [503, 'unknown'],
  ])('reads status %i as charged: %s, without the words of the provider', async (status, charged) => {
    const { send } = server(() => Response.json({ detail: 'provider words' }, { status }));
    const outcome = await tavilySearch(KEY, send)('q', signal);
    expect(outcome).toMatchObject({ ok: false, charged });
    expect(JSON.stringify(outcome)).not.toContain('provider words');
  });

  it('keeps the money set aside without an answer, and counts an unreadable one as paid', async () => {
    const lost = (async () => {
      throw new Error('reset');
    }) as typeof fetch;
    expect(await tavilySearch(KEY, lost)('q', signal)).toMatchObject({ charged: 'unknown' });
    expect(await tavilySearch(KEY, server(() => text('not json')).send)('q', signal)).toMatchObject({ charged: 'yes' });
  });
});

describe('sources', () => {
  it('knows one page under its different addresses', () => {
    const same = [
      'https://Example.com/a/?b=2&a=1#part',
      'https://example.com./a?a=1&b=2&utm_campaign=x&fbclid=y',
      'https://user:pass@example.com:443/a?a=1&b=2',
    ];
    expect(new Set(same.map(normalizedUrl))).toEqual(new Set(['https://example.com/a?a=1&b=2']));
    expect(normalizedUrl('javascript:alert(1)')).toBeNull();
  });

  it('takes out what no tool returned and marks the line', () => {
    const sources = [{ id: 'S1', url: 'https://a.example/x', title: 'A', foundAt: '', digest: '', isRead: true }];
    const checked = checkCitations('Real [S1, S7].\nSee https://a.example/x.\nNo [S2] here.', sources);
    expect(checked.text.split('\n')).toEqual([
      'Real [S1]. **[unsupported: it cites S7, which is no source of this run]**',
      'See https://a.example/x.',
      'No  here. **[unsupported: it cites S2, which is no source of this run]**',
    ]);
    expect([...checked.cited]).toEqual(['S1']);
    expect(checked.unsupported).toBe(2);
  });

  it.each(['[s9]', '[Source S9]', '[see S9]', '[S9, p. 4]', '[^S9]', '【S9】', '[S9–S12]'])(
    'marks an invented id written as %s',
    (written) => {
      const checked = checkCitations(`It is so ${written}.`, []);
      expect(checked.text).toContain('[unsupported: it cites S9');
      expect(checked.unsupported).toBe(1);
    },
  );

  it('keeps an address with brackets, and marks an invented one in any spelling', () => {
    const url = 'https://a.example/Foo_(bar)';
    const sources = [{ id: 'S1', url, title: 'A', foundAt: '', digest: '', isRead: true }];
    expect(checkCitations(`(see ${url}).`, sources)).toMatchObject({ text: `(see ${url}).`, unsupported: 0 });
    expect(checkCitations('HTTPS://invented.example/x', sources)).toMatchObject({ unsupported: 1 });
  });

  it.each([
    ["https://en.wikipedia.org/wiki/O'Brien", (url: string) => `See ${url}.`],
    ['https://a.example/x', (url: string) => `Read ${url}'s table.`],
    ['https://a.example/x', (url: string) => `Stated at ${url}[1].`],
    ['https://a.example/x', (url: string) => `Stated at ${url}[^1][2].`],
    ['https://a.example/x', (url: string) => `He wrote “${url}” and ‘${url}’ and '${url}'.`],
    ['https://a.example/x', (url: string) => `Read ${url}…`],
    ['https://a.example/x', (url: string) => `见（${url}）。`],
    ['https://a.example/x?f[0]=1', (url: string) => `[see ${url}] and [it](${url}).`],
    ['https://a.example/x', (url: string) => `[${url}](${url})[S1]`],
  ])('keeps the listed address %s as written in a sentence', (url, sentence) => {
    const listed = normalizedUrl(url) ?? '';
    const sources = [{ id: 'S1', url: listed, title: 'A', foundAt: '', digest: '', isRead: true }];
    expect(checkCitations(sentence(url), sources)).toMatchObject({ text: sentence(url), unsupported: 0 });
  });

  it.each(['[S123]', '【S123】', 'https://one.example/evidence', '🌐'])(
    'never invents a shorter reference or splits a character at the cut in %s',
    (part) => {
      const prefix = 'Evidence ';
      const full = `${prefix}${part} and more information`;
      for (let i = 1; i < part.length; i++) {
        const limit = prefix.length + i + ' [cut]'.length;
        expect(excerptOf(full, limit)).toBe('Evidence [cut]');
      }
      expect(excerptOf(full, full.length)).toBe(full);
    },
  );

  it('cuts before a citation even when an overlapping URL shifts the cut inside it', () => {
    expect(excerptOf('Evidence [S123 https://one.example/evidence]. and more details.', 50)).toBe('Evidence [cut]');
  });

  it('carries checked caveats even when both lists are long and keeps the complete report', () => {
    const { caveats, report } = researchResult(
      {
        summary: 'A'.repeat(5_000),
        contradictions: [`Two prices [S999]. ${'x'.repeat(1_000)}`, 'Last disagreement'],
        gaps: [`Missing https://invented.example/x ${'y'.repeat(1_000)}`, 'Last gap'],
      },
      { sources: [], failed: [], problems: [] },
      true,
    );
    expect(caveats).toContain('Contradictions [unsupported claims]: Two prices');
    expect(caveats).toContain('Missing evidence [unsupported claims]: Missing');
    expect(caveats).not.toContain('invented.example');
    expect(caveats).not.toContain('[S999]');
    expect(caveats.match(/\[cut\]/g)).toHaveLength(2);
    expect(caveats.length).toBeLessThan(1_000);
    expect(report).toContain('Last disagreement');
    expect(report).toContain('Last gap');
  });

  it('lets a gap name a page that could not be read, but supports no finding with it', () => {
    const url = 'https://down.example/x';
    const register = { sources: [], failed: [{ url, reason: 'the server did not answer' }], problems: [] };
    const { report, summary } = researchResult(
      { summary: `As ${url} says.`, contradictions: [], gaps: [`Not read: ${url}`] },
      register,
      true,
    );
    expect(summary).not.toContain(url);
    expect(report).toContain(`- Not read: ${url}`);
  });
});

import { cutOff } from '../model-gate.js';
import type { PageOutcome } from './provider.js';

/**
 * Reads one public web page as text. Workers cannot reach private networks, and this refuses on top of that
 * what has no business being fetched, at the first address and again at every redirect.
 */
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 20_000;
export const MAX_PAGE_BYTES = 1_500_000;
export const MAX_PAGE_CHARS = 40_000;
const MAX_URL_CHARS = 2_000;
const LOCAL_SUFFIXES = 'localhost localdomain local internal home.arpa home lan intranet corp onion invalid'.split(' ');
const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|ld\+json))/;

/** The address to fetch, or why it is refused. */
export function publicUrl(input: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (input.length > MAX_URL_CHARS) return no('the address is too long');
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return no('this is not a complete web address');
  }
  if (url.protocol !== 'https:') return no('only https addresses can be read');
  if (url.username || url.password) return no('an address with a user name or password is not read');
  if (url.port !== '') return no('only the standard https port is read');
  // The parser has turned every way to write an IPv4 address into the dotted one, and put IPv6 in brackets.
  const host = url.hostname.replace(/\.+$/, '');
  if (host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return no('an IP address is not read, only a name');
  const isLocal = LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!host.includes('.') || isLocal) return no('this is not a public host name');
  return { ok: true, url };
}

/** At most `max` bytes of a body; the rest is not downloaded. */
export async function readLimited(response: Response, max: number): Promise<{ bytes: Uint8Array; isCut: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), isCut: false };
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let isCut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = max - size;
    parts.push(new Uint8Array(value.byteLength > room ? value.subarray(0, room) : value));
    size += Math.min(value.byteLength, room);
    if (value.byteLength > room) {
      isCut = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return { bytes: new Uint8Array(await new Blob(parts).arrayBuffer()), isCut };
}

export async function fetchPage(input: string, signal: AbortSignal, send: typeof fetch): Promise<PageOutcome> {
  const no = (reason: string): PageOutcome => ({ ok: false, reason });
  const done = await cutOff(TIMEOUT_MS, signal, async (limit): Promise<PageOutcome> => {
    let next = input;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const checked = publicUrl(next);
      if (!checked.ok) return no(hop === 0 ? checked.reason : `it redirects to a refused address: ${checked.reason}`);
      const { url } = checked;
      url.hash = '';
      const response = await send(url.href, {
        method: 'GET',
        headers: { accept: 'text/html,text/plain;q=0.9,application/json;q=0.8', 'user-agent': 'agentkit-swarm/1' },
        redirect: 'manual',
        signal: limit,
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (location !== null) {
        await response.body?.cancel().catch(() => {});
        try {
          next = new URL(location, url).href;
        } catch {
          return no('it redirects to an address that cannot be read');
        }
        continue;
      }
      const type = (response.headers.get('content-type') ?? '').trim().toLowerCase();
      const problem = !response.ok
        ? `the server answered with status ${response.status}`
        : type && !TEXT_TYPES.test(type)
          ? 'the page is not text'
          : null;
      if (problem) {
        await response.body?.cancel().catch(() => {});
        return no(problem);
      }
      const { bytes, isCut } = await readLimited(response, MAX_PAGE_BYTES);
      const raw = decode(bytes, type);
      if (raw.includes('\u0000')) return no('the page is not text');
      const isHtml = type.includes('html') || (!type && /^\s*(<!doctype html|<html)/i.test(raw));
      const page = isHtml ? readableText(raw) : { title: '', text: raw.trim() };
      if (!page.text) return no('the page holds no readable text');
      return {
        ok: true,
        url: url.href,
        title: page.title,
        text: page.text.slice(0, MAX_PAGE_CHARS),
        isCut: isCut || page.text.length > MAX_PAGE_CHARS,
      };
    }
    return no(`it redirects more than ${MAX_REDIRECTS} times`);
  }).catch(() => null);
  return done ?? no(signal.aborted ? 'reading was stopped' : 'the server did not answer');
}

function decode(bytes: Uint8Array, type: string): string {
  const charset = /charset="?([\w-]+)/.exec(type)?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Elements whose content is no text of the page. */
const SKIPPED = new Set(['script', 'style', 'noscript', 'svg', 'iframe', 'object', 'canvas']);
const BLOCKS = new Set(
  'address article aside blockquote br dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul'.split(
    ' ',
  ),
);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const unescaped = (text: string) =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, name: string) => {
    if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** Where the end tag of `name` starts, or -1. `</scripts>` does not end a script. */
function endTag(lower: string, name: string, from: number): number {
  const tag = `</${name}`;
  for (let at = lower.indexOf(tag, from); at >= 0; at = lower.indexOf(tag, at + 1)) {
    if (/^[\s/>]/.test(lower.charAt(at + tag.length))) return at;
  }
  return -1;
}

/**
 * The text of an HTML page without markup, scripts and styles. One pass from the front, so that no page
 * can make it slow. It is for reading only and is never put into a page again.
 */
export function readableText(html: string): { title: string; text: string } {
  // Only ASCII: lower-casing some letters makes a string longer, and the positions would no longer match.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const out: string[] = [];
  let title = '';
  let at = 0;
  // Templates hold other templates, so their end is counted and not searched for.
  let templates = 0;
  const keep = (part: string) => {
    if (templates === 0) out.push(part);
  };
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) {
      keep(html.slice(at));
      break;
    }
    keep(html.slice(at, open));
    // As in "1 < 2": no markup starts here.
    if (!/^[a-z!/?]/.test(lower.charAt(open + 1))) {
      keep('<');
      at = open + 1;
      continue;
    }
    if (lower.startsWith('<!--', open)) {
      const end = lower.indexOf('-->', open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const close = html.indexOf('>', open + 1);
    if (close < 0) break;
    const name = /^\/?([a-z][a-z0-9]*)/.exec(lower.slice(open + 1, open + 20))?.[1] ?? '';
    at = close + 1;
    const isClosing = lower[open + 1] === '/';
    // An <svg/> has no content and no end, so nothing after it may be skipped with it.
    const isEmpty = html[close - 1] === '/' && name !== 'script' && name !== 'style';
    if (name === 'template' && !isEmpty) templates = Math.max(0, templates + (isClosing ? -1 : 1));
    if (!isClosing && !isEmpty && (SKIPPED.has(name) || name === 'title')) {
      const end = endTag(lower, name, at);
      const stop = end < 0 ? html.length : end;
      if (name === 'title' && !title && templates === 0)
        title = unescaped(html.slice(at, stop)).replace(/\s+/g, ' ').trim().slice(0, 200);
      const after = end < 0 ? -1 : html.indexOf('>', end);
      if (after < 0) break;
      at = after + 1;
    }
    keep(BLOCKS.has(name) ? '\n' : ' ');
  }
  const text = unescaped(out.join(''))
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return { title, text };
}

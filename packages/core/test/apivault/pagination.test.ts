import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod/v4';
import {
  INITIAL_PAGINATION_STATE,
  MAX_LINK_HEADER_LENGTH,
  nextPage,
  type PageRequest,
  type PageResponse,
  type PaginationSpecInput,
  type PaginationState,
  parseLinkHeader,
  parsePaginationSpec,
  type QueryParams,
  safeNextLink,
} from '../../src/apivault/pagination.js';

const URL_BASE = 'https://api.example.com/v1/items';

const ok = (body: unknown, headers: Record<string, string> = {}): PageResponse => ({ status: 200, headers, body });
const request = (params: Record<string, string> = {}, url = URL_BASE): PageRequest => ({ url, params });
const spec = (input: PaginationSpecInput) => parsePaginationSpec(input);
const items = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i }));

/** Drive a spec over a fake API until it stops; returns every request's params and the last step. */
function drive(
  input: PaginationSpecInput,
  serve: (params: QueryParams) => PageResponse,
  url = URL_BASE,
): { requests: QueryParams[]; stop: string | undefined; state: PaginationState } {
  const paginate = spec(input);
  let params: QueryParams = {};
  let state = INITIAL_PAGINATION_STATE;
  const requests: QueryParams[] = [];
  for (let guard = 0; guard < 1000; guard++) {
    requests.push(params);
    const step = nextPage(paginate, { url, params }, serve(params), state);
    state = step.state;
    if (!step.next) return { requests, stop: step.stop, state };
    params = step.next.params;
  }
  throw new Error('pagination did not stop');
}

describe('pagination specs', () => {
  it('fills defaults and validates', () => {
    expect(spec({ style: 'page', perPage: 50 })).toMatchObject({
      pageParam: 'page',
      perPageParam: 'per_page',
      firstPage: 1,
      maxPages: 10,
      maxItems: 1000,
    });
    expect(spec({ style: 'offset', limit: 20 })).toMatchObject({ offsetParam: 'offset', limitParam: 'limit' });
  });

  it.each([
    [{ style: 'cursor', cursorPath: 'meta.next', cursorParam: 'cursor', maxPages: 1000 }],
    [{ style: 'cursor', cursorPath: 'meta[', cursorParam: 'cursor' }],
    [{ style: 'cursor', cursorPath: 'next', cursorParam: 'bad param' }],
    [{ style: 'page', perPage: 0 }],
    [{ style: 'offset', limit: 10, extra: true }],
    [{ style: 'link', pathPrefix: 'relative' }],
    [{ style: 'unknown' }],
    [{ style: 'page', perPage: 10, maxItems: 10_000_000 }],
  ])('refuses %j', (input) => {
    expect(() => parsePaginationSpec(input)).toThrow(ZodError);
  });
});

describe('cursor pagination', () => {
  const cursorSpec = { style: 'cursor', cursorPath: 'meta.next', cursorParam: 'after', itemsPath: 'data' } as const;

  it('follows the cursor and stops when it is missing', () => {
    const pages: Record<string, PageResponse> = {
      '': ok({ data: items(2), meta: { next: 'c1' } }),
      c1: ok({ data: items(2), meta: { next: 42 } }),
      '42': ok({ data: items(1), meta: { next: null } }),
    };
    const run = drive(cursorSpec, (params) => pages[params.after ?? ''] as PageResponse);
    expect(run.requests.map((p) => p.after)).toEqual([undefined, 'c1', '42']);
    expect(run.stop).toBe('no_next');
    expect(run.state).toEqual({ pages: 3, items: 5 });
  });

  it('keeps the other params and stops on a repeated cursor or a non-scalar one', () => {
    const step = nextPage(spec(cursorSpec), request({ q: 'x', after: 'c1' }), ok({ data: [], meta: { next: 'c2' } }));
    expect({ ...step.next?.params }).toEqual({ q: 'x', after: 'c2' });
    const repeat = nextPage(spec(cursorSpec), request({ after: 'c1' }), ok({ data: [1], meta: { next: 'c1' } }));
    expect(repeat.stop).toBe('repeated_request');
    const object = nextPage(spec(cursorSpec), request(), ok({ data: [1], meta: { next: { evil: 1 } } }));
    expect(object.stop).toBe('invalid_cursor');
    const long = nextPage(spec(cursorSpec), request(), ok({ data: [1], meta: { next: 'x'.repeat(5000) } }));
    expect(long.stop).toBe('invalid_cursor');
  });

  it('stops on an error status without counting the page', () => {
    const step = nextPage(
      spec(cursorSpec),
      request(),
      { status: 500, headers: {}, body: null },
      { pages: 2, items: 9 },
    );
    expect(step).toEqual({ next: null, stop: 'error_status', state: { pages: 2, items: 9 } });
  });
});

describe('page and offset pagination', () => {
  it('counts pages until a short page', () => {
    const run = drive({ style: 'page', perPage: 3 }, (params) => ok(items(params.page === '3' ? 1 : 3)));
    expect(run.requests.map((p) => p.page)).toEqual([undefined, '2', '3']);
    expect(run.requests[1]?.per_page).toBe('3');
    expect(run.stop).toBe('last_page');
    expect(run.state.items).toBe(7);
  });

  it('starts from page 0 when configured and stops on an empty page', () => {
    const run = drive({ style: 'page', perPage: 2, firstPage: 0 }, (params) => ok(params.page === '2' ? [] : items(2)));
    expect(run.requests.map((p) => p.page)).toEqual([undefined, '1', '2']);
    expect(run.stop).toBe('last_page');
  });

  it('advances the offset by the items returned and stops at the total', () => {
    const run = drive({ style: 'offset', limit: 4, itemsPath: 'results', totalPath: 'total' }, () =>
      ok({ results: items(4), total: 10 }),
    );
    expect(run.requests.map((p) => p.offset)).toEqual([undefined, '4', '8']);
    expect(run.stop).toBe('last_page');
  });

  it('stops when the items cannot be found', () => {
    const step = nextPage(spec({ style: 'offset', limit: 4, itemsPath: 'results' }), request(), ok({ other: 1 }));
    expect(step.stop).toBe('items_not_found');
  });
});

describe('caps', () => {
  it('stops at maxPages', () => {
    const run = drive({ style: 'page', perPage: 1, maxPages: 4 }, () => ok(items(1)));
    expect(run.requests).toHaveLength(4);
    expect(run.stop).toBe('max_pages');
  });

  it('stops at maxItems', () => {
    const run = drive({ style: 'page', perPage: 10, maxItems: 25 }, () => ok(items(10)));
    expect(run.requests).toHaveLength(3);
    expect(run.stop).toBe('max_items');
    expect(run.state.items).toBe(30);
  });

  it('stops an API that always returns a next cursor', () => {
    let n = 0;
    const run = drive({ style: 'cursor', cursorPath: 'next', cursorParam: 'c', itemsPath: 'data' }, () => {
      n += 1;
      return ok({ data: [n], next: `c${n}` });
    });
    expect(run.requests).toHaveLength(10);
    expect(run.stop).toBe('max_pages');
  });
});

describe('link pagination', () => {
  const linkSpec = { style: 'link' } as const;
  const linkTo = (target: string, rel = 'next') => ok([1], { Link: `<${target}>; rel="${rel}"` });

  it('follows a same-origin next link and returns only its params', () => {
    const step = nextPage(
      spec(linkSpec),
      request({ page: '1' }),
      ok([1], {
        link: '<https://api.example.com/v1/items?page=1>; rel="prev", <https://api.example.com/v1/items?page=2&per_page=50>; rel="next"',
      }),
    );
    expect(step.next).not.toBeNull();
    expect({ ...step.next?.params }).toEqual({ page: '2', per_page: '50' });
    expect(step.next?.path).toBeUndefined();
    expect(Object.getPrototypeOf(step.next?.params)).toBeNull();
  });

  it('resolves relative links and reads rel lists and Headers objects', () => {
    const headers = new Headers({ Link: '</v1/items?cursor=abc>; title="x;y,z"; rel="last next"' });
    const step = nextPage(spec(linkSpec), request(), { status: 200, headers, body: [] });
    expect({ ...step.next?.params }).toEqual({ cursor: 'abc' });
  });

  it.each([
    ['another host', 'https://evil.example.org/v1/items?page=2'],
    ['a subdomain', 'https://x.api.example.com/v1/items?page=2'],
    ['another scheme', 'http://api.example.com/v1/items?page=2'],
    ['another port', 'https://api.example.com:8443/v1/items?page=2'],
    ['a protocol-relative host', '//evil.example.org/v1/items?page=2'],
    ['credentials', 'https://user:pw@api.example.com/v1/items?page=2'],
    ['another path', 'https://api.example.com/v1/admin?page=2'],
    ['a sibling path sharing a prefix', 'https://api.example.com/v1/items-secret?page=2'],
    ['a dot-segment escape', 'https://api.example.com/v1/items/../admin?page=2'],
    ['an encoded dot-segment escape', 'https://api.example.com/v1/items/%2e%2e/admin?page=2'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['duplicate params', 'https://api.example.com/v1/items?page=2&page=3'],
  ])('refuses a next link to %s', (_name, target) => {
    const step = nextPage(spec(linkSpec), request(), linkTo(target));
    expect(step.next).toBeNull();
    expect(step.stop).toBe('unsafe_next_link');
  });

  it('allows a configured path prefix that contains the original path, and returns the path', () => {
    const prefixed = spec({ style: 'link', pathPrefix: '/v1' });
    const step = nextPage(prefixed, request(), linkTo('/v1/items/page/2?x=1'));
    expect(step.next?.path).toBe('/v1/items/page/2');
    expect(nextPage(prefixed, request(), linkTo('/v2/items')).stop).toBe('unsafe_next_link');
    const unrelated = spec({ style: 'link', pathPrefix: '/other' });
    expect(nextPage(unrelated, request(), linkTo('/other/items')).stop).toBe('unsafe_next_link');
  });

  it('stops without a next relation and on malformed or oversized headers', () => {
    expect(nextPage(spec(linkSpec), request(), linkTo('/v1/items?page=0', 'prev')).stop).toBe('no_next');
    expect(nextPage(spec(linkSpec), request(), ok([1])).stop).toBe('no_next');
    expect(nextPage(spec(linkSpec), request(), ok([1], { link: 'garbage' })).stop).toBe('unsafe_next_link');
    const huge = `<${'/v1/items?a=1'.padEnd(MAX_LINK_HEADER_LENGTH, 'x')}>; rel=next`;
    expect(nextPage(spec(linkSpec), request(), ok([1], { link: huge })).stop).toBe('unsafe_next_link');
    expect(nextPage(spec(linkSpec), request({ page: '2' }), linkTo('/v1/items?page=2')).stop).toBe('repeated_request');
  });

  it('parses Link headers linearly', () => {
    expect(parseLinkHeader('<a>; rel=next, <b>; rel="prev first"')).toEqual([
      { uri: 'a', rel: ['next'] },
      { uri: 'b', rel: ['prev', 'first'] },
    ]);
    const hostile = `<x>${'; a="'.repeat(1)}${'\\"'.repeat(3000)}`;
    const start = performance.now();
    expect(parseLinkHeader(hostile)).toBeNull();
    expect(parseLinkHeader(Array.from({ length: 40 }, () => '<a>; rel=x').join(', '))).toBeNull();
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('exposes the same-origin check directly', () => {
    expect(safeNextLink('?page=2', 'https://api.example.com/v1/items?page=1')).toMatchObject({
      path: '/v1/items',
    });
    expect(safeNextLink('https://api.example.com/v1/items', 'ftp://api.example.com/v1/items')).toBeNull();
    expect(safeNextLink('/v1/items', 'not a url')).toBeNull();
  });

  it('keeps __proto__ query params as plain data', () => {
    const step = nextPage(spec(linkSpec), request(), linkTo('/v1/items?__proto__=x&constructor=y'));
    const params = step.next?.params as Record<string, string>;
    expect(Object.getPrototypeOf(params)).toBeNull();
    expect(Object.hasOwn(params, '__proto__')).toBe(true);
    expect(params.constructor).toBe('y');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

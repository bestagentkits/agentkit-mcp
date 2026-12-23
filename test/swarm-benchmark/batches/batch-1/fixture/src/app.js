import { addItem, findItem, findMember } from './catalog.js';
import { exportItems, importItems } from './csv.js';
import { LibraryError } from './errors.js';
import { freeCopies, placeHold } from './holds.js';
import { checkOut, giveBack } from './loans.js';
import { overdueNotices } from './notices.js';
import { memberPage } from './page.js';
import { defaultPolicy } from './policy.js';

const json = (status, body) => ({ status, type: 'application/json', body });

/** The service without a network: `handle` takes one request and answers it. */
export function createApp({ store, clock = () => new Date(), policy = defaultPolicy }) {
  const now = () => clock().toISOString();

  const listItems = async () => {
    const state = await store.read();
    return json(200, { items: state.items.map((item) => ({ ...item, available: freeCopies(state, item) })) });
  };

  const createItem = async ({ body }) => json(201, await store.update((state) => addItem(state, body, policy)));

  const downloadItems = async () => ({ status: 200, type: 'text/csv', body: exportItems(await store.read()) });

  const uploadItems = async ({ body }) =>
    json(201, { items: await store.update((state) => importItems(state, body, policy)) });

  const lend = async ({ body }) => {
    const state = await store.read();
    const loan = checkOut(state, body, now(), policy);
    await store.save(state);
    return json(201, loan);
  };

  const takeBack = async ({ params: [id] }) =>
    json(200, await store.update((state) => giveBack(state, id, now(), policy)));

  const hold = async ({ body }) => {
    const placed = await store.update((state) =>
      placeHold(state, findItem(state, body.itemId), findMember(state, body.memberId), now()),
    );
    return json(201, placed);
  };

  const showMember = async ({ params: [id] }) => {
    const state = await store.read();
    const member = findMember(state, id);
    return { status: 200, type: 'text/html', body: memberPage(state, member, now(), policy) };
  };

  const listNotices = async () => json(200, { notices: overdueNotices(await store.read(), now(), policy) });

  const routes = [
    ['GET', /^\/items$/, listItems],
    ['POST', /^\/items$/, createItem],
    ['GET', /^\/items\.csv$/, downloadItems],
    ['POST', /^\/items\/import$/, uploadItems],
    ['POST', /^\/loans$/, lend],
    ['POST', /^\/loans\/([^/]+)\/return$/, takeBack],
    ['POST', /^\/holds$/, hold],
    ['GET', /^\/members\/([^/]+)$/, showMember],
    ['GET', /^\/notices$/, listNotices],
  ];

  async function handle({ method, url, body = {} }) {
    try {
      const { pathname, searchParams } = new URL(url, 'http://desk');
      for (const [routeMethod, pattern, answer] of routes) {
        const match = method === routeMethod && pattern.exec(pathname);
        if (match) return await answer({ params: match.slice(1).map(decodeURIComponent), query: searchParams, body });
      }
      throw new LibraryError(404, 'not_found', `Nothing answers ${method} ${pathname}.`);
    } catch (error) {
      if (error instanceof LibraryError) {
        return json(error.status, { error: { code: error.code, message: error.message } });
      }
      return json(500, { error: { code: 'internal', message: 'Something went wrong. Nothing was changed.' } });
    }
  }

  return { handle };
}

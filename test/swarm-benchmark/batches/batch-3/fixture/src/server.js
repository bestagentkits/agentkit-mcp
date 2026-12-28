import http from 'node:http';
import { text } from 'node:stream/consumers';
import { setHolidays } from './calendar.js';
import { continueNumbers } from './invoices.js';
import { setFamilyDiscount } from './pricing.js';
import { routes } from './routes.js';
import { Refusal, School } from './school.js';
import { defaultSettings } from './settings.js';

const table = Object.entries(routes).map(([route, handler]) => {
  const [method, path] = route.split(' ');
  return { method, pattern: new RegExp(`^${path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler };
});

function readParams({ groups = {} }) {
  try {
    return Object.fromEntries(Object.entries(groups).map(([name, part]) => [name, decodeURIComponent(part)]));
  } catch {
    throw new Refusal(400, 'This address is not written correctly.');
  }
}

function parseJson(raw) {
  try {
    const body = JSON.parse(raw || '{}');
    if (body !== null && typeof body === 'object') return body;
  } catch {
    // Refused below, like everything else that is not an object.
  }
  throw new Refusal(400, 'The request has to be a JSON object.');
}

async function answer(school, request) {
  const { pathname, searchParams: query } = new URL(request.url, 'http://office');
  for (const { method, pattern, handler } of table) {
    const match = method === request.method && pattern.exec(pathname);
    if (!match) continue;
    const params = readParams(match);
    const body = method === 'POST' ? parseJson(await text(request)) : undefined;
    return handler({ school, params, query, body });
  }
  throw new Refusal(404, `There is nothing at ${request.method} ${pathname}.`);
}

function explain(error) {
  if (error instanceof Refusal) return { status: error.status, json: { error: error.message } };
  console.error(error);
  return { status: 500, json: { error: 'Something went wrong on our side. Please try again.' } };
}

/** The office as a http.Server that does not listen yet. */
export function createServer({ journal, settings = defaultSettings, clock = () => new Date() }) {
  const school = new School({ journal, settings, clock });
  setHolidays(settings.holidays);
  setFamilyDiscount(settings.familyDiscountPercent);
  continueNumbers(school);

  return http.createServer(async (request, response) => {
    const { status, json, html, headers } = await answer(school, request).catch(explain);
    const type = html === undefined ? 'application/json' : 'text/html';
    response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, ...headers });
    response.end(html ?? JSON.stringify(json));
  });
}

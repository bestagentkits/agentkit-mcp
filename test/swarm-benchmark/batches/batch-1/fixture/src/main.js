import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { createApp } from './app.js';
import { createStore, fileBackend } from './store.js';

const app = createApp({ store: createStore(fileBackend(process.env.STATE_FILE ?? 'lending-desk.json')) });

const server = createServer(async (request, response) => {
  const raw = await text(request);
  let body = raw;
  if (request.headers['content-type']?.startsWith('application/json')) {
    try {
      body = JSON.parse(raw);
    } catch {
      response.writeHead(400).end();
      return;
    }
  }
  const answer = await app.handle({ method: request.method, url: request.url, body: body || undefined });
  response.writeHead(answer.status, { 'content-type': `${answer.type}; charset=utf-8` });
  response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
});

server.listen(Number(process.env.PORT ?? 8080));

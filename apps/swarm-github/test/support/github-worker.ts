/** The real Worker, with api.github.com served by the fake that `UPSTREAM` names. */
import { env } from 'cloudflare:workers';

const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const { origin, pathname, search } = new URL(request.url);
  if (origin !== 'https://api.github.com') throw new Error(`Unexpected request to ${origin}`);
  return real(new Request(env.UPSTREAM + pathname + search, request));
};

export { default, GitHubDelivery, RepositoryCredentials } from '../../src/index.js';

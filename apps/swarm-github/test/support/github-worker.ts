/** The real Worker, with GitHub served by the fake that `UPSTREAM` names. */
import { env } from 'cloudflare:workers';

const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const { origin, pathname, search } = new URL(request.url);
  if (!['https://api.github.com', 'https://github.com'].includes(origin))
    throw new Error(`Unexpected request to ${origin}`);
  return real(new Request(env.UPSTREAM + pathname + search, request));
};

export {
  default,
  GitHubConnection,
  GitHubDelivery,
  GitHubStatus,
  RepositoryCredentials,
} from '../../src/index.js';

import { describe, expect, it } from 'vitest';
import { gitHubAppRegistration } from '../src/app/pages/swarm-github-setup.js';

describe('GitHub App setup', () => {
  it('prefills GitHub with the current gateway origin and only the required grants', () => {
    const links = gitHubAppRegistration('https://gw.example:9443/console/swarm/github?code=abc&state=other#frag');
    expect(links?.callback).toBe('https://gw.example:9443/console/swarm/github');
    expect(links?.webhook).toBe('https://gw.example:9443/webhooks/github/swarm');
    const url = new URL(links?.registration ?? '');
    expect(url.origin + url.pathname).toBe('https://github.com/settings/apps/new');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      url: 'https://gw.example:9443',
      'callback_urls[]': links?.callback,
      webhook_url: links?.webhook,
      webhook_active: 'true',
      request_oauth_on_install: 'false',
      public: 'false',
      contents: 'write',
      pull_requests: 'write',
      issues: 'read',
      checks: 'read',
      statuses: 'read',
    });
  });

  it('preserves local development ports and rejects insecure remote or non-web addresses', () => {
    expect(gitHubAppRegistration('http://localhost:8787')?.callback).toBe('http://localhost:8787/console/swarm/github');
    expect(gitHubAppRegistration('http://gw.example')).toBeNull();
    expect(gitHubAppRegistration('file:///tmp/page')).toBeNull();
  });
});

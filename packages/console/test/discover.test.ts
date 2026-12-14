import { describe, expect, it } from 'vitest';
import {
  addFormProblem,
  CONNECTION_NAME,
  initialConnection,
  matchingConnection,
} from '../src/app/pages/connection-new.js';
import { matchesTransport } from '../src/app/pages/discover.js';
import { connectedServers, connectionName } from '../src/app/pages/server-detail.js';

describe('server discovery and setup', () => {
  it('suggests valid editable names for registry identifiers', () => {
    expect(connectionName('io.example/My.Server')).toEqual('my-server');
    for (const name of ['org/123', 'org/_tool', `org/${'x'.repeat(200)}`, 'org/']) {
      expect(connectionName(name)).toMatch(CONNECTION_NAME);
    }
  });
  it('allows multiple transports but only offers setup for compatible remotes', () => {
    const item = {
      name: 'org/notes',
      title: 'Notes',
      description: '',
      version: '1',
      packaged: true,
      sse: true,
      requiresSetup: false,
      endpoints: [],
      publisher: 'org',
      website: null,
      requiredHeaders: {},
    };
    expect(matchesTransport(item, 'package')).toBe(true);
    expect(matchesTransport(item, 'sse')).toBe(true);
    expect(matchesTransport(item, 'http')).toBe(false);
    expect(matchesTransport({ ...item, endpoints: ['https://notes.test/'] }, 'http')).toBe(true);
  });
  it('starts a single required header empty and keeps OAuth setup available for servers without headers', () => {
    const setup = initialConnection('notes', 'https://notes.test', 'X-Key');
    expect(setup).toMatchObject({ auth: 'api_key', headerName: 'X-Key', headerValue: '' });
    expect(addFormProblem(setup)).toMatch(/key or token/);
    expect(initialConnection('notes', 'https://notes.test').auth).toBe('none');
  });
  it('matches only existing accounts for the endpoints on the current card', () => {
    const row = { id: '1', name: 'one', url: 'https://notes.test/mcp' };
    const second = { ...row, id: '2', name: 'two' };
    expect(
      connectedServers({ endpoints: [row.url] }, [row, second, { ...row, url: 'https://notes.test/other' }]),
    ).toEqual([row, second]);
  });
  it('recognizes saved normalized endpoints and keeps distinct paths separate', () => {
    const row = { name: 'notes', url: 'https://notes.test/', id: 'notes-1' };
    expect(matchingConnection([row], 'https://NOTES.test:443')).toBe(row);
    expect(matchingConnection([row], 'https://notes.test/mcp')).toBeUndefined();
    expect(matchingConnection([row], 'invalid')).toBeUndefined();
  });
  it('does not open a review with URL credentials or fragments', () => {
    for (const url of ['https://user:pass@notes.test', 'https://notes.test/#secret']) {
      expect(addFormProblem({ name: 'notes', url, auth: 'none', headerName: '', headerValue: '' })).toMatch(
        /credentials/,
      );
    }
  });
});

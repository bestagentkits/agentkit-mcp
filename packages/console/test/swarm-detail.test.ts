import { describe, expect, it } from 'vitest';
import { messageLabel, readFor, sourcesIn, sourcesOf } from '../src/app/swarm-detail.js';

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
const file = (name: string, more: Record<string, unknown> = {}) =>
  ({ artifactId: name, direction: 'output', state: 'ready', assignmentId: 'main', name, ...more }) as never;

describe('the sources of research', () => {
  const run = (state = 'available', finished = true) =>
    ({ finished, content: { state, availableUntil: null, runtimeDeletion: null } }) as never;
  const listed = (files: never[] | undefined, of = run()) => sourcesOf(of, files, 'main', 0);

  it('reads the newest ready list that an agent handed over', () => {
    expect(listed([file('sources.json'), file('sources-2.json'), file('report.md')])).toEqual({
      artifactId: 'sources-2.json',
      note: null,
    });
    const none = { artifactId: null, note: 'This agent handed over no list of sources.' };
    expect(listed([file('task-1-sources.json', { assignmentId: 'task-1' })])).toEqual(none);
    expect(listed([file('sources.json', { direction: 'input' })])).toEqual(none);
  });

  it('says what became of a list that cannot be read', () => {
    const noteOf = (state: string, reason: string | null = null) =>
      listed([file('sources.json', { state, reason, artifactId: null })]).note;
    expect(noteOf('pending')).toBe('A list of sources is still being saved.');
    expect(noteOf('refused', 'too_large')).toContain('not saved. It is too large');
    expect(noteOf('quarantined', 'holds_secret')).toContain('held back');
    expect(noteOf('deleted')).toBe('A list of sources was deleted.');
    // An older list stays readable, and the newer one is still told about.
    expect(listed([file('sources.json'), file('sources-2.json', { state: 'pending', artifactId: null })])).toEqual({
      artifactId: 'sources.json',
      note: 'A list of sources is still being saved.',
    });
  });

  it('calls no list absent before it is known', () => {
    expect(listed(undefined)).toEqual({ artifactId: null, note: null });
    expect(listed([], run('collecting')).note).toBe('The files of this run are still being saved.');
    expect(listed([], run('working', false)).note).toBe('Sources are listed once the run is over.');
    expect(listed([file('sources.json')], run('deleted')).note).toContain('deleted with the content');
  });

  it('links only web addresses', () => {
    const [web, script] = sourcesIn(
      bytes({
        sources: [
          { id: 'S1', url: 'https://example.com/a', title: 'A page', isRead: true, isCited: true },
          { id: 'S2', url: 'javascript:alert(1)', title: '' },
        ],
      }),
    ) as NonNullable<ReturnType<typeof sourcesIn>>;
    expect(web).toEqual({
      id: 'S1',
      title: 'A page',
      href: 'https://example.com/a',
      host: 'example.com',
      use: 'page read, cited',
    });
    expect(script).toMatchObject({ href: null, title: 'javascript:alert(1)' });
  });

  it('gives nothing for bytes that are no such list', () => {
    expect(sourcesIn(new TextEncoder().encode('not json').buffer as ArrayBuffer)).toBeNull();
    expect(sourcesIn(bytes({ sources: 'x' }))).toBeNull();
    expect(sourcesIn(bytes(null))).toBeNull();
  });
});

describe('the label of a message', () => {
  const decision = (version: number, replaced = false) =>
    ({ kind: 'decision', topic: 'Database', version, replaced }) as never;

  it('says when a later decision on the topic replaced one', () => {
    const all = [decision(1), decision(2)];
    expect(messageLabel(all[0] as never, all)).toBe('Decision on “Database” (replaced later)');
    expect(messageLabel(all[1] as never, all)).toBe('Decision on “Database”');
  });

  it('says it also when the later one is on a page not read yet', () => {
    const first = decision(1, true);
    expect(messageLabel(first, [first])).toBe('Decision on “Database” (replaced later)');
  });
});

describe('what was read of the sources', () => {
  it('counts only for the list it was read from', () => {
    const read = { artifactId: 'sources.json', sources: [], failure: 'gone' };
    expect(readFor(read, 'sources.json')).toBe(read);
    expect(readFor(read, 'sources-2.json')).toEqual({});
    expect(readFor(read, null)).toEqual({});
    expect(readFor(null, 'sources.json')).toEqual({});
  });
});

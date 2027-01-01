import { describe, expect, it } from 'vitest';
import { EVERYTHING, mergeRepositories, narrowRepositories } from '../src/app/pages/swarm-github-repositories.js';

const repository = (repositoryId: number, name: string, hidden = false) => ({
  repositoryId,
  repository: name,
  private: hidden,
  ready: true,
});
const found = [repository(1, 'ada/app-2', true), repository(2, 'Acme/Shop'), repository(3, 'ada/app-10')];
const ids = (list: { repositoryId: number }[]) => list.map(({ repositoryId }) => repositoryId);

describe('the repository list of the GitHub page', () => {
  it('orders by name with numbers as numbers, and keeps one of each', () => {
    expect(ids(mergeRepositories(found, [found[0] as (typeof found)[number]]))).toEqual([2, 1, 3]);
  });

  it('narrows by text in any case, owner and visibility together', () => {
    expect(ids(narrowRepositories(found, EVERYTHING))).toEqual([1, 2, 3]);
    expect(ids(narrowRepositories(found, { ...EVERYTHING, search: ' SHOP ' }))).toEqual([2]);
    expect(ids(narrowRepositories(found, { ...EVERYTHING, owner: 'ada', visibility: 'public' }))).toEqual([3]);
    expect(ids(narrowRepositories(found, { ...EVERYTHING, visibility: 'private' }))).toEqual([1]);
    expect(narrowRepositories(found, { ...EVERYTHING, search: 'shop', owner: 'ada' })).toEqual([]);
  });
});

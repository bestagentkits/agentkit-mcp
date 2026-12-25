import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { columnsFor, graphOf, hasGraph, NODE_HEIGHT, NODE_WIDTH, nextNode } from '../src/app/swarm-graph.js';
import { canSteer, tasksOf } from '../src/app/swarm-tasks.js';

type Assignment = SwarmRunView['assignments'][number];

const task = (number: number, state: Assignment['state'], after: number[] = []): Assignment => ({
  id: `t${number}`,
  number,
  title: `Task ${number}`,
  state,
  attempts: state === 'pending' ? 0 : 1,
  dependsOn: after.map((other) => `t${other}`),
  reason: null,
  effects: [],
  actualMicros: 0,
});
const run = (assignments: Assignment[], more: Partial<SwarmRunView> = {}) =>
  ({
    state: 'active',
    finished: false,
    cancelRequested: false,
    pausedByOwner: false,
    repository: null,
    assignments,
    ...more,
  }) as SwarmRunView;

/** 50 tasks: 17 waits for 4, which is at work, and 31 is blocked by 26, which failed. The rest are done. */
const fifty = () =>
  run(
    Array.from({ length: 50 }, (_, index) => {
      const number = index + 1;
      if (number === 4) return task(4, 'running');
      if (number === 17) return task(17, 'pending', [4]);
      if (number === 26) return task(26, 'failed');
      if (number === 31) return task(31, 'blocked', [26]);
      return task(number, 'succeeded');
    }),
  );
const graph = (view: SwarmRunView, columns = 4, open?: Set<string>) => graphOf(view, tasksOf(view), columns, open);

describe('The graph of the tasks of a run', () => {
  it('shows who waits for whom among 50 tasks and draws the rest as one', () => {
    const { nodes, edges } = graph(fifty());
    expect(edges.map(({ from, to }) => [from, to]).sort()).toEqual([
      ['t26', 't31'],
      ['t4', 't17'],
    ]);
    const byId = new Map(nodes.map((node) => [node.id, node]));
    expect(byId.get('t17')?.detail).toBe('Waiting · for Task 4');
    expect(byId.get('t31')?.detail).toBe('Blocked · by Task 26');
    expect(byId.get('t31')?.spoken).toContain('Depends on Task 26.');
    expect(nodes).toHaveLength(5);
    expect(nodes.find(({ members }) => members)?.members).toHaveLength(46);
  });

  it('shows each task of a group the person opened, without boxes on top of each other', () => {
    const closed = graph(fifty());
    const key = closed.nodes.find(({ members }) => members)?.id ?? '';
    for (const columns of [2, 4, 6]) {
      const { nodes, width, height } = graph(fifty(), columns, new Set([key]));
      expect(nodes).toHaveLength(50);
      expect(new Set(nodes.map(({ x, y }) => `${x} ${y}`)).size).toBe(50);
      expect(nodes.every(({ x, y }) => x + NODE_WIDTH <= width && y + NODE_HEIGHT <= height)).toBe(true);
    }
  });

  it('keeps arrows off the boxes they only pass, and needed tasks next to what needs them', () => {
    const skipping = graph(run([task(1, 'running'), task(2, 'pending', [1]), task(3, 'pending', [1, 2])]), 2);
    const long = skipping.edges.find(({ from, to }) => from === 't1' && to === 't3')?.path ?? '';
    expect(long).toMatch(/^M[\d.]+ [\d.]+V[\d.]+H2V/);
    const key = graph(fifty()).nodes.find(({ members }) => members)?.id ?? '';
    const open = graph(fifty(), 2, new Set([key]));
    const rowOf = (id: string) => open.nodes.find((node) => node.id === id)?.row ?? 0;
    for (const { from, to } of open.edges) expect(rowOf(to) - rowOf(from)).toBe(1);
  });

  it('puts every task below what it depends on, and survives a circle', () => {
    const chain = graph(run([task(1, 'running'), task(2, 'pending', [1]), task(3, 'pending', [1, 2])]));
    expect(chain.nodes.map(({ id, row }) => [id, row])).toEqual([
      ['t1', 0],
      ['t2', 1],
      ['t3', 2],
    ]);
    expect(graph(run([task(1, 'pending', [2]), task(2, 'pending', [1])])).nodes).toHaveLength(2);
  });

  it('is offered only where it says more than the list', () => {
    expect(hasGraph(tasksOf(run([task(1, 'running'), task(2, 'running')])))).toBe(false);
    expect(hasGraph(tasksOf(run([task(1, 'running'), task(2, 'pending', [1])])))).toBe(true);
    expect(hasGraph(tasksOf(run(Array.from({ length: 20 }, (_, i) => task(i + 1, 'running')))))).toBe(true);
  });

  it('fits two tasks across a phone and more across a desktop', () => {
    expect(columnsFor(310)).toBe(2);
    expect(columnsFor(0)).toBe(2);
    expect(columnsFor(1000)).toBe(6);
  });

  it('moves between tasks with the arrow keys', () => {
    const { nodes } = graph(run([task(1, 'running'), task(2, 'running'), task(3, 'pending', [2])]), 2);
    expect(nextNode(nodes, 0, 'ArrowRight')).toBe(1);
    expect(nextNode(nodes, 0, 'ArrowDown')).toBe(2);
    expect(nextNode(nodes, 2, 'ArrowUp')).toBeLessThan(2);
    expect(nextNode(nodes, 0, 'ArrowLeft')).toBe(0);
    expect(nextNode(nodes, 0, 'End')).toBe(2);
    expect(nextNode(nodes, 1, 'x')).toBe(1);
  });
});

describe('Who can be sent new directions', () => {
  it('offers it only for a task whose agent can still read them', () => {
    const view = run([task(1, 'running'), task(2, 'pending', [1]), task(3, 'succeeded'), task(4, 'waiting_approval')]);
    const tasks = tasksOf(view);
    expect(tasks.map((one) => canSteer(one, tasks, view))).toEqual([true, false, false, true]);
    const over = run(view.assignments, { finished: true });
    expect(tasksOf(over).some((one) => canSteer(one, tasksOf(over), over))).toBe(false);
  });
});

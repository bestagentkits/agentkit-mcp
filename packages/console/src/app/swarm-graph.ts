import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { Tone } from './format.js';
import { titleOf } from './swarm.js';
import { type Task, taskStatus } from './swarm-tasks.js';

/** Where the tasks of a run and what they depend on go in a picture: pure layout, no drawing. */

export const NODE_WIDTH = 148;
export const NODE_HEIGHT = 52;
const GAP_X = 12;
const GAP_Y = 36;
/** Room for an arrow that runs beside the first or last box. */
const MARGIN = 8;
const MIN_COLUMNS = 2;
const MAX_COLUMNS = 6;
/** Above this many tasks, those that look and hang together alike are drawn as one. */
export const GROUP_ABOVE = 16;
const GROUP_FROM = 3;
/** A task the person may have to act on is never hidden in a group. */
const ALWAYS_SHOWN = new Set(['Needs your answer', 'Needs more budget', 'Failed', 'Blocked']);

export interface GraphNode {
  /** The task, or the key of the group. */
  id: string;
  /** Null for one task; the tasks of a group otherwise. */
  members: string[] | null;
  name: string;
  detail: string;
  /** What a screen reader says of it. */
  spoken: string;
  tone: Tone;
  x: number;
  y: number;
  row: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  path: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
}

/** Whether a picture says more than the list of tasks does. */
export const hasGraph = (tasks: readonly Task[]): boolean =>
  tasks.length > 1 && (tasks.length > GROUP_ABOVE || tasks.some(({ dependsOn }) => dependsOn.length > 0));

export const columnsFor = (width: number): number =>
  Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.floor((width - 2 * MARGIN + GAP_X) / (NODE_WIDTH + GAP_X))));

const shortName = (task: Task, run: SwarmRunView) =>
  task.number === undefined ? null : run.repository ? `#${task.number}` : `Task ${task.number}`;

/** The title without the issue number that `tasksOf` puts in front of it. */
const plainTitle = (task: Task) => titleOf(task.title.replace(/^#\d+ /, ''));

function named(tasks: readonly Task[], run: SwarmRunView): string {
  const names = tasks.slice(0, 2).map((task) => shortName(task, run) ?? plainTitle(task));
  return `${names.join(', ')}${tasks.length > 2 ? ` +${tasks.length - 2}` : ''}`;
}

/** The longest chain of work before each task, which is the row it starts in. A cycle ends the chain. */
function depths(tasks: readonly Task[]): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const found = new Map<string, number>();
  const visit = (id: string, path: Set<string>): number => {
    const known = found.get(id);
    if (known !== undefined) return known;
    path.add(id);
    let depth = 0;
    for (const before of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(before) && !path.has(before)) depth = Math.max(depth, visit(before, path) + 1);
    }
    path.delete(id);
    found.set(id, depth);
    return depth;
  };
  for (const { id } of tasks) visit(id, new Set());
  return found;
}

interface Item {
  node: Omit<GraphNode, 'x' | 'y' | 'row'>;
  depth: number;
  before: Set<string>;
  order: number;
}

/**
 * From the foot of one box to the head of another below it. Past rows in between it runs through the gap
 * between two columns, so that it never seems to start or end at a box it only passes.
 */
function arrow(from: GraphNode, to: GraphNode): string {
  const x1 = from.x + NODE_WIDTH / 2;
  const y1 = from.y + NODE_HEIGHT;
  const x2 = to.x + NODE_WIDTH / 2;
  const y2 = to.y;
  if (to.row - from.row === 1) {
    const bend = GAP_Y * 0.75;
    return `M${x1} ${y1}C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}`;
  }
  const beside = to.x - GAP_X / 2;
  return `M${x1} ${y1}V${y1 + GAP_Y / 3}H${beside}V${y2 - GAP_Y / 2}H${x2}V${y2}`;
}

/**
 * The picture of the tasks of a run: each below what it depends on. `open` names the groups the person
 * opened.
 */
export function graphOf(
  run: SwarmRunView,
  tasks: readonly Task[],
  columns: number,
  open: ReadonlySet<string> = new Set(),
): Graph {
  const ids = new Set(tasks.map(({ id }) => id));
  const after = new Map<string, string[]>(tasks.map(({ id }) => [id, []]));
  for (const task of tasks) for (const before of task.dependsOn) after.get(before)?.push(task.id);
  const statuses = new Map(tasks.map((task) => [task.id, taskStatus(task, tasks, run)]));
  const keyOf = (task: Task) =>
    JSON.stringify([statuses.get(task.id)?.label, [...task.dependsOn].sort(), [...(after.get(task.id) ?? [])].sort()]);
  const alike = new Map<string, Task[]>();
  if (tasks.length > GROUP_ABOVE) {
    for (const task of tasks) {
      if (ALWAYS_SHOWN.has(statuses.get(task.id)?.label ?? '')) continue;
      const key = keyOf(task);
      alike.set(key, [...(alike.get(key) ?? []), task]);
    }
  }
  const groupOf = new Map<string, string>();
  for (const [key, members] of alike) {
    if (members.length < GROUP_FROM || open.has(key)) continue;
    for (const { id } of members) groupOf.set(id, key);
  }
  const shownAs = (id: string) => groupOf.get(id) ?? id;

  const depth = depths(tasks);
  const items = new Map<string, Item>();
  tasks.forEach((task, order) => {
    const id = shownAs(task.id);
    const before = task.dependsOn.filter((other) => ids.has(other)).map(shownAs);
    const known = items.get(id);
    if (known) return;
    const status = statuses.get(task.id);
    if (!status) return;
    const members = groupOf.has(task.id) ? (alike.get(id) ?? []) : null;
    const short = shortName(task, run);
    const waits = status.on.length > 0 ? named(status.on, run) : null;
    const detail = waits ? `${status.label} · ${status.label === 'Blocked' ? 'by' : 'for'} ${waits}` : status.label;
    items.set(id, {
      depth: depth.get(task.id) ?? 0,
      before: new Set(before),
      order,
      node: members
        ? {
            id,
            members: members.map((member) => member.id),
            name: `${members.length} tasks`,
            detail: `${status.label} · open`,
            spoken: `${members.length} tasks, ${status.label}: ${members.map((member) => shortName(member, run) ?? plainTitle(member)).join(', ')}. Show each of them.`,
            tone: status.tone,
          }
        : {
            id,
            members: null,
            name: short ? `${short} ${plainTitle(task)}` : plainTitle(task),
            detail,
            spoken: [
              `${short ? `${short} ` : ''}${plainTitle(task)}. ${status.label}.`,
              task.dependsOn.length > 0
                ? `Depends on ${tasks
                    .filter((other) => task.dependsOn.includes(other.id))
                    .map((other) => shortName(other, run) ?? plainTitle(other))
                    .join(', ')}.`
                : '',
              status.note ? `${status.note}${status.on.length > 0 ? ` ${named(status.on, run)}.` : ''}` : '',
            ]
              .filter(Boolean)
              .join(' '),
            tone: status.tone,
          },
    });
  });

  // Row by row, each task close under what it depends on, so that fewer arrows cross.
  const layers = new Map<number, Item[]>();
  for (const item of items.values()) layers.set(item.depth, [...(layers.get(item.depth) ?? []), item]);
  const placed = new Map<string, GraphNode>();
  let row = 0;
  let widest = 1;
  for (const level of [...layers.keys()].sort((a, b) => a - b)) {
    const under = (item: Item) => {
      const xs = [...item.before].flatMap((id) => placed.get(id)?.x ?? []);
      return xs.length > 0 ? xs.reduce((sum, x) => sum + x, 0) / xs.length : Number.MAX_SAFE_INTEGER;
    };
    // Those that others need come last, next to the rows that need them.
    const needed = (item: Item) => (after.get(item.node.members?.[0] ?? item.node.id)?.length ? 1 : 0);
    const layer = (layers.get(level) ?? []).sort(
      (a, b) => needed(a) - needed(b) || under(a) - under(b) || a.order - b.order,
    );
    for (let start = 0; start < layer.length; start += columns, row += 1) {
      const part = layer.slice(start, start + columns);
      widest = Math.max(widest, part.length);
      part.forEach((item, column) => {
        placed.set(item.node.id, {
          ...item.node,
          x: MARGIN + column * (NODE_WIDTH + GAP_X),
          y: MARGIN + row * (NODE_HEIGHT + GAP_Y),
          row,
        });
      });
    }
  }

  const edges = [...items.values()].flatMap((item) => {
    const to = placed.get(item.node.id);
    return [...item.before].flatMap((id) => {
      const from = placed.get(id);
      if (!from || !to || from === to) return [];
      return [{ from: id, to: to.id, path: arrow(from, to) }];
    });
  });

  return {
    // In reading order, which is also the order of the arrow keys.
    nodes: [...placed.values()].sort((a, b) => a.y - b.y || a.x - b.x),
    edges,
    width: 2 * MARGIN + widest * NODE_WIDTH + (widest - 1) * GAP_X,
    height: row === 0 ? 0 : 2 * MARGIN + row * NODE_HEIGHT + (row - 1) * GAP_Y,
  };
}

/** Which node an arrow, Home or End key leads to from node `at`, or `at` for any other key. */
export function nextNode(nodes: readonly GraphNode[], at: number, key: string): number {
  const here = nodes[at];
  if (!here) return at;
  if (key === 'Home') return 0;
  if (key === 'End') return nodes.length - 1;
  if (key === 'ArrowRight') return Math.min(nodes.length - 1, at + 1);
  if (key === 'ArrowLeft') return Math.max(0, at - 1);
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return at;
  const row = here.row + (key === 'ArrowDown' ? 1 : -1);
  let best = at;
  let distance = Number.POSITIVE_INFINITY;
  nodes.forEach((node, index) => {
    if (node.row !== row || Math.abs(node.x - here.x) >= distance) return;
    best = index;
    distance = Math.abs(node.x - here.x);
  });
  return best;
}

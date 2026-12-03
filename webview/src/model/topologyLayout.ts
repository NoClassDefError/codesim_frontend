import type { TopologyGraph } from './largeSystem';

/**
 * Layout of the topology overview: a radial spanning tree per connected part
 * as the starting point, then a force-directed refinement (springs on the
 * lines, Barnes-Hut repulsion between buses). Deterministic.
 */
export interface TopologyLayout {
  x: Float64Array;
  y: Float64Array;
  steps: number;
  /** One refinement step; `progress` goes from 0 to 1. */
  step: (progress: number) => void;
}

const SPACING = 30;
const MAX_TREE_DEPTH = 24;

export function createTopologyLayout(graph: TopologyGraph): TopologyLayout {
  const n = graph.ids.length;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  initialPositions(graph, x, y);
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);

  const step = (progress: number) => {
    fx.fill(0);
    fy.fill(0);
    addRepulsion(x, y, fx, fy);
    for (const [a, b] of graph.edges) {
      const dx = x[b] - x[a];
      const dy = y[b] - y[a];
      const pull = Math.hypot(dx, dy) / SPACING;
      fx[a] += dx * pull;
      fy[a] += dy * pull;
      fx[b] -= dx * pull;
      fy[b] -= dy * pull;
    }
    const limit = SPACING * (1 - progress) ** 2 + 0.2;
    for (let i = 0; i < n; i += 1) {
      const size = Math.hypot(fx[i], fy[i]);
      if (size > 0) {
        const scale = Math.min(size * 0.1, limit) / size;
        x[i] += fx[i] * scale;
        y[i] += fy[i] * scale;
      }
    }
  };
  return { x, y, step, steps: n > 3000 ? 150 : 300 };
}

function initialPositions(graph: TopologyGraph, x: Float64Array, y: Float64Array): void {
  const n = graph.ids.length;
  const seen = new Uint8Array(n);
  const parent = new Int32Array(n).fill(-1);
  const children: number[][] = graph.ids.map(() => []);
  const breadthFirst = (
    root: number,
    visited: { has: (bus: number) => boolean; add: (bus: number) => void },
    visit?: (from: number, to: number) => void,
  ): number[] => {
    const queue = [root];
    visited.add(root);
    for (let head = 0; head < queue.length; head += 1) {
      for (const neighbor of graph.neighbors[queue[head]]) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          visit?.(queue[head], neighbor);
          queue.push(neighbor);
        }
      }
    }
    return queue;
  };
  const seenSet = {
    has: (bus: number) => seen[bus] === 1,
    add: (bus: number) => { seen[bus] = 1; },
  };

  const parts: number[][] = [];
  for (let root = 0; root < n; root += 1) {
    if (seen[root]) {
      continue;
    }
    // Root in the middle of a longest path, so that the tree is balanced.
    const part = breadthFirst(root, seenSet);
    const previous = new Map<number, number>();
    const order = breadthFirst(part[part.length - 1], new Set(), (a, b) => previous.set(b, a));
    const path: number[] = [];
    for (let bus: number | undefined = order[order.length - 1]; bus !== undefined; bus = previous.get(bus)) {
      path.push(bus);
    }
    parts.push(breadthFirst(path[path.length >> 1], new Set(), (a, b) => {
      parent[b] = a;
      children[a].push(b);
    }));
  }

  const weight = new Float64Array(n).fill(1);
  const begin = new Float64Array(n);
  const width = new Float64Array(n);
  const depth = new Float64Array(n);
  let left = 0;
  for (const part of parts.sort((a, b) => b.length - a.length)) {
    for (let k = part.length - 1; k > 0; k -= 1) {
      weight[parent[part[k]]] += weight[part[k]];
    }
    // Every bus gets a sector in proportion to the buses behind it.
    width[part[0]] = 2 * Math.PI;
    let radius = 0;
    for (const bus of part) {
      const angle = begin[bus] + width[bus] / 2;
      const r = depth[bus] * SPACING;
      radius = Math.max(radius, r);
      x[bus] = r * Math.cos(angle);
      y[bus] = r * Math.sin(angle);
      let sector = begin[bus];
      for (const child of children[bus]) {
        begin[child] = sector;
        width[child] = width[bus] * weight[child] / (weight[bus] - 1);
        depth[child] = depth[bus] + 1;
        sector += width[child];
      }
    }
    for (const bus of part) {
      x[bus] += left + radius;
    }
    left += 2 * radius + 4 * SPACING;
  }
}

/** Repulsion SPACING^2 / distance; far groups of buses are taken together (quadtree). */
function addRepulsion(x: Float64Array, y: Float64Array, fx: Float64Array, fy: Float64Array): void {
  const n = x.length;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    minX = Math.min(minX, x[i]);
    maxX = Math.max(maxX, x[i]);
    minY = Math.min(minY, y[i]);
    maxY = Math.max(maxY, y[i]);
  }
  const rootSize = Math.max(maxX - minX, maxY - minY, 1) * 1.001;

  // Per cell: four children (0: none), number and coordinate sums of its buses,
  // and for a leaf its first bus (further ones, at the depth limit, in nextInLeaf).
  const child: number[] = [0, 0, 0, 0];
  const mass: number[] = [0];
  const sumX: number[] = [0];
  const sumY: number[] = [0];
  const first: number[] = [-1];
  const nextInLeaf = new Int32Array(n).fill(-1);
  const childCell = (cell: number, quadrant: number): number => {
    const slot = cell * 4 + quadrant;
    if (!child[slot]) {
      child[slot] = mass.length;
      child.push(0, 0, 0, 0);
      mass.push(0);
      sumX.push(0);
      sumY.push(0);
      first.push(-1);
    }
    return child[slot];
  };

  for (let i = 0; i < n; i += 1) {
    let cell = 0;
    let half = rootSize / 2;
    let x0 = minX;
    let y0 = minY;
    for (let depth = 0; mass[cell] > 0 && depth < MAX_TREE_DEPTH; depth += 1) {
      const occupant = first[cell];
      if (occupant >= 0) { // a leaf: move its bus one level down
        const below = childCell(cell, (x[occupant] >= x0 + half ? 1 : 0) + (y[occupant] >= y0 + half ? 2 : 0));
        first[below] = occupant;
        mass[below] = 1;
        sumX[below] = x[occupant];
        sumY[below] = y[occupant];
        first[cell] = -1;
      }
      mass[cell] += 1;
      sumX[cell] += x[i];
      sumY[cell] += y[i];
      const right = x[i] >= x0 + half;
      const lower = y[i] >= y0 + half;
      cell = childCell(cell, (right ? 1 : 0) + (lower ? 2 : 0));
      x0 += right ? half : 0;
      y0 += lower ? half : 0;
      half /= 2;
    }
    nextInLeaf[i] = first[cell];
    first[cell] = i;
    mass[cell] += 1;
    sumX[cell] += x[i];
    sumY[cell] += y[i];
  }

  const strength = SPACING * SPACING;
  const cells: number[] = [];
  const sizes: number[] = [];
  for (let i = 0; i < n; i += 1) {
    cells.push(0);
    sizes.push(rootSize);
    while (cells.length > 0) {
      const cell = cells.pop()!;
      const size = sizes.pop()!;
      if (first[cell] >= 0) {
        for (let j = first[cell]; j >= 0; j = nextInLeaf[j]) {
          if (j === i) {
            continue;
          }
          let dx = x[i] - x[j];
          let dy = y[i] - y[j];
          if (dx === 0 && dy === 0) { // same place: separate in a fixed direction
            dx = i < j ? -0.1 : 0.1;
            dy = i < j ? -0.05 : 0.05;
          }
          const factor = strength / (dx * dx + dy * dy + 0.01);
          fx[i] += dx * factor;
          fy[i] += dy * factor;
        }
        continue;
      }
      const dx = x[i] - sumX[cell] / mass[cell];
      const dy = y[i] - sumY[cell] / mass[cell];
      const distance2 = dx * dx + dy * dy;
      if (size * size < 0.8 * distance2) {
        const factor = mass[cell] * strength / distance2;
        fx[i] += dx * factor;
        fy[i] += dy * factor;
        continue;
      }
      for (let quadrant = 0; quadrant < 4; quadrant += 1) {
        const below = child[cell * 4 + quadrant];
        if (below) {
          cells.push(below);
          sizes.push(size / 2);
        }
      }
    }
  }
}

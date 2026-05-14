// 4-directional A* on the WalkabilityGrid. Ported from
// supernatural/server/src/ai/Pathfinding.ts and adapted to (a) honour the
// no-cliff-step rule via WalkabilityGrid.canStep, and (b) treat cells
// reserved by other heroes (OccupancyMap) as soft-blocked.

import type { WalkabilityGrid } from "./grid";

export interface Cell { c: number; r: number; }

interface Node {
  c: number;
  r: number;
  g: number;
  h: number;
  f: number;
  parent: Node | null;
}

export interface PathOptions {
  /** Cap on A* iterations — protects the main thread on very large
   *  unreachable targets. Default 2000 — enough to traverse the whole
   *  35×25 map with occupancy detours; lower numbers stranded heroes
   *  that needed to thread around clusters of other heroes plus the
   *  building footprints. */
  maxIterations?: number;
  /** Return true if a cell is *currently* claimed by some other hero —
   *  A* will treat it as blocked while still allowing the start cell
   *  (the hero is standing there) and the goal cell (if explicitly
   *  reserved-by-self). */
  isOccupied?: (c: number, r: number) => boolean;
}

/**
 * Find a path from (startC, startR) to (endC, endR). Returns the list of
 * cells AFTER the start (so the start cell itself is NOT in the result).
 * If the goal is unwalkable, the nearest walkable cell adjacent to it is
 * used as the effective target — same fallback behaviour as the
 * supernatural pathfinder.
 *
 * Empty array means "no path found OR already there" — caller distinguishes
 * by comparing start/end themselves.
 */
export function findPath(
  grid: WalkabilityGrid,
  startC: number, startR: number,
  endC: number, endR: number,
  opts: PathOptions = {},
): Cell[] {
  if (startC === endC && startR === endR) return [];

  const maxIter = opts.maxIterations ?? 800;
  const occupied = opts.isOccupied ?? (() => false);

  // If the literal goal is blocked, retarget to the nearest walkable cell
  // around it (Chebyshev ring search). This lets callers say "go to the
  // sheep at (12,17)" without first computing an approach tile.
  let targetC = endC;
  let targetR = endR;
  if (!grid.isWalkable(endC, endR)) {
    const adj = nearestWalkable(grid, endC, endR);
    if (!adj) return [];
    targetC = adj.c;
    targetR = adj.r;
  }

  const open: Node[] = [];
  const closed = new Set<string>();
  const key = (c: number, r: number) => `${c},${r}`;
  const heuristic = (c: number, r: number) =>
    Math.abs(c - targetC) + Math.abs(r - targetR);

  const start: Node = {
    c: startC, r: startR,
    g: 0, h: heuristic(startC, startR), f: heuristic(startC, startR),
    parent: null,
  };
  open.push(start);

  const dirs = [
    { dc:  0, dr: -1 }, { dc:  1, dr: 0 },
    { dc:  0, dr:  1 }, { dc: -1, dr: 0 },
  ];

  let iters = 0;
  while (open.length > 0 && iters < maxIter) {
    iters++;

    // O(n) pick of lowest-f; n is small in practice (a few hundred at
    // worst). Heapifying would shave a constant; not worth it for a
    // 29×25 map.
    let bestIdx = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i].f < open[bestIdx].f) bestIdx = i;
    }
    const cur = open.splice(bestIdx, 1)[0];

    if (cur.c === targetC && cur.r === targetR) {
      const path: Cell[] = [];
      let n: Node | null = cur;
      while (n && !(n.c === startC && n.r === startR)) {
        path.unshift({ c: n.c, r: n.r });
        n = n.parent;
      }
      return path;
    }

    closed.add(key(cur.c, cur.r));

    for (const { dc, dr } of dirs) {
      const nc = cur.c + dc;
      const nr = cur.r + dr;
      if (closed.has(key(nc, nr))) continue;
      if (!grid.canStep(cur.c, cur.r, nc, nr)) continue;
      // Soft-block on occupancy — except the goal cell, where a hero may
      // intentionally want to stand on a tile it's already reserving.
      if (occupied(nc, nr) && !(nc === targetC && nr === targetR)) continue;

      const g = cur.g + 1;
      const h = heuristic(nc, nr);
      const f = g + h;
      const existing = open.find((n) => n.c === nc && n.r === nr);
      if (existing && existing.g <= g) continue;
      if (existing) {
        existing.g = g;
        existing.f = f;
        existing.parent = cur;
      } else {
        open.push({ c: nc, r: nr, g, h, f, parent: cur });
      }
    }
  }

  return [];
}

/**
 * Walk outward in Chebyshev rings around (c0, r0) until a walkable cell is
 * found. Used to retarget when the literal goal is on a tree / sheep / wall.
 * Returns null only if the entire 29×25 map happens to be blocked, which
 * shouldn't happen in practice.
 */
function nearestWalkable(
  grid: WalkabilityGrid, c0: number, r0: number,
): Cell | null {
  const maxR = Math.max(grid.width, grid.height);
  for (let ring = 1; ring <= maxR; ring++) {
    for (let dc = -ring; dc <= ring; dc++) {
      for (let dr = -ring; dr <= ring; dr++) {
        if (Math.max(Math.abs(dc), Math.abs(dr)) !== ring) continue;
        const c = c0 + dc;
        const r = r0 + dr;
        if (grid.isWalkable(c, r)) return { c, r };
      }
    }
  }
  return null;
}

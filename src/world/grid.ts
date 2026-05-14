// Walkability grid for hero movement. Two logical plateaus (lower + upper)
// share a single Phaser world; the cliff between them is impassable except
// at stair / bridge tiles. We model each cell with one of four kinds, then
// `canStep` enforces the only real cross-cell rule: you cannot step from a
// pure-lower cell straight onto a pure-upper cell, you must transit via a
// stair or bridge tile.

import Phaser from "phaser";

export type CellKind =
  | "blocked"      // water, cliff edge, rock wall, tree, building / house
  | "lower"        // walkable on the lower plateau (grass)
  | "upper"        // walkable on the upper plateau (grass copy)
  | "sand"         // beach / cliff-foot — its own elevation; needs a
                   // bridge / stair to step onto grass or upper plateau
  | "transition";  // stairs + bridges — reachable from any of the above

export class WalkabilityGrid {
  readonly width: number;
  readonly height: number;
  private readonly cells: CellKind[];

  private constructor(width: number, height: number, cells: CellKind[]) {
    this.width = width;
    this.height = height;
    this.cells = cells;
  }

  // ── Construction ──────────────────────────────────────────────────────

  /**
   * Build a grid from the loaded Tiled map. House and main-building
   * footprints are NOT applied here — they're punched in afterwards via
   * `markBlocked()` (houses load asynchronously and main buildings are
   * driven by scene constants).
   */
  static fromTilemap(map: Phaser.Tilemaps.Tilemap): WalkabilityGrid {
    const w = map.width;
    const h = map.height;
    const cells: CellKind[] = new Array(w * h).fill("blocked");

    // Probe LayerData by name directly — avoids the Phaser Tilemap
    // `currentLayer` quirk where `getTileAt(..., layerName)` walks through
    // a getLayer() resolver that returns null silently if the layer index
    // isn't current. We just keep our own name→LayerData lookup table.
    const byName = new Map<string, Phaser.Tilemaps.LayerData>();
    for (const ld of map.layers) byName.set(ld.name, ld);

    const has = (c: number, r: number, layerName: string): boolean => {
      const ld = byName.get(layerName);
      if (!ld) return false;
      const row = ld.data[r];
      if (!row) return false;
      const tile = row[c];
      if (!tile) return false;
      // Empty cells in Tiled have index -1 once Phaser instantiates the
      // LayerData — anything else is a real tile we should honour.
      return tile.index >= 0;
    };

    // IMPORTANT: in this Spritefusion map the "Rocks" and "Rocks (Copy)"
    // layers are the *stone-textured ground* of each plateau, not rock
    // walls — every cell on the upper plateau has Rocks (Copy) = 71 as
    // its ground texture. Tiled marks them collider:true but that's a
    // misnomer for our purposes.
    //
    // The static "Trees back" layer used to be in here too, but we now
    // remove that layer from rendering and replace it with dynamic
    // animated tree resources (see ResourceManager). So real obstacles
    // are just the cliff RISERS and scattered "Small rocks" boulders.
    const BLOCK_LAYERS = ["Cliff", "Cliff (Copy)", "Small rocks"];
    const TRANSITION_LAYERS = ["Stairs", "Bridge - vertical", "Bridge - horizontal"];

    // Diagnostic — surfaces the layer names actually present so a missing /
    // renamed layer is easy to spot in the console.
    console.info(
      `[grid] ${w}×${h} layers=${[...byName.keys()].join(",")}`,
    );

    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        // Transitions trump everything else (a stair tile in the cliff cell
        // is still walkable — it IS the way through the cliff).
        let kind: CellKind = "blocked";
        if (TRANSITION_LAYERS.some((l) => has(c, r, l))) {
          kind = "transition";
        } else if (BLOCK_LAYERS.some((l) => has(c, r, l))) {
          kind = "blocked";
        } else if (has(c, r, "Grass (Copy)")) {
          kind = "upper";
        } else if (has(c, r, "Grass")) {
          // Grass tile present (with or without sand underneath) → the
          // surface a hero would stand on is grass plateau.
          kind = "lower";
        } else if (has(c, r, "Sand")) {
          // Sand-only (no grass on top) → its own beach elevation.
          kind = "sand";
        }
        cells[r * w + c] = kind;
      }
    }
    return new WalkabilityGrid(w, h, cells);
  }

  // ── Mutation (for buildings / houses applied after placement) ─────────

  /** Mark a single cell as `blocked` (used by house & building placement
   *  to punch out static footprints). Idempotent; out-of-bounds is a no-op. */
  markBlocked(c: number, r: number): void {
    if (c < 0 || c >= this.width || r < 0 || r >= this.height) return;
    this.cells[r * this.width + c] = "blocked";
  }

  /** Mark every cell in the inclusive box [(c1,r1)..(c2,r2)] as blocked. */
  markBlockedRect(c1: number, r1: number, c2: number, r2: number): void {
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) this.markBlocked(c, r);
    }
  }

  // ── Queries ───────────────────────────────────────────────────────────

  get(c: number, r: number): CellKind {
    if (c < 0 || c >= this.width || r < 0 || r >= this.height) return "blocked";
    return this.cells[r * this.width + c];
  }

  isWalkable(c: number, r: number): boolean {
    return this.get(c, r) !== "blocked";
  }

  /** True if a hero standing on `from` can take a single 4-adjacent step
   *  to `to`. Enforces bounds, blockedness, adjacency, and the elevation
   *  rule: no direct step between two different *non-transition* levels
   *  (upper ↔ lower, upper ↔ sand, lower ↔ sand). To cross between
   *  plateaus the hero has to plant a foot on a transition cell (stair
   *  / bridge), which can connect to any of the three. */
  canStep(fromC: number, fromR: number, toC: number, toR: number): boolean {
    const dc = toC - fromC;
    const dr = toR - fromR;
    const manhattan = Math.abs(dc) + Math.abs(dr);
    if (manhattan !== 1) return false;
    const a = this.get(fromC, fromR);
    const b = this.get(toC, toR);
    if (a === "blocked" || b === "blocked") return false;
    // Both are "real" elevations and they differ → forbidden without a
    // transition in between. (Transition ↔ anything else is allowed.)
    if (a !== "transition" && b !== "transition" && a !== b) return false;
    return true;
  }

  // ── Render helpers (depth, level inference) ───────────────────────────

  /** Visual depth for an entity standing at pixel-y `yPx` on a given
   *  level. Each level occupies its own depth band (10.x for lower /
   *  sand, 11.x for upper) so the two plateaus never inter-mix, and
   *  within a band entities y-sort by pixel position so a hero walking
   *  in front of a house (larger y) renders ABOVE the house, while one
   *  walking behind it (smaller y) renders BELOW.
   *
   *  Divisor 2000 keeps the y-sort offset within 0..1 for the whole
   *  map (max worldHeightPx ≈ 25 * 64 = 1600), leaving the integer band
   *  separation intact. */
  static depthFor(level: "lower" | "upper" | "sand", yPx: number = 0): number {
    const base = level === "upper" ? 11 : 10;
    return base + yPx / 2000;
  }

  /** Infer the "current level" a hero is on, given the cell they stand on
   *  and the level they were on before stepping (transition cells preserve
   *  the previous level until the hero steps off onto a clear lower/upper
   *  /sand cell). */
  inferLevel(
    c: number, r: number, previous: "lower" | "upper" | "sand",
  ): "lower" | "upper" | "sand" {
    const k = this.get(c, r);
    if (k === "lower") return "lower";
    if (k === "upper") return "upper";
    if (k === "sand") return "sand";
    return previous;
  }
}

// On-map resource entities (sheep / tree / gold mine) plus a small manager
// that places them deterministically, reserves them for working heroes,
// and hands out approach tiles. Pure visual + state holder — the
// task-driver in scenes/world.ts is what calls reserve/release.

import Phaser from "phaser";
import { WalkabilityGrid } from "./grid";
import type { OccupancyMap } from "./occupancy";
import type { Cell } from "./pathfinding";

export type ResourceKind = "sheep" | "tree" | "goldmine";

export interface Resource {
  id: string;            // stable across renders, e.g. "sheep-3"
  kind: ResourceKind;
  c: number;
  r: number;
  reservedBy: string | null;   // role currently working this resource
  depleted: boolean;
  sprite: Phaser.GameObjects.Sprite | Phaser.GameObjects.Image;
}

// ── Asset / animation keys ────────────────────────────────────────────────

const TEX = {
  sheepIdle: "res-sheep-idle",
  sheepBounce: "res-sheep-bounce",
  tree: "res-tree",
  goldmine: "res-goldmine",
  // Hit / "work in progress" particle effects, one per resource kind:
  // dust for chopping wood, explosion-pop for hitting a sheep, fire
  // sparks for picking out gold.
  hitDust: "res-fx-dust",
  hitExplosion: "res-fx-explosion",
  hitFire: "res-fx-fire",
} as const;

const ANIM = {
  sheepIdle: "res-sheep-idle-anim",
  sheepBounce: "res-sheep-bounce-anim",
  treeSway: "res-tree-sway-anim",
  hitDust: "res-fx-dust-anim",
  hitExplosion: "res-fx-explosion-anim",
  hitFire: "res-fx-fire-anim",
} as const;

// Source PNG geometry (verified on the Hdisa Tiny-Swords pack):
//   sheep-idle.png:   1024×128 → 8 frames × 128×128
//   sheep-bounce.png:  768×128 → 6 frames × 128×128
//   tree.png:          768×576 → 4×3 grid of 192×192 (frames 0–5 sway,
//                                 frame 8 = stump for the depleted state)
//   gold-mine.png:     192×128 → single static image, loaded as Image
const SHEEP_FRAME = 128;
const TREE_FRAME = 192;

export class ResourceManager {
  private readonly scene: Phaser.Scene;
  private readonly grid: WalkabilityGrid;
  private readonly occupancy: OccupancyMap;
  private readonly tile: number;
  private readonly resources: Resource[] = [];
  private readonly byRole = new Map<string, Resource>();
  // Cells the scene's house placer must avoid even though they're still
  // walkable on the grid. Large resources (the goldmine) populate their
  // 3×3 visual footprint here so houses don't pack right up against the
  // sprite. Sheep / trees only register their own tile.
  private readonly houseExclusion = new Set<string>();

  constructor(deps: {
    scene: Phaser.Scene;
    grid: WalkabilityGrid;
    occupancy: OccupancyMap;
    tile: number;
  }) {
    this.scene = deps.scene;
    this.grid = deps.grid;
    this.occupancy = deps.occupancy;
    this.tile = deps.tile;
  }

  // ── Asset loading (called from scene.preload) ─────────────────────────

  static preload(scene: Phaser.Scene): void {
    scene.load.spritesheet(TEX.sheepIdle,
      "/assets/tinyswords/resources/sheep-idle.png",
      { frameWidth: SHEEP_FRAME, frameHeight: SHEEP_FRAME },
    );
    scene.load.spritesheet(TEX.sheepBounce,
      "/assets/tinyswords/resources/sheep-bounce.png",
      { frameWidth: SHEEP_FRAME, frameHeight: SHEEP_FRAME },
    );
    scene.load.spritesheet(TEX.tree,
      "/assets/tinyswords/resources/tree.png",
      { frameWidth: TREE_FRAME, frameHeight: TREE_FRAME },
    );
    scene.load.image(TEX.goldmine,
      "/assets/tinyswords/resources/gold-mine.png",
    );
    // Hit-effect spritesheets (Tiny Swords Particle FX pack):
    //   Dust_01.png      512×64   → 8 frames × 64×64
    //   Explosion_01.png 1536×192 → 8 frames × 192×192
    //   Fire_01.png      512×64   → 8 frames × 64×64
    scene.load.spritesheet(TEX.hitDust,
      "/assets/tinyswords/effects/dust.png",
      { frameWidth: 64, frameHeight: 64 },
    );
    scene.load.spritesheet(TEX.hitExplosion,
      "/assets/tinyswords/effects/explosion.png",
      { frameWidth: 192, frameHeight: 192 },
    );
    scene.load.spritesheet(TEX.hitFire,
      "/assets/tinyswords/effects/fire.png",
      { frameWidth: 64, frameHeight: 64 },
    );
  }

  registerAnimations(): void {
    const make = (key: string, tex: string, end: number, fps: number) => {
      if (this.scene.anims.exists(key)) return;
      this.scene.anims.create({
        key,
        frames: this.scene.anims.generateFrameNumbers(tex, { start: 0, end }),
        frameRate: fps,
        repeat: -1,
      });
    };
    make(ANIM.sheepIdle,    TEX.sheepIdle,    7, 6);   // 8 frames
    make(ANIM.sheepBounce,  TEX.sheepBounce,  5, 10);  // 6 frames
    make(ANIM.treeSway,     TEX.tree,         5, 4);   // 6 frames, slow sway
    make(ANIM.hitDust,      TEX.hitDust,      7, 14);  // 8 frames, fast puff
    make(ANIM.hitExplosion, TEX.hitExplosion, 7, 12);  // 8 frames
    make(ANIM.hitFire,      TEX.hitFire,      7, 12);  // 8 frames
  }

  /** Map a resource kind to the looping hit-effect anim key the
   *  task-driver should spawn at the resource while a hero is working
   *  it. Sheep → explosion-pop, tree → dust puff, goldmine → fire
   *  sparks, matching the user's pick from the Tiny Swords FX pack. */
  hitEffectAnimKey(kind: ResourceKind): string {
    switch (kind) {
      case "sheep":    return ANIM.hitExplosion;
      case "tree":     return ANIM.hitDust;
      case "goldmine": return ANIM.hitFire;
    }
  }

  // ── Placement ─────────────────────────────────────────────────────────

  /**
   * Spawn the resource pool: 6 sheep, 3 trees, 1 gold mine, all on free
   * lower-plateau cells. Each placed entity's tile is marked blocked in
   * the walkability grid so heroes path around it (they reach the
   * resource via an adjacent approach tile, see `approachTile()`).
   *
   * Placement is deterministic given the same grid + the same iteration
   * order — handy for development. Candidates are limited to the same
   * reachability component as `anchor` (typically the castle's tile),
   * which prevents resources from landing on detached sand islands the
   * heroes can't reach without flying. The avoidCells argument lets the
   * caller (e.g. house placement that already ran) carve out cells that
   * shouldn't host a resource even though the grid would allow it.
   */
  /**
   * Place the resource pool. Caller supplies three category pools of
   * walkable candidate cells (typically built from the WalkabilityGrid +
   * tilemap probes), and we distribute 10 resources 40 / 40 / 20 across
   * upper-plateau / lower-plateau-grass / sand respectively:
   *
   *   upper       → 4  (3 sheep + 1 tree)
   *   lower-grass → 4  (1 goldmine + 2 sheep + 1 tree)
   *   sand        → 2  (1 sheep + 1 tree)
   *
   * Goldmine stays in lower-grass because it needs a 3×3 box of lower-
   * plateau cells around it for the tall sprite to land cleanly.
   * Reachability filtering happens here against `opts.anchor` (castle
   * tile) so we never strand a resource on a detached island.
   */
  place(opts: {
    anchor: Cell;
    upper: Cell[];
    lowerGrass: Cell[];
    sand: Cell[];
    avoid?: ReadonlySet<string>;
  }): void {
    const avoid = opts.avoid ?? new Set<string>();
    const reachable = this.reachableFrom(opts.anchor);
    const inReach = (cell: Cell): boolean => {
      const k = `${cell.c},${cell.r}`;
      if (avoid.has(k)) return false;
      if (!reachable.has(k)) return false;
      return true;
    };
    const upper = opts.upper.filter(inReach);
    const lowerGrass = opts.lowerGrass.filter(inReach);
    const sand = opts.sand.filter(inReach);
    // Goldmine specifically needs a 3×3 lower-grass surround so the
    // tall sprite doesn't bleed off the plateau.
    const mineCandidates = lowerGrass.filter((cell) =>
      this.hasLowerBox(cell.c, cell.r, 1),
    );
    console.info(
      `[resources] reachable=${reachable.size} ` +
      `upper=${upper.length} lower-grass=${lowerGrass.length} ` +
      `sand=${sand.length} mine=${mineCandidates.length}`,
    );

    // Per-kind distribution chosen so the visible totals match the
    // user-requested 40 / 40 / 20 split:
    const placements: Array<{ kind: ResourceKind; count: number; pool: Cell[] }> = [
      // Goldmine first — smallest pool, easiest to fail otherwise.
      { kind: "goldmine", count: 1, pool: mineCandidates },
      // Sheep: 3 upper, 2 lower-grass, 1 sand
      { kind: "sheep", count: 3, pool: upper },
      { kind: "sheep", count: 2, pool: lowerGrass },
      { kind: "sheep", count: 1, pool: sand },
      // Trees: 1 each in upper, lower-grass, sand
      { kind: "tree", count: 1, pool: upper },
      { kind: "tree", count: 1, pool: lowerGrass },
      { kind: "tree", count: 1, pool: sand },
    ];

    // Greedy max-spread picker: each subsequent placement maximises the
    // minimum Manhattan distance to all already-placed resources. Gives
    // a cleaner spread than uniform random without a Poisson-disk loop.
    const placed: Cell[] = [];
    const pools = [upper, lowerGrass, sand, mineCandidates];
    const removeFromAllPools = (cell: Cell) => {
      for (const p of pools) {
        const i = p.indexOf(cell);
        if (i >= 0) p.splice(i, 1);
      }
    };

    let idx = 0;
    for (const { kind, count, pool } of placements) {
      for (let i = 0; i < count; i++) {
        const pick = this.pickFurthest(pool, placed);
        if (!pick) break;
        placed.push(pick);
        removeFromAllPools(pick);
        this.spawnAt(kind, pick.c, pick.r, idx++);
      }
    }
  }

  /** True if every cell in the (2*radius+1)² box centred on (c, r) is
   *  classified as `lower` in the grid. Used to gate goldmine placements
   *  so the big sprite doesn't overhang into water or the upper plateau. */
  private hasLowerBox(c: number, r: number, radius: number): boolean {
    for (let dr = -radius; dr <= radius; dr++) {
      for (let dc = -radius; dc <= radius; dc++) {
        if (this.grid.get(c + dc, r + dr) !== "lower") return false;
      }
    }
    return true;
  }

  /** BFS from `anchor`, expanding through walkable cells under the
   *  WalkabilityGrid's canStep rules (so lower↔upper transitions only
   *  cross at stairs / bridges). Returns the set of reachable cell keys
   *  in `"c,r"` form.
   *
   *  Anchors are typically inside a building footprint (e.g. the castle
   *  tile, which is blocked by placeBuildings) so their 4 cardinal
   *  neighbours are also blocked. We first spiral outward in Chebyshev
   *  rings to find the nearest walkable seed, then run a normal BFS
   *  from there — that way the building never strands the BFS at the
   *  anchor with no escape. */
  private reachableFrom(anchor: Cell): Set<string> {
    const seed = this.nearestWalkable(anchor);
    const seen = new Set<string>();
    if (!seed) return seen;
    seen.add(`${seed.c},${seed.r}`);
    const queue: Cell[] = [seed];
    const dirs = [
      { dc:  0, dr: -1 }, { dc:  1, dr: 0 },
      { dc:  0, dr:  1 }, { dc: -1, dr: 0 },
    ];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const { dc, dr } of dirs) {
        const nc = cur.c + dc;
        const nr = cur.r + dr;
        const k = `${nc},${nr}`;
        if (seen.has(k)) continue;
        if (!this.grid.canStep(cur.c, cur.r, nc, nr)) continue;
        seen.add(k);
        queue.push({ c: nc, r: nr });
      }
    }
    return seen;
  }

  private nearestWalkable(anchor: Cell): Cell | null {
    if (this.grid.isWalkable(anchor.c, anchor.r)) return anchor;
    const max = Math.max(this.grid.width, this.grid.height);
    for (let ring = 1; ring <= max; ring++) {
      for (let dr = -ring; dr <= ring; dr++) {
        for (let dc = -ring; dc <= ring; dc++) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== ring) continue;
          const c = anchor.c + dc;
          const r = anchor.r + dr;
          if (this.grid.isWalkable(c, r)) return { c, r };
        }
      }
    }
    return null;
  }

  private pickFurthest(pool: Cell[], placed: Cell[]): Cell | null {
    if (pool.length === 0) return null;
    if (placed.length === 0) return pool[Math.floor(pool.length / 2)] ?? null;
    let best: Cell | null = null;
    let bestScore = -1;
    for (const cand of pool) {
      let minD = Infinity;
      for (const p of placed) {
        const d = Math.abs(cand.c - p.c) + Math.abs(cand.r - p.r);
        if (d < minD) minD = d;
      }
      if (minD > bestScore) { bestScore = minD; best = cand; }
    }
    return best;
  }

  private spawnAt(kind: ResourceKind, c: number, r: number, idx: number): void {
    const cx = c * this.tile + this.tile / 2;
    const cy = r * this.tile + this.tile / 2;
    let sprite: Phaser.GameObjects.Sprite | Phaser.GameObjects.Image;
    if (kind === "sheep") {
      // 1.0× scale — doubled from the previous 0.5 so the sheep are
      // closer in visual weight to trees and the goldmine.
      sprite = this.scene.add.sprite(cx, cy, TEX.sheepIdle, 0).setScale(1.0);
      (sprite as Phaser.GameObjects.Sprite).play(ANIM.sheepIdle);
    } else if (kind === "tree") {
      // Trees are big — anchor bottom-centre so the trunk sits on the
      // tile and the canopy reaches up.
      sprite = this.scene.add.sprite(cx, (r + 1) * this.tile, TEX.tree, 0)
        .setOrigin(0.5, 1).setScale(0.6);
      (sprite as Phaser.GameObjects.Sprite).play(ANIM.treeSway);
    } else {
      sprite = this.scene.add.image(cx, (r + 1) * this.tile, TEX.goldmine)
        .setOrigin(0.5, 1).setScale(0.7);
    }
    // Y-sort the resource against heroes / houses on its own plateau
    // band. Pixel-y of the resource's *bottom* anchor is what should
    // matter for sorting — for trees / goldmines that's (r+1)*TILE,
    // for the centred-anchor sheep it's the tile centre. The level is
    // inferred from the grid so a resource placed on the upper plateau
    // (40% split) ends up in the 11.x band and one on lower / sand in
    // the 10.x band.
    const cellKind = this.grid.get(c, r);
    const level: "upper" | "lower" | "sand" =
      cellKind === "upper" ? "upper" :
      cellKind === "sand" ? "sand" : "lower";
    const sortY = (kind === "sheep") ? cy : (r + 1) * this.tile;
    sprite.setDepth(WalkabilityGrid.depthFor(level, sortY));
    // Block the underlying cell so pathfinding routes AROUND the
    // resource rather than through it.
    this.grid.markBlocked(c, r);
    // House exclusion footprint. Goldmine's sprite covers a 3×3 visual
    // area centred on its anchor (origin = bottom-centre, ~2 tiles up
    // and 1.5 wide once scaled), so the whole 3×3 has to stay clear of
    // houses — heroes can still path right up to the mine because we
    // only blocked the centre cell above. Sheep / trees are 1×1.
    if (kind === "goldmine") {
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          this.houseExclusion.add(`${c + dc},${r + dr}`);
        }
      }
    } else {
      this.houseExclusion.add(`${c},${r}`);
    }
    this.resources.push({
      id: `${kind}-${idx}`,
      kind, c, r,
      reservedBy: null,
      depleted: false,
      sprite,
    });
  }

  /** Cells the house placer must skip. Includes resource tiles plus the
   *  3×3 visual footprint around the goldmine. The scene reads this when
   *  building its per-level house candidate set. */
  getHouseExclusion(): ReadonlySet<string> {
    return this.houseExclusion;
  }

  // ── Reservation API used by the task-driver ───────────────────────────

  /** Reserve any free non-depleted resource for `role`. Picks RANDOMLY
   *  from the free pool — without this every hero gets the same first
   *  resource in placement order and they all walk the same paths.
   *  Returns the existing reservation if the role already holds one
   *  (idempotent). */
  reserveAny(role: string): Resource | null {
    const existing = this.byRole.get(role);
    if (existing) return existing;
    const free = this.resources.filter((r) => !r.depleted && !r.reservedBy);
    if (free.length === 0) return null;
    const pick = free[Math.floor(Math.random() * free.length)];
    pick.reservedBy = role;
    this.byRole.set(role, pick);
    return pick;
  }

  /** Release `role`'s current reservation, if any. */
  release(role: string): void {
    const r = this.byRole.get(role);
    if (!r) return;
    if (r.reservedBy === role) r.reservedBy = null;
    this.byRole.delete(role);
  }

  /** Find an approach tile next to `res` that a hero can pathfind to —
   *  the nearest 4-adjacent walkable cell. Falls back to null if the
   *  resource is fully boxed in (shouldn't happen with the placement
   *  rules above). */
  approachTile(res: Resource): Cell | null {
    const candidates: Cell[] = [
      { c: res.c - 1, r: res.r },
      { c: res.c + 1, r: res.r },
      { c: res.c, r: res.r - 1 },
      { c: res.c, r: res.r + 1 },
    ];
    for (const cell of candidates) {
      if (!this.grid.isWalkable(cell.c, cell.r)) continue;
      if (this.occupancy.isOccupied(cell.c, cell.r)) continue;
      return cell;
    }
    // All neighbours occupied right now — return the first walkable one
    // anyway; the hero's path will be soft-blocked by occupancy and it
    // will re-plan when something frees up.
    return candidates.find((c) => this.grid.isWalkable(c.c, c.r)) ?? null;
  }
}

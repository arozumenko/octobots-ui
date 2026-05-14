// Step-by-step pawn mover. Given a path (list of cells), tween the hero's
// Phaser container from cell to cell at a fixed cadence, swapping idle/run
// anims and flipping the sprite based on horizontal direction. The mover
// keeps occupancy honest: at any instant the hero holds exactly one cell
// reservation, swapped atomically when a step's tween completes.

import Phaser from "phaser";
import type { OccupancyMap } from "./occupancy";
import type { Cell } from "./pathfinding";
import { WalkabilityGrid } from "./grid";
import { animKey, type UnitClass } from "./units";

/** ms per single-tile step. 250 feels brisk without looking teleport-y. */
const STEP_MS = 250;
/** Tile size — must mirror `TILE` in scenes/world.ts. Single source of
 *  truth lives there; we just import the value via constructor. */

export interface HeroMoverDeps {
  scene: Phaser.Scene;
  container: Phaser.GameObjects.Container;
  sprite: Phaser.GameObjects.Sprite;
  role: string;
  color: string;       // for picking idle/run/attack anim keys
  unitClass: UnitClass;
  tile: number;        // px per tile (same constant as WorldScene.TILE)
  grid: WalkabilityGrid;
  occupancy: OccupancyMap;
}

export class HeroMover {
  private readonly d: HeroMoverDeps;

  /** Current tile-coords + level. Public so callers can read for path
   *  planning ("where is hero X right now"). */
  c: number = 0;
  r: number = 0;
  level: "lower" | "upper" | "sand" = "upper";

  /** Active tween for the in-flight step, or null. Cancellation: stop the
   *  tween, release the in-flight cell claim, snap back to the source cell. */
  private stepTween: Phaser.Tweens.Tween | null = null;
  private remainingPath: Cell[] = [];
  /** Called once the *entire* enqueued path has been walked (or the mover
   *  was stopped). Receives `true` on natural completion, `false` if
   *  interrupted. Resolved once per `walk()` call. */
  private onDone: ((completed: boolean) => void) | null = null;

  constructor(deps: HeroMoverDeps) {
    this.d = deps;
  }

  // ── Placement ─────────────────────────────────────────────────────────

  /**
   * Snap the hero onto a tile without any animation. Releases any prior
   * cell claim and tries to claim the new one — returns false if the new
   * cell is already held by someone else (caller should pick another).
   */
  placeAt(c: number, r: number): boolean {
    if (!this.d.occupancy.claim(this.d.role, c, r)) return false;
    // Release any other claim this role might still hold (e.g., from an
    // interrupted prior step).
    this.releaseAllExcept(c, r);
    this.c = c;
    this.r = r;
    this.level = this.d.grid.inferLevel(c, r, this.level);
    const cx = c * this.d.tile + this.d.tile / 2;
    const cy = r * this.d.tile + this.d.tile / 2;
    this.d.container.setPosition(cx, cy);
    this.d.container.setDepth(WalkabilityGrid.depthFor(this.level, cy));
    this.playIdle();
    return true;
  }

  // ── Walking a path ────────────────────────────────────────────────────

  /**
   * Walk the supplied path (excluding the start cell) step by step. If a
   * walk is already in flight, it's cancelled first (its callback fires
   * with `false`). Returns a promise that resolves once the walk ends.
   */
  walk(path: Cell[]): Promise<boolean> {
    this.cancelInFlight();
    if (path.length === 0) return Promise.resolve(true);
    this.remainingPath = path.slice();
    return new Promise<boolean>((resolve) => {
      this.onDone = resolve;
      this.playRun();
      this.stepNext();
    });
  }

  /** Cancel any in-flight walk. The current step-tween (if any) is stopped,
   *  the hero snaps back to its source cell, and the active `walk()`
   *  promise resolves with `false`. */
  stop(): void {
    this.cancelInFlight();
    this.playIdle();
  }

  /** Switch to the looping attack animation — used when the hero arrives
   *  at a resource and starts "working" it. Public so the scene's task
   *  driver can toggle it independently of walking. */
  playAttack(): void {
    const key = animKey(this.d.color, this.d.unitClass, "attack");
    if (this.d.sprite.anims.currentAnim?.key !== key) {
      try { this.d.sprite.play(key); } catch { /* anim missing — skip */ }
    }
  }

  /** Force the idle animation (useful when stopping work without moving). */
  goIdle(): void { this.playIdle(); }

  // ── Internals ─────────────────────────────────────────────────────────

  private stepNext(): void {
    const next = this.remainingPath.shift();
    if (!next) {
      this.playIdle();
      const cb = this.onDone; this.onDone = null;
      cb?.(true);
      return;
    }

    // Re-validate the step against the live grid. Houses load async, so
    // a path computed seconds ago may now cross a house cell — abort
    // and let the driver re-plan rather than walk through a building.
    if (!this.d.grid.canStep(this.c, this.r, next.c, next.r)) {
      this.playIdle();
      const cb = this.onDone; this.onDone = null;
      cb?.(false);
      return;
    }
    // Try to claim the next cell. If a hero is now blocking it (someone
    // else stepped in since we planned the path), abort the walk so the
    // caller can re-plan with the latest occupancy.
    if (!this.d.occupancy.claim(this.d.role, next.c, next.r)) {
      this.playIdle();
      const cb = this.onDone; this.onDone = null;
      cb?.(false);
      return;
    }

    // Flip horizontally based on direction of travel.
    const dx = next.c - this.c;
    if (dx > 0) this.d.sprite.setFlipX(false);
    else if (dx < 0) this.d.sprite.setFlipX(true);

    const fromC = this.c;
    const fromR = this.r;
    const targetX = next.c * this.d.tile + this.d.tile / 2;
    const targetY = next.r * this.d.tile + this.d.tile / 2;

    this.stepTween = this.d.scene.tweens.add({
      targets: this.d.container,
      x: targetX,
      y: targetY,
      duration: STEP_MS,
      ease: "Linear",
      // Y-sort the hero against houses / resources on the same level
      // every frame of the tween — without this, the depth would only
      // update at step boundaries and the hero would visibly clip
      // through a house mid-step (e.g. when walking past it northward).
      onUpdate: () => {
        this.d.container.setDepth(
          WalkabilityGrid.depthFor(this.level, this.d.container.y),
        );
      },
      onComplete: () => {
        this.stepTween = null;
        // Step succeeded: the new cell is now ours; release the source.
        this.d.occupancy.release(this.d.role, fromC, fromR);
        this.c = next.c;
        this.r = next.r;
        this.level = this.d.grid.inferLevel(next.c, next.r, this.level);
        this.d.container.setDepth(
          WalkabilityGrid.depthFor(this.level, this.d.container.y),
        );
        this.stepNext();
      },
    });
  }

  private cancelInFlight(): void {
    if (this.stepTween) {
      this.stepTween.stop();
      this.stepTween = null;
    }
    this.remainingPath = [];
    const cb = this.onDone; this.onDone = null;
    cb?.(false);
    // Re-snap to source cell so we never end up halfway-tile-aligned.
    const cx = this.c * this.d.tile + this.d.tile / 2;
    const cy = this.r * this.d.tile + this.d.tile / 2;
    this.d.container.setPosition(cx, cy);
    // Make sure we don't keep stale in-flight cell reservations.
    this.releaseAllExcept(this.c, this.r);
  }

  private releaseAllExcept(keepC: number, keepR: number): void {
    // OccupancyMap doesn't expose a "list my claims" helper; we
    // pre-emptively release the 4 neighbours which are the only cells we
    // might still be holding from a cancelled step.
    for (const [dc, dr] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
      const c = keepC + dc;
      const r = keepR + dr;
      if (this.d.occupancy.ownerOf(c, r) === this.d.role) {
        this.d.occupancy.release(this.d.role, c, r);
      }
    }
  }

  private playRun(): void {
    const key = animKey(this.d.color, this.d.unitClass, "run");
    if (this.d.sprite.anims.currentAnim?.key !== key) {
      try { this.d.sprite.play(key); } catch { /* anim missing — skip */ }
    }
  }

  private playIdle(): void {
    const key = animKey(this.d.color, this.d.unitClass, "idle");
    if (this.d.sprite.anims.currentAnim?.key !== key) {
      try { this.d.sprite.play(key); } catch { /* anim missing — skip */ }
    }
  }
}

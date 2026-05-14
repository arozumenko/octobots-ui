// Phaser scene for the Octobots map. Terrain comes from the Spritefusion
// Tiled-JSON export (every layer pre-placed by an artist). On top of
// that we put our own buildings, houses, and pawn heroes.

import Phaser from "phaser";

import type { SessionStore } from "../state";
import type { BuildingKind, Session } from "../types";
import { RadialMenu, type RadialAction } from "./radialMenu";
import { PALETTE, colorForRole, type FactionColor } from "../heroAvatar";
import { fetchHouses } from "../api";
import { WalkabilityGrid } from "../world/grid";
import { OccupancyMap } from "../world/occupancy";
import { HeroMover } from "../world/movement";
import { findPath } from "../world/pathfinding";
import { ResourceManager } from "../world/resources";
import {
  UNIT_CLASSES, CLASS_META, classForRole, animKey, textureKey,
  type UnitClass,
} from "../world/units";

// ──────────────────────────── Pawn / faction ────────────────────────────────
//
// PALETTE + colorForRole live in heroAvatar.ts so the same role-to-colour
// mapping is shared with the modal panels.

// Pawn-specific constants used to live here; per-class equivalents now
// come from CLASS_META in world/units.ts so each unit (192 vs 320 source
// frame) can size itself correctly.

// ──────────────────────────── Terrain constants ─────────────────────────────

const TILE = 64;

const TEX = {
  sf:        "sf",                 // spritefusion.png, 8×24 — Tiny Swords multi-layer tileset
  castle:    "castle",
  tower:     "tower",
  barracks:  "barracks",
  monastery: "monastery",
  archery:   "archery",
} as const;

const BUILDING_SCALE = 0.70;
const PAN_KB_SPEED = 12;    // px / frame when arrow key is held

// ──────────────────────────── Types ─────────────────────────────────────────

interface HeroNode {
  container: Phaser.GameObjects.Container;
  sprite: Phaser.GameObjects.Sprite;
  shadow: Phaser.GameObjects.Ellipse;
  ring: Phaser.GameObjects.Graphics;
  label: Phaser.GameObjects.Text;
  status: Phaser.GameObjects.Text;
  notifyBadge: Phaser.GameObjects.Text;
  selectionRing: Phaser.GameObjects.Graphics;
  role: string;
  color: FactionColor;
  unitClass: UnitClass;
  // Each hero owns a HeroMover that holds its current tile + level, and
  // drives step-by-step path traversal through the WalkabilityGrid /
  // OccupancyMap shared by the scene.
  mover: HeroMover;
}

// Slim subset of the Tiled JSON shape we read/mutate when padding the
// map. The `__extendedWithWater` sentinel keeps the in-place mutation
// idempotent across rebuilds.
interface TiledLayer {
  type: string;
  name: string;
  data?: number[];
  width?: number;
}
interface TiledMapData {
  width: number;
  height: number;
  layers?: TiledLayer[];
  __extendedWithWater?: number;
}

// ════════════════════════════════════════════════════════════════════════════

export class WorldScene extends Phaser.Scene {
  private store!: SessionStore;
  private heroes: Map<string, HeroNode> = new Map();
  private terrainMaps: Phaser.Tilemaps.Tilemap[] = [];
  // Walkability grid + cell reservations are scene-wide singletons shared
  // by every HeroMover. Built once after buildTerrain(), then punched
  // further by placeBuildings() and placeHouses() as each footprint
  // becomes known.
  private grid!: WalkabilityGrid;
  private occupancy = new OccupancyMap();
  // Pool of free tiles around the castle that heroes spawn onto and
  // return to between tasks. Populated once the grid is built. Tiles are
  // claimed in occupancy as heroes use them; this list is just the
  // candidate set.
  private restTiles: Array<{ c: number; r: number }> = [];
  // Resource pool (sheep / trees / gold mine) lives on the lower plateau.
  // Heroes reserve a resource when they pick up a task and release it
  // when the task ends; the task-driver below dispatches walk-to-resource
  // and walk-back-to-castle accordingly.
  private resources!: ResourceManager;
  // Per-role current "intent" — drives the task-driver to only re-plan
  // when the hero's high-level goal actually changes. Values: "resource"
  // (heading to or working a resource), "rest" (heading back to castle
  // or already there), or undefined (never dispatched).
  private intents: Map<string, "resource" | "rest"> = new Map();
  // Active "hit effect" sprite per busy role. Created when a hero
  // arrives at a resource and starts swinging; destroyed when the hero
  // finishes or moves on. Per-kind looping anim from the Tiny Swords
  // Particle FX pack (dust / explosion / fire — see ResourceManager).
  private workEffects: Map<string, Phaser.GameObjects.Sprite> = new Map();
  private buildings: Map<BuildingKind, {
    image: Phaser.GameObjects.Image;
    ring: Phaser.GameObjects.Graphics;
  }> = new Map();
  // One small house per top-level project folder. Populated async from
  // /supervisor/houses; arrangement is auto, name labels mirror hero
  // labels so the project shape is readable at a glance.
  private houses: Map<string, {
    image: Phaser.GameObjects.Image;
    label: Phaser.GameObjects.Text;
    c: number;
    r: number;
  }> = new Map();
  private ringTime = 0;
  private dragLast: { x: number; y: number } | null = null;
  private panKeys = { left: false, right: false, up: false, down: false };
  private radial!: RadialMenu;

  constructor() {
    super({ key: "world" });
  }

  init(data: { store: SessionStore }): void {
    this.store = data.store;
  }

  preload(): void {
    // Spritefusion-exported Tiny Swords tileset (8×24 = 192 tiles, 64×64)
    // PLUS the example Tiled-format map. Loading the map as Tiled JSON
    // gives us authoritative tile placement (corners, edges, joints,
    // cliff transitions) straight from the artist — no procedural
    // wang-picking to misalign.
    this.load.image(TEX.sf, "/assets/tinyswords/terrain/spritefusion.png");
    this.load.tilemapTiledJSON(
      "sf_map", "/assets/tinyswords/terrain/spritefusion-example.json",
    );
    // 128×128 soft shadow blob — sits one tile south of each house and
    // each main building for the pseudo-3D ground-drop look.
    this.load.image("shadow", "/assets/tinyswords/terrain/shadow.png");
    this.load.image(TEX.castle,    "/assets/tinyswords/buildings/castle.png");
    this.load.image(TEX.tower,     "/assets/tinyswords/buildings/tower.png");
    this.load.image(TEX.barracks,  "/assets/tinyswords/buildings/barracks.png");
    this.load.image(TEX.monastery, "/assets/tinyswords/buildings/monastery.png");
    this.load.image(TEX.archery,   "/assets/tinyswords/buildings/archery.png");

    // 15 house variants — 5 PALETTE colours × 3 sizes — used as the
    // sprites for per-folder houses scattered around the core grid.
    for (const color of PALETTE) {
      for (let n = 1; n <= 3; n++) {
        this.load.image(
          `house-${color}-${n}`,
          `/assets/tinyswords/buildings/houses/${color}-house${n}.png`,
        );
      }
    }

    RadialMenu.preload(this);
    ResourceManager.preload(this);

    // 5 classes × 5 colours × {idle, run, attack, effect?} — each sheet
    // has its own per-class frame size (Lancer is 320, others 192) so the
    // metadata table in world/units.ts is the source of truth here.
    for (const color of PALETTE) {
      for (const cls of UNIT_CLASSES) {
        const meta = CLASS_META[cls];
        const dim = { frameWidth: meta.frame, frameHeight: meta.frame };
        this.load.spritesheet(
          textureKey(color, cls, "idle"),
          `/assets/tinyswords/units/${color}/${cls}/idle.png`, dim,
        );
        this.load.spritesheet(
          textureKey(color, cls, "run"),
          `/assets/tinyswords/units/${color}/${cls}/run.png`, dim,
        );
        this.load.spritesheet(
          textureKey(color, cls, "attack"),
          `/assets/tinyswords/units/${color}/${cls}/attack.png`, dim,
        );
        if (meta.hasEffect) {
          this.load.spritesheet(
            textureKey(color, cls, "effect"),
            `/assets/tinyswords/units/${color}/${cls}/effect.png`, dim,
          );
        }
      }
    }
  }

  create(): void {
    this.cameras.main.setBackgroundColor(0x18242e);

    this.buildTerrain();
    // Walkability grid is derived directly from the loaded Tiled JSON, so
    // it has to run AFTER buildTerrain (which loads / extends the map).
    // Building & house footprints are punched into the same grid below as
    // they become known.
    this.grid = WalkabilityGrid.fromTilemap(this.terrainMaps[0]);
    this.placeBuildings();
    this.computeRestTiles();
    // Resource pool needs the FINAL walkability grid (with houses already
    // punched out), otherwise a resource can land at the far end of a
    // corridor that houses subsequently block — heroes then can't reach
    // it and we burn retries trying. We always register the manager up
    // front (so animations/preload work), but defer the actual placement
    // until placeHouses() settles. A 2-second safety fallback fires
    // resource placement even if the bridge call hangs / errors, so the
    // map isn't empty in offline dev.
    this.resources = new ResourceManager({
      scene: this,
      grid: this.grid,
      occupancy: this.occupancy,
      tile: TILE,
    });
    this.resources.registerAnimations();
    let resourcesPlaced = false;
    const placeResourcesOnce = () => {
      if (resourcesPlaced) return;
      resourcesPlaced = true;
      // Build three candidate pools by category, probing the original
      // Spritefusion layers via the tilemap. The grid already knows
      // upper / lower / transition / blocked, but we need a finer split
      // within "lower" between grass and sand for the user's requested
      // 40 / 40 / 20 distribution.
      const map = this.terrainMaps[0];
      const has = (c: number, r: number, layer: string): boolean => {
        const t = map?.getTileAt(c, r, false, layer);
        return t !== null && t !== undefined && t.index >= 0;
      };
      const upper: { c: number; r: number }[] = [];
      const lowerGrass: { c: number; r: number }[] = [];
      const sand: { c: number; r: number }[] = [];
      for (let r = 0; r < this.grid.height; r++) {
        for (let c = 0; c < this.grid.width; c++) {
          const k = this.grid.get(c, r);
          if (k === "upper") upper.push({ c, r });
          else if (k === "lower") {
            // A cell can have both Grass and Sand tiles; if the cell has
            // Grass it's plateau-floor, otherwise it's the sand strip
            // (beach / cliff-foot). Probing Grass takes priority.
            if (has(c, r, "Grass")) lowerGrass.push({ c, r });
            else if (has(c, r, "Sand")) sand.push({ c, r });
          }
        }
      }
      // Avoid set: keep a 1-cell breathing ring around buildings,
      // houses, and scattered small-rocks decorations so tall resource
      // sprites (trees ~3 tiles tall, goldmine ~2 tiles tall) don't
      // visually pile onto roofs or boulders. Buildings' own footprints
      // are already blocked in the grid; this extends the no-resource
      // zone one cell further outward.
      const avoid = new Set<string>();
      const addRing = (cc: number, rr: number, radius: number) => {
        for (let dr = -radius; dr <= radius; dr++) {
          for (let dc = -radius; dc <= radius; dc++) {
            avoid.add(`${cc + dc},${rr + dr}`);
          }
        }
      };
      // Main buildings — already 3×3 blocked in grid; ring adds another
      // cell of clearance (so resources stay at distance ≥2 from centre).
      for (const t of Object.values(WorldScene.BUILDING_TILES)) {
        addRing(t.c, t.r, 2);
      }
      // Per-folder houses — 1-cell buffer around each.
      for (const h of this.houses.values()) addRing(h.c, h.r, 1);
      // Scattered "Small rocks" decorations — same 1-cell buffer so
      // trees don't grow with a boulder floating mid-canopy.
      for (let r = 0; r < this.grid.height; r++) {
        for (let c = 0; c < this.grid.width; c++) {
          if (has(c, r, "Small rocks")) addRing(c, r, 1);
        }
      }
      this.resources.place({
        anchor: WorldScene.BUILDING_TILES.castle,
        upper, lowerGrass, sand, avoid,
      });
    };
    // Houses are async — bridge call. Once they finish (or fail),
    // resources go down on whatever walkable corridor remains.
    void this.placeHouses().finally(placeResourcesOnce);
    this.time.delayedCall(2000, placeResourcesOnce);

    this.registerPawnAnimations();

    this.radial = new RadialMenu(this);

    // Camera starts focused on the island so the user sees something
    // sensible without panning first.
    const island = this.islandCentreWorld();
    this.cameras.main.centerOn(island.x, island.y);

    this.installPanControls();

    this.store.onChange((sessions) => this.reconcile(sessions));
    this.store.onSelect((role) => this.highlightSelection(role));
    this.store.onSelectBuilding((kind) => this.highlightBuilding(kind));

    this.scale.on("resize", this.onResize, this);
  }

  private installPanControls(): void {
    // Arrow keys via window-level listener — works regardless of which
    // DOM element has focus (Phaser's createCursorKeys only fires when
    // the canvas itself is focused, which it usually isn't because
    // clicks land on the side panel etc.).
    const onKey = (e: KeyboardEvent, down: boolean) => {
      switch (e.key) {
        case "ArrowLeft":  this.panKeys.left = down; break;
        case "ArrowRight": this.panKeys.right = down; break;
        case "ArrowUp":    this.panKeys.up = down; break;
        case "ArrowDown":  this.panKeys.down = down; break;
        default: return;
      }
      e.preventDefault();
    };
    const onDown = (e: KeyboardEvent) => onKey(e, true);
    const onUp = (e: KeyboardEvent) => onKey(e, false);
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    });

    // Mouse drag — listen on the global input manager so the drag works
    // even when the pointer leaves a clickable game object mid-drag.
    this.input.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      const overInteractive = this.input.hitTestPointer(pointer).length > 0;
      if (overInteractive) return;
      // Click on empty land/water deselects any open radial. Drag starts
      // on the same down (we don't know yet whether the user will drag).
      if (this.store.getSelectedBuilding()) this.store.selectBuilding(null);
      this.dragLast = { x: pointer.x, y: pointer.y };
    });

    this.input.on("pointermove", (pointer: Phaser.Input.Pointer) => {
      if (!this.dragLast || !pointer.isDown) return;
      const dx = pointer.x - this.dragLast.x;
      const dy = pointer.y - this.dragLast.y;
      this.cameras.main.scrollX -= dx;
      this.cameras.main.scrollY -= dy;
      this.dragLast = { x: pointer.x, y: pointer.y };
    });

    this.input.on("pointerup", () => { this.dragLast = null; });
    this.input.on("pointerupoutside", () => { this.dragLast = null; });
  }

  update(_time: number, delta: number): void {
    this.ringTime += delta;
    const phase = (Math.sin(this.ringTime / 220) + 1) / 2;
    for (const node of this.heroes.values()) {
      const sess = this.store.get(node.role);
      const busy = !!sess?.current_task_id;
      this.drawRing(node, busy ? phase : 0);
    }

    // Arrow-key panning — read the window-tracked state set up in
    // installPanControls. Speed scales by delta so it stays consistent
    // across framerates.
    const speed = PAN_KB_SPEED * (delta / 16);
    const cam = this.cameras.main;
    if (this.panKeys.left)  cam.scrollX -= speed;
    if (this.panKeys.right) cam.scrollX += speed;
    if (this.panKeys.up)    cam.scrollY -= speed;
    if (this.panKeys.down)  cam.scrollY += speed;
  }

  // ──────────────────────────── Terrain layers ───────────────────────────────

  private buildTerrain(): void {
    // Tear down any previously-built tilemap layers (resize/rebuild).
    for (const m of this.terrainMaps) m.destroy();
    this.terrainMaps = [];

    // Pad the loaded JSON with extra water columns on the right so the
    // camera can pan past buildings the side-panel would otherwise cover.
    this.extendCachedMapWithWater(6);

    // Load the Spritefusion-exported Tiny Swords example map as the
    // world terrain. The example has 14 named layers (Background, Sand,
    // Cliff, Rocks, Grass, Bridge - vertical, Bridge - horizontal,
    // Stairs, Shadows, Small rocks, Trees back, Buildings, Trees front,
    // Miscs). We render the terrain layers (everything up to Stairs +
    // Shadows + scenery) and skip "Buildings" / trees — our own pawn
    // buildings get placed in placeBuildings() instead.
    const map = this.make.tilemap({ key: "sf_map" });
    const tileset = map.addTilesetImage("spritefusion", TEX.sf, TILE, TILE, 0, 0);
    if (!tileset) {
      console.error("Failed to add tileset 'spritefusion'");
      return;
    }
    this.terrainMaps.push(map);

    // Depth assignment per the user's layered Z spec:
    //   0  water (Background)
    //   2  sand
    //   3  lower risers / cliff
    //   4  lower rocks
    //   5  lower grass + bridges + stairs (all on the lower terrace)
    //   6  ← LOWER-LEVEL HOUSES (placeHouses sets these)
    //   7  ← LOWER-LEVEL BUILDINGS (barracks, monastery, archery)
    //   8  upper risers
    //   9  upper rocks
    //  10  upper grass + Spritefusion's shadow tile
    //  11  ← UPPER-LEVEL HOUSES
    //  12  ← UPPER BUILDINGS (castle, tower)
    //  13  decorative rocks + trees (drawn last so they overlap things)
    const LAYER_DEPTHS: Record<string, number> = {
      "Background":          0,
      "Sand":                2,
      "Cliff":               3,
      "Rocks":               4,
      "Grass":               5,
      "Bridge - vertical":   5,
      "Bridge - horizontal": 5,
      "Stairs":              5,
      "Cliff (Copy)":        8,
      "Rocks (Copy)":        9,
      "Grass (Copy)":       10,
      "Shadows":            10,
      "Small rocks":        13,
      "Trees back":         13,
    };
    // "Trees back" is the scattered pre-baked tree layer from Spritefusion.
    // We replace it with animated dynamic Tree resources (see ResourceManager)
    // so heroes can interact with trees properly — skipping the static render
    // here avoids double-drawing trees on top of the dynamic ones, and
    // dropping it from BLOCK_LAYERS in grid.ts means heroes can now path
    // through those tiles freely.
    const SKIP = new Set(["Buildings", "Trees front", "Miscs", "Trees back"]);
    map.layers.forEach((ld, i) => {
      if (SKIP.has(ld.name)) return;
      const layer = map.createLayer(ld.name, tileset, 0, 0);
      if (!layer) return;
      const d = LAYER_DEPTHS[ld.name];
      layer.setDepth(d ?? i);
    });

    // Camera bounds: world = the loaded map's dimensions.
    const worldW = map.widthInPixels;
    const worldH = map.heightInPixels;
    this.cameras.main.setBounds(0, 0, worldW, worldH);
  }

  /**
   * Extend the cached Tiled JSON for "sf_map" by `extra` extra columns
   * on the right. The Background layer is filled with the water tile
   * (id 91 in this map); every other tilelayer is filled with 0 (empty).
   * Idempotent — calling twice with the same value is a no-op.
   */
  private extendCachedMapWithWater(extra: number): void {
    if (extra <= 0) return;
    const entry = this.cache.tilemap.get("sf_map") as
      | { format: number; data: TiledMapData } | undefined;
    if (!entry || !entry.data) return;
    const data = entry.data;
    if (data.__extendedWithWater === extra) return;

    const oldW = data.width;
    const newW = oldW + extra;
    const h = data.height;

    for (const layer of data.layers ?? []) {
      if (layer.type !== "tilelayer" || !Array.isArray(layer.data)) continue;
      const fill = layer.name === "Background" ? 91 : 0;
      const oldData = layer.data as number[];
      const newData = new Array<number>(newW * h);
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < oldW; c++) {
          newData[r * newW + c] = oldData[r * oldW + c];
        }
        for (let c = oldW; c < newW; c++) {
          newData[r * newW + c] = fill;
        }
      }
      layer.data = newData;
      layer.width = newW;
    }
    data.width = newW;
    data.__extendedWithWater = extra;
  }

  /** Convert a stored building tile-position to world pixels (centre of
   *  the tile). */
  private tileToPx(kind: BuildingKind): { x: number; y: number } {
    const t = WorldScene.BUILDING_TILES[kind];
    return { x: t.c * TILE + TILE / 2, y: t.r * TILE + TILE / 2 };
  }

  /** Anchor for radial menus + pawn row — castle tile centre. */
  private islandCentreWorld(): { x: number; y: number } {
    return this.tileToPx("castle");
  }

  /** Main building tile-coords — final, hand-tuned to the loaded
   *  Spritefusion map. placeHouses() reads the same positions so house
   *  slots avoid every main-building footprint. If the map changes,
   *  these must be re-verified against the new Grass / Grass (Copy)
   *  layers; see also the `BUILDING_FOOTPRINT` exclusion radius below.
   *
   *      ─ castle    upper plateau, SW of centre        (11, 9)
   *      ─ tower     upper plateau, E of castle         (20, 10)
   *      ─ barracks  lower plateau, far east            (26, 8)
   *      ─ monastery detached SW islet (across bridge)  (4, 17)
   *      ─ archery   SE inner finger of lower plateau   (18, 19)
   */
  private static readonly BUILDING_TILES: Record<BuildingKind, { c: number; r: number }> = {
    castle:    { c: 11, r:  9 },
    tower:     { c: 20, r: 10 },
    barracks:  { c: 26, r:  8 },
    monastery: { c:  4, r: 17 },
    archery:   { c: 18, r: 19 },
  };
  /** Footprint half-extent (tiles) around each building, used to keep
   *  houses from overlapping main buildings. */
  private static readonly BUILDING_FOOTPRINT = 2;

  /** Depths per building kind, matching the user's z-order layering:
   *   - castle / tower stand on the UPPER plateau → depth 12
   *   - barracks / monastery / archery are on the LOWER plateau → depth 7 */
  private static readonly BUILDING_DEPTHS: Record<BuildingKind, number> = {
    castle:    12,
    tower:     12,
    barracks:   7,
    monastery:  7,
    archery:    7,
  };

  // House depth is now y-sorted via WalkabilityGrid.depthFor — the
  // old fixed constants (10.5 / 11) are gone because heroes need to
  // render in front of houses they're walking south of, and behind
  // ones they're north of, which a single fixed value can't express.

  /** Curated tile-coord rectangles where houses can stand, split by
   *  grass level so we can alternate placement between the two
   *  elevations. Format: `[c1, r1, c2, r2]` inclusive on both ends. */
  private static readonly HOUSE_RECTS_LOWER: ReadonlyArray<readonly [number, number, number, number]> = [
    [ 5,  2, 23,  2], [ 5,  3, 23,  3],
    [ 3,  5,  4,  6], [ 1,  6,  4,  6], [ 1,  7,  4,  7],
    [ 1,  8,  4,  9], [ 3,  9,  4,  9],
    [ 3, 10,  4, 10], [ 3, 11,  4, 11],
    [ 3, 13,  7, 13], [15, 13, 24, 13],
    [ 3, 14, 24, 14],
    [ 7, 15, 15, 15], [16, 15, 18, 15],
    [ 7, 16, 20, 16], [ 7, 17, 20, 17],
    [13, 18, 20, 18],
  ];
  private static readonly HOUSE_RECTS_UPPER: ReadonlyArray<readonly [number, number, number, number]> = [
    [ 6,  2,  7,  2], [10,  2, 17,  2],
    [ 5,  3, 22,  3], [ 5,  4, 22,  4], [ 5,  5, 22,  5],
    [ 5,  6,  8,  6], [14,  6, 22,  6],
    [ 5,  7,  8,  7], [14,  7, 22,  7],
    [ 5,  8,  8,  8], [14,  8, 22,  8],
    [ 5,  9,  8,  9], [14,  9, 21,  9],
    [ 5, 10,  8, 10], [14, 10, 20, 10],
    [ 5, 11,  8, 11], [14, 11, 20, 11],
    [ 6, 11,  9, 12], [14, 12, 17, 12],
  ];

  private placeBuildings(): void {
    const layout: Array<{ kind: BuildingKind; key: string; x: number; y: number }> = [
      { kind: "castle",    key: TEX.castle,    ...this.tileToPx("castle") },
      { kind: "tower",     key: TEX.tower,     ...this.tileToPx("tower") },
      { kind: "barracks",  key: TEX.barracks,  ...this.tileToPx("barracks") },
      { kind: "monastery", key: TEX.monastery, ...this.tileToPx("monastery") },
      { kind: "archery",   key: TEX.archery,   ...this.tileToPx("archery") },
    ];
    for (const { kind, key, x, y } of layout) {
      const depth = WorldScene.BUILDING_DEPTHS[kind];
      const ring = this.add.graphics().setDepth(depth - 1);
      const image = this.add.image(x, y, key)
        .setOrigin(0.5)
        .setScale(BUILDING_SCALE)
        .setDepth(depth)
        .setInteractive({ useHandCursor: true });
      image.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
        pointer.event?.stopPropagation?.();
        const next = this.store.getSelectedBuilding() === kind ? null : kind;
        this.store.selectBuilding(next);
      });
      this.buildings.set(kind, { image, ring });
      // Block the building's visual footprint in the walkability grid so
      // heroes don't path through the castle wall. 3×3 around the centre
      // tile gives enough clearance for the scaled silhouette without
      // bleeding too far into surrounding lanes.
      const t = WorldScene.BUILDING_TILES[kind];
      this.grid.markBlockedRect(t.c - 1, t.r - 1, t.c + 1, t.r + 1);
    }
  }

  // ──────────────────────────── Folder houses ────────────────────────────
  //
  // Each top-level project folder gets one small house on the map plus a
  // Cinzel label below (same style as hero labels). Houses sit on two
  // concentric rings around the 5×5 core grid:
  //   - Inner ring (12 slots, radius ~ 3.2 cells): folders 1..12
  //   - Outer ring (extra slots, radius ~ 4.6 cells): the rest
  // Sprite (colour + size variant) is hash-derived from the folder name
  // so each folder always looks the same across runs without us tracking
  // per-project state.

  /** Set of `"c,r"` tile coords for one level — union of the given
   *  rects minus a BUILDING_FOOTPRINT box around each main building
   *  AND minus any cell that's already a walkable path tile (stair,
   *  vertical bridge, or horizontal bridge — those are routes for
   *  heroes, not house plots), AND minus anything else that's already
   *  reserved on the grid (resources, rest tiles, other houses). */
  private placementCellsFor(
    rects: ReadonlyArray<readonly [number, number, number, number]>,
  ): Set<string> {
    const out = new Set<string>();
    const N = WorldScene.BUILDING_FOOTPRINT;
    const buildings = Object.values(WorldScene.BUILDING_TILES);
    const underBuilding = (c: number, r: number): boolean =>
      buildings.some((b) => Math.abs(c - b.c) <= N && Math.abs(r - b.r) <= N);

    // Check the loaded tilemap for path tiles we should NEVER cover.
    const map = this.terrainMaps[0];
    const occupiedByPath = (c: number, r: number): boolean => {
      if (!map) return false;
      for (const layer of ["Stairs", "Bridge - vertical", "Bridge - horizontal"]) {
        const t = map.getTileAt(c, r, false, layer);
        if (t !== null && t.index >= 0) return true;
      }
      return false;
    };

    // Castle-side rest tiles are hero parking spots; a house must not
    // land on one or the hero spawned there would be trapped under it.
    const restKeys = new Set(this.restTiles.map((t) => `${t.c},${t.r}`));
    // Large resources (goldmine) reserve their 3×3 visual footprint via
    // ResourceManager — heroes can still walk into it (only the centre
    // cell is grid-blocked) but houses must not pack against the sprite.
    const resourceExclusion = this.resources.getHouseExclusion();

    for (const [c1, r1, c2, r2] of rects) {
      for (let r = r1; r <= r2; r++) {
        for (let c = c1; c <= c2; c++) {
          const k = `${c},${r}`;
          if (underBuilding(c, r)) continue;
          if (occupiedByPath(c, r)) continue;
          if (restKeys.has(k)) continue;
          if (resourceExclusion.has(k)) continue;
          // Anything already marked blocked in the grid (resources,
          // other building footprints, prior house cells) is off limits.
          if (!this.grid.isWalkable(c, r)) continue;
          out.add(k);
        }
      }
    }
    return out;
  }

  private async placeHouses(): Promise<void> {
    let houses;
    try {
      houses = await fetchHouses();
    } catch {
      return;
    }
    if (houses.length === 0) return;

    // ── Placement algorithm ────────────────────────────────────────
    // 1. Build per-level sets of available cells from HOUSE_RECTS,
    //    minus building footprints.
    // 2. Split houses 40 / 60 between upper and lower.
    // 3. For each house: pick one random cell from its assigned level,
    //    place it, then remove that cell + all 8 neighbours from the
    //    available set so the next house can't land adjacent (1-tile
    //    walking lane between houses).
    // 4. Fall back to the other level when the assigned one runs dry.
    const lowerAvail = new Set<string>(this.placementCellsFor(WorldScene.HOUSE_RECTS_LOWER));
    const upperAvail = new Set<string>(this.placementCellsFor(WorldScene.HOUSE_RECTS_UPPER));
    if (lowerAvail.size === 0 && upperAvail.size === 0) return;

    const upperShare = Math.round(houses.length * 0.4);

    const hash = (s: string): number => {
      let h = 5381;
      for (let i = 0; i < s.length; i++) h = ((h << 5) + h) + s.charCodeAt(i);
      return Math.abs(h | 0);
    };

    // Pick an arbitrary (but deterministic per house name) cell from
    // the given Set, then return its parsed (c, r).
    const pickFrom = (avail: Set<string>, seed: string): { c: number; r: number } | null => {
      if (avail.size === 0) return null;
      const arr = [...avail];
      const idx = hash(seed) % arr.length;
      const [cs, rs] = arr[idx].split(",");
      return { c: Number(cs), r: Number(rs) };
    };

    // After placing a house at (c, r), every cell in the 3×3 box
    // around it becomes unavailable on BOTH levels — that's the
    // 1-tile walking lane the heroes need.
    const consumeAround = (c: number, r: number): void => {
      for (let dc = -1; dc <= 1; dc++) {
        for (let dr = -1; dr <= 1; dr++) {
          const k = `${c + dc},${r + dr}`;
          lowerAvail.delete(k);
          upperAvail.delete(k);
        }
      }
    };

    houses.forEach((h, i) => {
      // First upperShare houses go upstairs; rest go downstairs.
      const wantUpper = i < upperShare;
      const primary  = wantUpper ? upperAvail : lowerAvail;
      const fallback = wantUpper ? lowerAvail : upperAvail;

      let cell = pickFrom(primary, h.name);
      let placedOn: "upper" | "lower" = wantUpper ? "upper" : "lower";
      if (!cell) {
        cell = pickFrom(fallback, h.name);
        placedOn = wantUpper ? "lower" : "upper";
      }
      if (!cell) return; // no cells left anywhere

      consumeAround(cell.c, cell.r);
      // House occupies this single tile in the walkability grid — heroes
      // path around it. The 1-tile lane preserved by consumeAround above
      // is what they use; we don't need to block neighbours here.
      this.grid.markBlocked(cell.c, cell.r);

      // Anchor at bottom-centre of the tile so the house "stands" on
      // the cell. The label hangs just below the cell.
      const tileCx = cell.c * TILE + TILE / 2;
      const tileBottomY = (cell.r + 1) * TILE;

      const color = PALETTE[hash(h.name) % PALETTE.length];
      const variant = (hash(h.name + ":v") % 3) + 1;
      const key = `house-${color}-${variant}`;

      // Y-sort the house against heroes / resources on its own plateau
      // band. tileBottomY is the foot of the house sprite (its origin
      // is (0.5, 1)), which is what we want to sort by — a hero whose
      // own y is south of that line should render in front, north of
      // it should render behind.
      const houseLevel: "upper" | "lower" = placedOn === "upper" ? "upper" : "lower";
      const houseDepth = WalkabilityGrid.depthFor(houseLevel, tileBottomY);

      const image = this.add.image(tileCx, tileBottomY, key)
        .setOrigin(0.5, 1)
        .setScale(0.55)
        .setDepth(houseDepth);

      // Label sits ABOVE the house — anchored bottom-centre, slightly
      // overlapping the roof (gap = -15 px → label drops 15 px into
      // the upper portion of the house silhouette). Using
      // image.displayHeight tracks whichever house variant got picked.
      const label = this.add.text(
        tileCx, tileBottomY - image.displayHeight + 11,
        h.name,
        {
          fontFamily: "Cinzel, ui-monospace, monospace",
          fontSize: "11px",
          color: "#1a1208",
          backgroundColor: "rgba(224, 215, 197, 0.9)",
          padding: { left: 6, right: 6, top: 2, bottom: 2 },
        },
      ).setOrigin(0.5, 1).setDepth(houseDepth + 0.5);

      this.houses.set(h.name, { image, label, c: cell.c, r: cell.r });
    });
  }

  private highlightBuilding(kind: BuildingKind | null): void {
    // The radial menu itself signals which building is selected — the
    // ground-ring was redundant, so we drop it. Clear any residual ring
    // graphics in case this scene was previously rendered with one.
    for (const node of this.buildings.values()) node.ring.clear();
    // Open / close the radial menu in sync with selection.
    if (kind === null) {
      this.radial.close();
      return;
    }
    const node = this.buildings.get(kind);
    if (!node) return;
    // Elliptical arc around the building. Wide on X so side buttons sit
    // beyond the silhouette; shallow on Y so the top button hugs the
    // rooftop. arcRad slightly past π wraps the end buttons (Status,
    // Loop) down to about the building's mid-height instead of floating
    // at the rooftop level.
    const rx = node.image.displayWidth  * 1.05;
    const ry = node.image.displayHeight * 0.55;
    this.radial.open(
      {
        x: node.image.x, y: node.image.y - 10,
        topRadiusX: rx, topRadiusY: ry,
        arcRad: Math.PI * 1.25,
      },
      this.actionsFor(kind),
    );
  }

  private actionsFor(kind: BuildingKind): RadialAction[] {
    const open = (action: string) => () => {
      this.store.selectAction({ building: kind, action });
      this.store.selectBuilding(null);    // close the radial after picking
    };
    switch (kind) {
      case "castle":
        return [
          { id: "status", label: "Status", iconKey: "icon-01", onPick: open("status") },
          { id: "board",  label: "Board",  iconKey: "icon-02", onPick: open("board")  },
          { id: "tasks",  label: "Tasks",  iconKey: "icon-03", onPick: open("tasks")  },
          { id: "health", label: "Health", iconKey: "icon-04", onPick: open("health") },
        ];
      case "tower":
        return [
          { id: "jobs",     label: "Jobs",     iconKey: "icon-05", onPick: open("jobs") },
          { id: "schedule", label: "Schedule", iconKey: "icon-06", onPick: open("schedule") },
          { id: "loop",     label: "Loop",     iconKey: "icon-07", onPick: open("loop") },
        ];
      case "barracks":
        return [
          { id: "list",    label: "List",    iconKey: "icon-01", onPick: open("list") },
          { id: "add",     label: "Add",     iconKey: "icon-02", onPick: open("add") },
          { id: "remove",  label: "Remove",  iconKey: "icon-03", onPick: open("remove") },
          { id: "clone",   label: "Clone",   iconKey: "icon-04", onPick: open("clone") },
          { id: "restart", label: "Restart", iconKey: "icon-05", onPick: open("restart") },
        ];
      case "monastery":
        return [
          { id: "install", label: "Install", iconKey: "icon-02", onPick: open("install") },
          { id: "attach",  label: "Attach",  iconKey: "icon-03", onPick: open("attach") },
        ];
      case "archery":
        return [
          { id: "inspect", label: "MCP",     iconKey: "icon-08", onPick: open("inspect") },
        ];
    }
  }

  // ──────────────────────────── Pawn animations ──────────────────────────────

  private registerPawnAnimations(): void {
    // Register idle / run / attack (+ optional effect) per colour × class.
    // Frame counts come from CLASS_META so they match the actual PNGs;
    // frameRate is shared per kind (idle slower, attack faster).
    const make = (
      key: string, tex: string, end: number, fps: number, repeat: number,
    ) => {
      if (this.anims.exists(key)) return;
      this.anims.create({
        key,
        frames: this.anims.generateFrameNumbers(tex, { start: 0, end }),
        frameRate: fps,
        repeat,
      });
    };
    for (const color of PALETTE) {
      for (const cls of UNIT_CLASSES) {
        const meta = CLASS_META[cls];
        make(animKey(color, cls, "idle"),   textureKey(color, cls, "idle"),
             meta.idle   - 1, 8,  -1);
        make(animKey(color, cls, "run"),    textureKey(color, cls, "run"),
             meta.run    - 1, 12, -1);
        make(animKey(color, cls, "attack"), textureKey(color, cls, "attack"),
             meta.attack - 1, 10, -1);
        if (meta.hasEffect) {
          make(animKey(color, cls, "effect"), textureKey(color, cls, "effect"),
               meta.attack - 1, 10, -1);
        }
      }
    }
  }

  // ──────────────────────────── Store reconciliation ─────────────────────────

  private reconcile(sessions: Session[]): void {
    const seen = new Set<string>();
    sessions.forEach((sess, i) => {
      seen.add(sess.role);
      let node = this.heroes.get(sess.role);
      if (!node) node = this.createHero(sess.role, i);
      this.updateHeroVisuals(node, sess);
      this.driveTask(sess);
    });
    for (const role of [...this.heroes.keys()]) {
      if (!seen.has(role)) {
        const node = this.heroes.get(role)!;
        // Release the hero's cell + any in-flight step claim before the
        // sprite goes away, otherwise the tile stays "taken" forever.
        node.mover.stop();
        this.occupancy.releaseAll(role);
        this.resources.release(role);
        this.intents.delete(role);
        node.container.destroy();
        this.heroes.delete(role);
      }
    }
  }

  /**
   * Drive a single hero's high-level movement off the current task state.
   *   busy (current_task_id set)  → reserve a resource, path to it
   *   idle (current_task_id null) → release the resource, path back to
   *                                  a free rest tile near the castle
   * We only re-plan when the *intent* changes — repeated reconciles with
   * the same busy/idle state are no-ops. If reservation or pathfinding
   * fails we leave the intent unset so the next reconcile retries.
   */
  private driveTask(sess: Session): void {
    const busy = !!sess.current_task_id;
    const role = sess.role;
    const current = this.intents.get(role);
    if (busy && current !== "resource") {
      const res = this.resources.reserveAny(role);
      if (!res) return;            // every resource taken — retry next tick
      this.intents.set(role, "resource");
      // goToTile's pathfinder retargets onto the nearest walkable cell if
      // the literal goal (the resource's tile) is blocked, which it is by
      // design — so the hero ends up on an adjacent approach tile.
      void this.walkAndRetry(role, "resource", res.c, res.r);
    } else if (!busy && current !== "rest") {
      // Leaving the resource: stop the swing/sparks before pathing back.
      this.stopWorkFx(role);
      this.resources.release(role);
      this.intents.set(role, "rest");
      const rest = this.pickRestTile();
      if (rest) void this.walkAndRetry(role, "rest", rest.c, rest.r);
    }
  }

  /** Walk a hero toward (c, r) and re-plan if the walk aborts (path
   *  invalidated by a newly-blocked cell, target occupied, etc.) while
   *  the role's intent is still the same. Bounded so a hero pinned by
   *  a permanent blocker doesn't spin forever. On a *successful* walk
   *  with intent="resource" we kick the hero into attack mode + spark
   *  particles right at the resource. */
  private async walkAndRetry(
    role: string, intent: "resource" | "rest", c: number, r: number,
    attemptsLeft: number = 20,
  ): Promise<void> {
    const ok = await this.goToTile(role, c, r);
    if (ok) {
      if (this.intents.get(role) === "resource") this.startWorkFx(role);
      return;
    }
    // Bail if the high-level intent shifted while we were stepping —
    // driveTask will have queued a fresh walk to the new target.
    if (this.intents.get(role) !== intent) return;
    if (attemptsLeft <= 0) {
      // Clear intent AND release the resource reservation so the next
      // reconcile re-evaluates. Without releasing, reserveAny keeps
      // handing back the same (unreachable) resource because byRole
      // remembers it — and we loop on a path that never builds.
      console.warn(`[walk ${role}] ${intent} (${c},${r}) exhausted retries — giving up`);
      this.intents.delete(role);
      if (intent === "resource") this.resources.release(role);
      return;
    }
    // Mostly-uniform 400 ms retry — keeps the cadence fast enough that
    // another hero's step finishing within ~250 ms frees a path quickly,
    // but slow enough not to spam findPath every animation frame.
    this.time.delayedCall(400, () => {
      void this.walkAndRetry(role, intent, c, r, attemptsLeft - 1);
    });
  }

  /** Switch a hero to the attack animation and spawn the per-resource
   *  hit-effect sprite (dust / explosion / fire) at the resource tile.
   *  Safe to call again on an already-working hero (we recycle the
   *  prior effect sprite first). */
  private startWorkFx(role: string): void {
    const node = this.heroes.get(role);
    if (!node) return;
    node.mover.playAttack();

    const res = this.resources.reserveAny(role);  // idempotent — returns existing reservation
    if (!res) return;
    this.stopWorkFx(role, /*keepIdle*/ true);     // tear down any prior effect, but don't force idle

    const cx = res.c * TILE + TILE / 2;
    // Anchor the effect roughly at the resource's mid-height (a bit
    // above the cell centre) so the puff/explosion lands ON the
    // resource sprite rather than at its feet.
    const cy = res.r * TILE + TILE / 2 - 16;
    const animKey = this.resources.hitEffectAnimKey(res.kind);
    const fx = this.add.sprite(cx, cy, "")
      .setDepth(10.85 + res.r * 0.001);
    // dust / fire are 64×64 frames; explosion is 192×192 — scale the
    // small ones up so they read as "hit on a tile-sized resource".
    fx.setScale(res.kind === "sheep" ? 0.9 : 1.4);
    try { fx.play(animKey); } catch { /* anim not registered — leave blank */ }
    this.workEffects.set(role, fx);
  }

  /** Stop the work animation + hit-effect sprite for a hero. Idempotent.
   *  When `keepIdle` is true we skip switching the hero back to idle —
   *  used by startWorkFx when restarting effects mid-work. */
  private stopWorkFx(role: string, keepIdle: boolean = false): void {
    const fx = this.workEffects.get(role);
    if (fx) {
      fx.destroy();
      this.workEffects.delete(role);
    }
    if (!keepIdle) {
      const node = this.heroes.get(role);
      if (node) node.mover.goIdle();
    }
  }

  private createHero(role: string, _index: number): HeroNode {
    // Role → colour (already exists) AND role → unit class. The class
    // drives which spritesheet / animation set this hero uses; the colour
    // remains the variation knob within a class.
    const color = colorForRole(role);
    const cls = classForRole(role);
    const meta = CLASS_META[cls];
    const idleTex = textureKey(color, cls, "idle");
    const idleAnim = animKey(color, cls, "idle");
    if (!this.textures.exists(idleTex) || !this.anims.exists(idleAnim)) {
      console.warn(`[hero ${role}] missing texture/anim — class=${cls} color=${color}`);
    }

    // Sprite + bounding-box geometry derived from the class metadata —
    // Lancer has 320×320 source frames vs 192 for the rest so per-class
    // scale keeps everyone roughly the same on-screen size.
    const frame = meta.frame;
    const scale = meta.scale;
    const bbox = { x: Math.round(frame * 0.36), y: Math.round(frame * 0.33),
                   w: Math.round(frame * 0.27), h: Math.round(frame * 0.37) };
    const feetY = (bbox.y + bbox.h - frame / 2) * scale - 1;
    const headY = (bbox.y - frame / 2) * scale;

    // Position is set by HeroMover.placeAt() below — start at the origin;
    // the mover snaps it into place once we've picked a rest tile.
    const container = this.add.container(0, 0);
    container.setSize(frame * scale + 24, frame * scale + 60);

    const selectionRing = this.add.graphics();
    // Foot shadow ellipse — scaled per class so the Lancer's larger
    // 320-frame bbox doesn't produce an oversized shadow vs the 192-
    // frame classes.
    const shadow = this.add.ellipse(
      0, feetY,
      bbox.w * scale * 1.4 * meta.shadowScale,
      bbox.w * scale * 0.5 * meta.shadowScale,
      0x000000, 0.35,
    );

    // Sprite anchored at (0, spriteOffsetY) inside the container — the
    // offset is 0 for classes whose character body is centred in its
    // 192×192 frame, and non-zero for Lancer whose 320×320 frame has
    // empty padding above the body (the long spear) so the feet would
    // otherwise float above the shadow.
    const sprite = this.add.sprite(0, meta.spriteOffsetY, idleTex, 0);
    sprite.setScale(scale);
    try { sprite.play(idleAnim); } catch { /* anim missing — warned above */ }
    sprite.setInteractive({
      useHandCursor: true,
      hitArea: new Phaser.Geom.Rectangle(
        bbox.x - 8, bbox.y - 8,
        bbox.w + 16, bbox.h + 16,
      ),
      hitAreaCallback: Phaser.Geom.Rectangle.Contains,
    });
    sprite.on("pointerdown", () => this.store.select(role));

    const ring = this.add.graphics();

    const label = this.add.text(0, feetY + 6, role, {
      fontFamily: "Cinzel, ui-monospace, monospace",
      fontSize: "12px",
      color: "#1a1208",
      backgroundColor: "rgba(224, 215, 197, 0.9)",
      padding: { left: 6, right: 6, top: 2, bottom: 2 },
    }).setOrigin(0.5, 0);

    const status = this.add.text(0, headY - 4, "idle", {
      fontFamily: "ui-monospace, monospace",
      fontSize: "10px",
      color: "#1a1208",
      backgroundColor: "rgba(106, 90, 64, 0.9)",
      padding: { left: 4, right: 4, top: 1, bottom: 1 },
    }).setOrigin(0.5, 1);

    const notifyBadge = this.add.text(
      bbox.w * scale / 2 + 2, headY - 2, "",
      {
        fontFamily: "ui-monospace, monospace",
        fontSize: "11px",
        color: "#1a1208",
        backgroundColor: "#d4af37",
        padding: { left: 4, right: 4, top: 1, bottom: 1 },
      },
    ).setOrigin(0, 1);
    notifyBadge.setVisible(false);

    container.add([selectionRing, ring, shadow, sprite, status, label, notifyBadge]);

    const mover = new HeroMover({
      scene: this,
      container,
      sprite,
      role,
      color,
      unitClass: cls,
      tile: TILE,
      grid: this.grid,
      occupancy: this.occupancy,
    });
    const node: HeroNode = {
      container, sprite, shadow, ring, label, status, notifyBadge, selectionRing,
      role, color, unitClass: cls, mover,
    };
    this.heroes.set(role, node);

    // Spawn onto a free rest tile around the castle. If every rest tile
    // is already claimed (very many agents), fall back to ANY walkable
    // cell on the upper plateau — better an off-castle spawn than no
    // sprite on screen.
    const spawn = this.pickRestTile() ?? this.anyFreeUpperCell();
    if (spawn) {
      mover.placeAt(spawn.c, spawn.r);
    } else {
      console.warn(`[hero ${role}] no free spawn tile (restTiles=${this.restTiles.length})`);
    }
    return node;
  }

  /** Build the candidate set of rest tiles around the castle: the 5×5 box
   *  centred on the castle minus the castle's own footprint (which is
   *  blocked by placeBuildings()). Filtered to walkable cells on the
   *  upper plateau. The result is static; per-hero claims live in the
   *  scene-wide OccupancyMap. */
  private computeRestTiles(): void {
    const t = WorldScene.BUILDING_TILES.castle;
    const tiles: Array<{ c: number; r: number }> = [];
    for (let dr = -3; dr <= 3; dr++) {
      for (let dc = -3; dc <= 3; dc++) {
        if (dc === 0 && dr === 0) continue;
        const c = t.c + dc;
        const r = t.r + dr;
        if (!this.grid.isWalkable(c, r)) continue;
        tiles.push({ c, r });
      }
    }
    // Closer tiles first — heroes "cluster" around the castle.
    tiles.sort((a, b) => {
      const da = Math.abs(a.c - t.c) + Math.abs(a.r - t.r);
      const db = Math.abs(b.c - t.c) + Math.abs(b.r - t.r);
      return da - db;
    });
    this.restTiles = tiles;
  }

  /** Return the nearest unclaimed rest tile, or null if none free. */
  private pickRestTile(): { c: number; r: number } | null {
    for (const t of this.restTiles) {
      if (!this.occupancy.isOccupied(t.c, t.r)) return t;
    }
    return null;
  }

  /** Final-resort spawn: any free walkable upper-plateau cell on the map.
   *  Only used if the entire rest-tile pool around the castle is full. */
  private anyFreeUpperCell(): { c: number; r: number } | null {
    for (let r = 0; r < this.grid.height; r++) {
      for (let c = 0; c < this.grid.width; c++) {
        if (this.grid.get(c, r) !== "upper") continue;
        if (this.occupancy.isOccupied(c, r)) continue;
        return { c, r };
      }
    }
    return null;
  }

  /** Pathfind from a hero's current cell to (c, r) and walk the result.
   *  No-ops if the hero is unknown, already there, or no path exists.
   *  Returns a promise resolving to whether the walk completed normally.
   *  Used by the task-driver in reconcile() (Phase 6). */
  goToTile(role: string, c: number, r: number): Promise<boolean> {
    const hero = this.heroes.get(role);
    if (!hero) return Promise.resolve(false);
    const m = hero.mover;
    if (m.c === c && m.r === r) return Promise.resolve(true);
    // First try with strict occupancy — every other hero's cell is a
    // hard wall. This gives clean conflict-free paths when there's
    // room. If it fails, fall back to optimistic planning (no
    // occupancy) so a hero can at least try a path through what
    // *might* clear; per-step `claim()` will catch and abort if not.
    let path = findPath(this.grid, m.c, m.r, c, r, {
      isOccupied: (cc, rr) => this.occupancy.isOccupied(cc, rr, role),
    });
    if (path.length === 0) {
      const dist = Math.abs(m.c - c) + Math.abs(m.r - r);
      // Adjacent to a blocked target tile (resource sprite) — we're
      // already on the approach cell, no walking needed.
      if (dist <= 1) return Promise.resolve(true);
      // Try again without the occupancy constraint. Other heroes
      // might block the path right now, but they could move by the
      // time we step into the contested cells. walkAndRetry handles
      // step-level aborts.
      path = findPath(this.grid, m.c, m.r, c, r);
      if (path.length === 0) return Promise.resolve(false);
    }
    return m.walk(path);
  }

  private updateHeroVisuals(node: HeroNode, sess: Session): void {
    // Animation state is owned by HeroMover (idle ↔ run during walks,
    // attack while at a resource — see driveTask). We only update the
    // text overlays here so they stay in sync with task progress.
    const busy = !!sess.current_task_id;
    node.status.setText(busy ? "working" : "idle");
    node.status.setBackgroundColor(
      busy ? "rgba(93, 182, 74, 0.9)" : "rgba(106, 90, 64, 0.9)",
    );

    const currentTask = sess.current_task_id
      ? sess.tasks.find((t) => t.task_id === sess.current_task_id)
      : null;
    const notifyCount = currentTask?.notify_count ?? 0;
    if (notifyCount > 0) {
      node.notifyBadge.setText(`!${notifyCount}`).setVisible(true);
    } else {
      node.notifyBadge.setVisible(false);
    }
  }

  /** Per-class footprint dimensions used by ring/selection visuals.
   *  Mirrors the bbox math in createHero() so the ring sits at the
   *  hero's feet regardless of source frame size (192 vs 320). */
  private bboxFor(node: HeroNode): { w: number; groundY: number } {
    const meta = CLASS_META[node.unitClass];
    const f = meta.frame;
    const bboxY = Math.round(f * 0.33);
    const bboxH = Math.round(f * 0.37);
    const bboxW = Math.round(f * 0.27);
    return {
      w: bboxW * meta.scale,
      groundY: (bboxY + bboxH - f / 2) * meta.scale - 2,
    };
  }

  private drawRing(node: HeroNode, intensity: number): void {
    node.ring.clear();
    if (intensity <= 0) return;
    const { w, groundY } = this.bboxFor(node);
    node.ring.lineStyle(2, 0xd4af37, 0.4 + intensity * 0.5);
    node.ring.strokeEllipse(0, groundY, w * 1.6 + intensity * 6, w * 0.5);
  }

  private highlightSelection(role: string | null): void {
    for (const node of this.heroes.values()) {
      node.selectionRing.clear();
      if (node.role !== role) continue;
      const { w, groundY } = this.bboxFor(node);
      node.selectionRing.lineStyle(3, 0xd4af37, 1);
      node.selectionRing.strokeEllipse(0, groundY + 1, w * 1.5, w * 0.45);
    }
  }

  // ──────────────────────────── Layout ───────────────────────────────────────
  //
  // Hero placement is no longer a per-reconcile row layout — each hero
  // owns its tile via HeroMover, claimed in OccupancyMap. Spawn happens
  // in createHero() onto a free rest tile around the castle; subsequent
  // moves are driven by goToTile() from the task-driver.

  private onResize = (_size: Phaser.Structs.Size) => {
    // World stays the same size — only the camera viewport changes. Camera
    // bounds were set in buildTerrain; nothing to recompute on resize.
  };
}



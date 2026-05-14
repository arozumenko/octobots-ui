# Monitor UI — implementation reference

Snapshot of the current state of `monitor-ui`. Keep this in sync when
the map or placement logic changes — the village layout is curated and
hard-coded, not procedural, so future-you needs the truth.

---

## 1. Stack

- **Phaser 4** + TypeScript + Vite (no React/DOM game).
- **DOM side panel** for role list, current task, send-form (`index.html`).
- **DOM building-modal** for action panels (`src/ui/buildingModal.ts`),
  reactive Tasks panel subscribes to `SessionStore`.
- All world data comes from the **bridge** at `http://127.0.0.1:2469`
  (`src/api.ts`). HTTP for snapshots + POST, WS `/events` for live frames.

```
src/
├── main.ts                  ← Phaser game boot + DOM mount
├── api.ts                   ← HTTP/WS client
├── state.ts                 ← SessionStore (observer for sessions)
├── heroAvatar.ts            ← role → palette/avatar deterministic mapping
├── types.ts                 ← wire-format types (mirror bridge.md)
├── scenes/
│   ├── world.ts             ← Phaser scene — map, buildings, houses, pawns
│   └── radialMenu.ts        ← in-world building action dial
└── ui/
    ├── panel.ts             ← right-hand side panel + send-form
    ├── buildingModal.ts     ← DOM modal + action dispatcher
    └── style.css            ← all DOM styling (wood-table tiles, etc.)
```

---

## 2. Map — Spritefusion Tiled JSON

The terrain is **not procedurally generated**. We load a Tiled-format
JSON exported by Spritefusion plus its spritesheet, and instantiate one
Phaser tilemap layer per JSON layer.

- **Spritesheet** — `public/assets/tinyswords/terrain/spritefusion.png`
  (8 cols × 12 rows = 96 tiles, 64×64 px).
- **Map** — `public/assets/tinyswords/terrain/spritefusion-example.json`
  (29 cols × 25 rows = 1856 × 1600 px). Source authored externally and
  copied in from `supervisor/docs/assets/Tiny_Swords/map/`.

Loaded by `world.ts:preload`:

```ts
this.load.image(TEX.sf, ".../spritefusion.png");
this.load.tilemapTiledJSON("sf_map", ".../spritefusion-example.json");
this.load.image("shadow", ".../shadow.png");
```

### 2.1 Layer inventory

| # | Tiled layer name      | Tile count | Purpose                                   |
|---|-----------------------|------------|-------------------------------------------|
| 0 | Background            | 725        | Water everywhere                          |
| 1 | Sand                  | 255        | Shoreline / lower-flat ground             |
| 2 | Cliff                 |  48        | Lower-tier risers (sand → lower grass)    |
| 3 | Rocks                 | 383        | Lower-tier rock decorations               |
| 4 | Grass                 | 383        | Lower grass plateau                       |
| 5 | Bridge - vertical     |   5        | Wooden bridge segments (north-south)      |
| 6 | Bridge - horizontal   |   3        | Wooden bridge segments (east-west)        |
| 7 | Stairs                |  10        | Walkable stairs between tiers             |
| 8 | Cliff (Copy)          |  12        | Upper-tier risers (lower → upper grass)   |
| 9 | Rocks (Copy)          | 145        | Upper-tier rock decorations               |
|10 | Grass (Copy)          | 145        | Upper grass plateau                       |
|11 | Shadows               |   1        | Sparse decorative shadow                  |
|12 | Small rocks           |  32        | Small pebble decorations                  |
|13 | Trees back            |  18        | Tree decorations                          |

Grass bounding boxes:

- **Lower grass** — cols **[1, 27]** × rows **[2, 21]** (covers ~most of the island).
- **Upper grass** — cols **[5, 23]** × rows **[4, 12]** (centre plateau).

The upper plateau is a smaller area drawn on top of the lower one,
giving the two-tier village look.

### 2.2 Z-order (depths)

`world.ts:buildTerrain` assigns each tilemap layer an explicit depth,
matching the user's tiered Z spec. **Houses and buildings are NOT in
the Tiled JSON** — we place them programmatically on top.

| Depth | Element                                  |
|-------|------------------------------------------|
|  0    | Background (water)                       |
|  2    | Sand                                     |
|  3    | Cliff (lower risers)                     |
|  4    | Rocks (lower)                            |
|  5    | Grass + Bridges + Stairs                 |
|  7    | **Lower buildings** (barracks, monastery, archery) |
|  8    | Cliff (Copy) (upper risers)              |
|  9    | Rocks (Copy)                             |
| 10    | Grass (Copy) + Shadows                   |
| 10.5  | **Lower houses** (folder houses on lower plateau) |
| 11    | **Upper houses** (folder houses on upper plateau) |
| 12    | **Castle + Tower**                       |
| 13    | Small rocks + Trees back                 |
| ~20   | Heroes (pawn sprites)                    |

Why is `DEPTH_LOWER_HOUSE = 10.5`? A lower-tier house's tall sprite
extends UP past its tile into the area where upper-tier decorations
(Cliff Copy, Rocks Copy) live. If the house depth were 6 as the user's
original spec suggested, those decorations would clip the house roof.
10.5 puts it above all terrain layers but below upper houses + upper
buildings + decor.

---

## 3. Main building positions

Five buildings are placed at fixed tile coords. `world.ts:301`:

```ts
private static readonly BUILDING_TILES = {
  castle:    { c: 11, r:  9 },  // upper plateau, SW of centre  (px 736, 608)
  tower:     { c: 20, r: 10 },  // upper plateau, E of castle   (px 1312, 672)
  barracks:  { c: 26, r:  8 },  // lower plateau, far east      (px 1696, 544)
  monastery: { c:  4, r: 17 },  // detached SW islet (bridge)   (px 288, 1120)
  archery:   { c: 18, r: 19 },  // SE inner finger of lower     (px 1184, 1248)
};
```

These were hand-tuned against the loaded map. If the map changes,
**re-verify every position lands on grass** (lower or upper layer).

**Footprint** — every building reserves a 2-tile-radius (5×5 cell)
exclusion around its centre. Houses cannot land inside this footprint
(`BUILDING_FOOTPRINT = 2`).

Building depths:

| Kind       | Depth | Reasoning                                  |
|------------|-------|--------------------------------------------|
| castle     | 12    | Upper plateau, above upper houses          |
| tower      | 12    | Upper plateau                              |
| barracks   |  7    | Lower plateau, above lower houses (10.5) — wait, see note |
| monastery  |  7    | Lower plateau                              |
| archery    |  7    | Lower plateau                              |

> **Note** lower-building depth 7 is below `DEPTH_LOWER_HOUSE = 10.5`.
> In practice the building footprint (2-tile radius) keeps any house
> from landing close enough for visual conflict, so this hasn't bit us
> yet. If a lower house's roof ever overlaps a lower building visually,
> bump the building depths to ~11 to follow the same rule houses use.

---

## 4. Folder houses — available cells & placement

One folder = one labelled "house" sprite. Folder list comes from
`/supervisor/houses` (returns top-level dirs of the project, excluding
hidden + build/cache/log/venv/etc.).

### 4.1 Curated rectangles (per tier)

`world.ts:HOUSE_RECTS_LOWER` and `HOUSE_RECTS_UPPER` are the *only*
cells eligible to host a house. Hand-curated against the map. Format
is `[c1, r1, c2, r2]` inclusive on both ends.

**Lower-tier candidates** (HOUSE_RECTS_LOWER):

```
[ 5,  2, 23,  2]   row 2, cols 5..23
[ 5,  3, 23,  3]   row 3, cols 5..23
[ 3,  5,  4,  6]   rows 5..6, cols 3..4
[ 1,  6,  4,  6]   row 6, cols 1..4
[ 1,  7,  4,  7]   row 7, cols 1..4
[ 1,  8,  4,  9]   rows 8..9, cols 1..4
[ 3,  9,  4,  9]   row 9, cols 3..4
[ 3, 10,  4, 10]   row 10, cols 3..4
[ 3, 11,  4, 11]   row 11, cols 3..4
[ 3, 13,  7, 13]   row 13, cols 3..7
[15, 13, 24, 13]   row 13, cols 15..24
[ 3, 14, 24, 14]   row 14, cols 3..24
[ 7, 15, 15, 15]   row 15, cols 7..15
[16, 15, 18, 15]   row 15, cols 16..18
[ 7, 16, 20, 16]   row 16, cols 7..20
[ 7, 17, 20, 17]   row 17, cols 7..20
[13, 18, 20, 18]   row 18, cols 13..20
```

**Upper-tier candidates** (HOUSE_RECTS_UPPER):

```
[ 6,  2,  7,  2]   row 2, cols 6..7
[10,  2, 17,  2]   row 2, cols 10..17
[ 5,  3, 22,  3]   row 3, cols 5..22
[ 5,  4, 22,  4]   row 4, cols 5..22
[ 5,  5, 22,  5]   row 5, cols 5..22
[ 5,  6,  8,  6]   row 6, cols 5..8
[14,  6, 22,  6]   row 6, cols 14..22
[ 5,  7,  8,  7]   row 7, cols 5..8
[14,  7, 22,  7]   row 7, cols 14..22
[ 5,  8,  8,  8]   row 8, cols 5..8
[14,  8, 22,  8]   row 8, cols 14..22
[ 5,  9,  8,  9]   row 9, cols 5..8
[14,  9, 21,  9]   row 9, cols 14..21
[ 5, 10,  8, 10]   row 10, cols 5..8
[14, 10, 20, 10]   row 10, cols 14..20
[ 5, 11,  8, 11]   row 11, cols 5..8
[14, 11, 20, 11]   row 11, cols 14..20
[ 6, 11,  9, 12]   rows 11..12, cols 6..9
[14, 12, 17, 12]   row 12, cols 14..17
```

Each list expands to ~145 cells.

### 4.2 Cell filtering (`placementCellsFor`)

A candidate cell from the rect lists is dropped if:

1. It falls inside a main-building footprint
   (Chebyshev distance ≤ `BUILDING_FOOTPRINT = 2` from any
   `BUILDING_TILES` centre).
2. It carries a non-zero tile on **Stairs**, **Bridge - vertical**, or
   **Bridge - horizontal** — those are walking lanes for heroes, not
   plots.

Path-tile exclusion reads the loaded tilemap directly via
`map.getTileAt(c, r, false, layerName)`.

### 4.3 Placement algorithm

```
1. Build lowerAvail = Set of "c,r" from HOUSE_RECTS_LOWER  (after filtering)
2. Build upperAvail = Set of "c,r" from HOUSE_RECTS_UPPER  (after filtering)
3. upperShare = round(houses.length * 0.4)         // 40% upper, 60% lower
4. for each house h in fetched order:
     a. preferred = upperAvail (first upperShare houses) else lowerAvail
     b. pick     = random cell from preferred, indexed by hash(h.name)
     c. if pick is null → fall back to the other tier
     d. remove pick + 8 neighbours from BOTH avail sets (1-tile buffer)
     e. render house image + label at the pick's tile-bottom anchor
```

Two implications worth keeping straight:

- **Deterministic** between reloads — hash(h.name) keys the pick, so
  the same folder always lands on the same cell as long as the avail
  set is identical.
- **The 1-tile buffer is bilevel** — a house on the upper plateau also
  blocks the cell on the lower one (and vice versa). Houses never end
  up walking distance < 2 tiles apart in any direction.

### 4.4 Rendering anchors

- **House sprite** — origin `(0.5, 1)` at `(c·TILE + 32, (r+1)·TILE)` so
  the sprite *feet* sit on the tile's southern edge. Scale 0.55.
- **Label** — origin `(0.5, 1)` at
  `(houseX, tileBottomY − image.displayHeight + 11)` so the label sits
  ~15 px down from the very top of the roof.
- **Depth** — 10.5 for lower-tier houses, 11 for upper-tier.

---

## 5. Heroes (pawn sprites) — walkable cells for pathing

Pawns are placed by `world.ts:layout` (called from `reconcile` whenever
sessions arrive) and `world.ts:createHero`. The current placement is a
**simple horizontal row** below the castle — not yet path-routed:

```ts
const rowSpan = TILE * 10;
const startX  = castle.x - rowSpan / 2;
const y       = castle.y + TILE * 5;
heroes.forEach((node, i) => node.container.setPosition(
  startX + step * i + (heroes.length === 1 ? rowSpan / 2 : 0), y));
```

When we wire up real movement (animated agents walking the map), we'll
need a **walkable mask**. The rule should be:

```
walkable(c, r) =
       grass(c, r)                                       // can stand on grass
    ∨  stairs(c, r)                                      // can use stairs
    ∨  bridgeV(c, r)  ∨  bridgeH(c, r)                   // can cross bridges
   AND NOT underBuilding(c, r)                           // can't walk through buildings
   AND NOT underHouse(c, r)                              // can't walk through houses
   AND NOT decorBlocking(c, r)   // Trees back + Small rocks are decor, currently NOT blockers
```

Where:

- `grass(c, r)` = `Grass` layer OR `Grass (Copy)` layer non-empty at (c, r).
- `stairs(c, r)` / `bridge…(c, r)` = the corresponding layer non-empty.
- `underBuilding(c, r)` = within `BUILDING_FOOTPRINT` of any `BUILDING_TILES` entry.
- `underHouse(c, r)` = cell consumed during house placement (we currently throw away that info after placement; if pathing needs it, persist `placedKeys` as a class field).

`world.ts:buildPlacementMask` style — the same `map.getTileAt(c, r, false, layerName)` check — is the right primitive. For a pathfinding system, build a 2D `boolean[][]` once after `buildTerrain` finishes and the houses are placed, then run A* / BFS against it.

---

## 6. Bridge endpoints used

All read paths in `src/api.ts`:

| Endpoint                       | What                                          |
|--------------------------------|-----------------------------------------------|
| `GET  /transcripts`            | role index (session.json per role)            |
| `GET  /transcripts/:role`      | full session                                  |
| `GET  /transcripts/:role/:tid` | full task with prompt + response              |
| `GET  /supervisor/workers`     | active tmux panes (`.octobots/.pane-map`)     |
| `GET  /supervisor/agents`      | installed `.claude/agents/*` + skills list    |
| `GET  /supervisor/skills`      | installed `.claude/skills/*`                  |
| `GET  /supervisor/mcp`         | `.mcp.json` parsed                            |
| `GET  /supervisor/board`       | `.octobots/board.md`                          |
| `GET  /supervisor/tasks`       | pending+processing taskbox rows               |
| `GET  /supervisor/jobs`        | `.octobots/schedule.json`                     |
| `GET  /supervisor/houses`      | top-level folders of `PROJECT_ROOT`           |
| `POST /supervisor/command`     | inject a `/command` for supervisor to pick up |
| `POST /messages/:role`         | enqueue a taskbox row for that role           |
| `WS   /events`                 | live frames (snapshot, task_*)                |

Wire-format detail: `supervisor/docs/bridge.md`.

The houses endpoint deliberately reads `PROJECT_ROOT` (the sandbox
when `/sim` is active) while skills/agents/mcp read `RESOURCES_ROOT`
(the outer supervisor workspace), so demo mode still surfaces real
installed catalogues. See `transcripts_http.py` config.

---

## 7. DOM UI surface

### 7.1 Side panel (`ui/panel.ts`)

- `role-list` — every role from `store.snapshot()` with idle/active/notify state.
- `role-detail` — current task (prompt + response previews) + recent
  history when a role is selected.
- `send-form` — POST `/messages/:role` for the selected role.
- Connection dot reflects `store.connState`: ws green, poll yellow, error red.

### 7.2 Building modal (`ui/buildingModal.ts`)

DOM modal mounted at `#building-modal`. Activated from the radial
menu around each building. Frame is a programmatically-assembled
wood-table grid (tile-by-tile from `wood-table.png`) that auto-sizes
to the rendered body.

Action dispatch (`renderAction`) routes (building, action) pairs:

```
castle    → status / board / tasks / health
tower     → jobs / schedule / loop
barracks  → list / add / remove / clone / restart
monastery → install / attach (skill management)
archery   → inspect (MCP servers)
```

The **Tasks panel** is reactive: it subscribes to `store.onChange` so
the row list updates live as WS frames arrive (no polling). Each row
shows `[sender avatar] → [recipient avatar] preview status·notify`.

### 7.3 Avatars

`src/heroAvatar.ts` — 25 Tiny-Swords human avatars grouped into 5
faction colours × 5 helmet variations. `avatarForRole(name)` and
`colorForRole(name)` hash the role name to pick the same avatar/colour
across the worldscene pawns, the side panel, and the modal rows.

---

## 8. Where things live (cheat-sheet)

| Task | File |
|---|---|
| Add a new layer in z-order  | `world.ts:LAYER_DEPTHS` |
| Move a main building        | `world.ts:BUILDING_TILES` |
| Edit house candidates       | `world.ts:HOUSE_RECTS_LOWER` / `..._UPPER` |
| Change house buffer size    | `world.ts:placeHouses` (8-neighbour delete) |
| Wire a new building action  | `world.ts:actionsFor` + `buildingModal.ts:renderAction` |
| Read a new bridge endpoint  | `api.ts` + new render func in `buildingModal.ts` |
| Add a new tile-asset        | drop file under `public/assets/tinyswords/`, load in `world.ts:preload` |

---

## 9. Demo + sim

`/sim start` in the supervisor REPL re-points the bridge at
`.octobots/sim/` and runs `sim-traffic.py` against the same dir. The
UI sees the same WebSocket frames; `/sim stop` swings the bridge back
to the real project. Houses on the map mirror the sim's project
folders (so the village reflects whatever you've seeded into the
sandbox).

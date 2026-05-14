# octobots-ui

Phaser 4 visualization for an Octobots project. The bridge in
`supervisor/monitor/bridge/` exposes the team state over HTTP + WS at
`http://127.0.0.1:2469`; this UI subscribes and renders it as a small
top-down RTS scene — agents are pawns, project folders are houses, and
work is shown as the hero walking to a resource (sheep / tree / gold
mine) and swinging at it.

## Quick start

```bash
# 1. Install the licensed asset pack into public/assets/ (see "Assets" below).
# 2. Then:
npm install
npm run dev      # → http://127.0.0.1:5173/
```

You also need the bridge running. From the supervisor repo:

```bash
cd supervisor && OCTOBOTS_PROJECT_ROOT=/path/to/your/project \
  python3 -m monitor.bridge
```

If you have the supervisor installed in your project, this is one
command:

```
/monitor          # spawns bridge + Vite dev server
/monitor open     # opens the URL
/sim start        # synthetic taskbox traffic for demos
/monitor stop
```

## What you see

| Element | Source |
|---|---|
| Hero per role | `GET /transcripts` index |
| Unit class (Pawn / Warrior / Archer / Lancer / Monk) | derived from role name (`world/units.ts:classForRole`) |
| Faction colour | hash of role name (`heroAvatar.ts:colorForRole`) |
| Status "working" / "idle" | `current_task_id` non-null |
| `!N` notify badge | `notify_count` on current task |
| Resource sheep / tree / mine | scene-local, placed once at start |
| Attack anim + hit particles | role gets a task → hero walks to a free resource → plays class-specific attack on arrival |
| Folder houses | `GET /supervisor/houses` |
| Side panel: prompt / response / task history | `session.json` |
| Top-right connection dot | green = WS / yellow = HTTP poll / red = error |

## Sending messages

Click a hero, type into the side panel input, press Send. That's a
`POST /messages/<role>` — the bridge writes a pending row into
`.octobots/relay.db`, the supervisor's main loop forwards via
`tmux send-keys`, the role's Claude Code session receives it.

## Architecture

```
+------------------+         WS /events            +-----------+
|  Phaser scene  --|-- snapshot / task_* --------> |  bridge   |
|  Side panel    --|-- POST /messages/<role> ----- |  :2469    |
|  (TS, Vite)      |                                +-----+-----+
+------------------+                                      |
                                                          | reads
                                                          v
                                                   .agents/transcripts/
                                                   .octobots/relay.db
```

Wire format details + WS frame shapes:
`supervisor/docs/bridge.md` § *HTTP + WS endpoint*.

## World model

The scene is more than a sprite-per-role grid; there's an actual
walkability simulation underneath:

- **Walkability grid** (`src/world/grid.ts`). Each tile is classified
  as `upper` / `lower` / `sand` / `transition` / `blocked` from the
  loaded Tiled JSON. Building / house footprints and resource cells
  punch additional blocks. The `canStep` rule says you can't step
  between two different non-transition elevations without a stair or
  bridge in between — so a hero on the grass plateau actually has to
  cross a bridge to get onto the sand strip.

- **A\* pathfinding** (`src/world/pathfinding.ts`). 4-neighbour A* with
  Manhattan heuristic, 2000-iter cap, target-fallback to the nearest
  walkable when the literal goal is blocked (so heroes can "approach"
  a sheep tile). Optionally honours occupancy reservations so two
  heroes don't claim the same cell.

- **Occupancy map** (`src/world/occupancy.ts`). Cell reservations
  keyed by role. Each hero holds its current tile plus the tile it's
  stepping into during a tween, so a step can't land on a cell another
  hero is moving through.

- **Hero mover** (`src/world/movement.ts`). Step-by-step path
  traversal — 250 ms / tile, flip sprite by direction, swap
  idle / run / attack anims, update y-sort depth every frame so the
  hero renders in front of houses south of them and behind those
  north of them.

- **Resources** (`src/world/resources.ts`). 10 entities placed once
  per scene with a greedy max-spread picker: 1 goldmine + 6 sheep +
  3 trees, distributed 40 % upper plateau / 40 % lower grass / 20 %
  sand. Each resource broadcasts which hit-effect anim
  (dust / explosion / fire) should play while a hero is working it.

- **Unit classes** (`src/world/units.ts`). 5 classes (Pawn, Warrior,
  Archer, Lancer, Monk) × 5 colours × 4 animations
  (idle, run, attack, optional effect) = 100 sprite sheets. Role →
  class mapping is a substring heuristic: `qa/test → archer`,
  `dev/eng → lancer`, `tech/lead/arch → warrior`,
  `ba/analyst/design → monk`, else Pawn.

- **Task driver** (`scenes/world.ts:driveTask`). When `current_task_id`
  flips non-null the hero reserves a random free resource, paths to
  it, plays the attack animation, and shows hit particles. When the
  task ends it releases the resource and walks back to a free rest
  tile around the castle.

## Assets

Tiny Swords (Pixel Frog + Hdisa fork) permits commercial use but
**not redistribution of the raw PNGs**. `public/assets/` is
gitignored. To run the UI you have to drop the asset tree in by hand:

```
public/assets/tinyswords/
├── buildings/      # castle, tower, barracks, monastery, archery, 15 houses
├── effects/        # dust.png, explosion.png, fire.png
├── resources/      # sheep-idle.png, sheep-bounce.png, tree.png, gold-mine.png
├── terrain/        # spritefusion.png + spritefusion-example.json + water/shadow
├── ui/             # avatars, buttons, icons, wood frame
└── units/{color}/{class}/{anim}.png    # 5 × 5 × {idle, run, attack [, effect]}
```

The exact source paths inside the Tiny Swords pack are listed at the
top of `src/scenes/world.ts:preload` and
`src/world/resources.ts:preload` / `src/world/units.ts:CLASS_META`.

## Scripts

```bash
npm run dev      # Vite dev server with HMR
npm run build    # Type-check + production bundle to dist/
npm run preview  # Serve the built bundle
```

## Repo layout

```
src/
├── main.ts                  # Phaser bootstrap
├── api.ts                   # bridge HTTP + WS client
├── state.ts                 # session store + listeners
├── types.ts                 # bridge schema mirrors
├── heroAvatar.ts            # palette + role → colour hash
├── scenes/
│   ├── world.ts             # main scene: terrain, buildings, houses,
│   │                        # task-driver, particle effects
│   └── radialMenu.ts        # building-click action menu
├── ui/
│   ├── panel.ts             # side panel (prompt / response / history)
│   ├── buildingModal.ts     # modal views for radial-menu actions
│   └── style.css
└── world/
    ├── grid.ts              # WalkabilityGrid + depthFor(level, y)
    ├── pathfinding.ts       # A*
    ├── occupancy.ts         # OccupancyMap
    ├── movement.ts          # HeroMover
    ├── units.ts             # 5 classes × 5 colours metadata
    └── resources.ts         # ResourceManager
```

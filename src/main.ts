// Boot order:
//   1. SessionStore (single source of truth).
//   2. Phaser game configured to fill the #game div.
//   3. DOM panel mounted with store subscriptions.
//   4. Bridge connect() — opens WS, falls back to polling.

import Phaser from "phaser";

import { connect } from "./api";
import { WorldScene } from "./scenes/world";
import { SessionStore } from "./state";
import { mountBuildingModal } from "./ui/buildingModal";
import { mountPanel } from "./ui/panel";

const store = new SessionStore();

mountPanel(store);
mountBuildingModal(store);

const gameContainer = document.getElementById("game");
if (!gameContainer) throw new Error("#game element missing");

// IMPORTANT: do NOT pass the scene class via `scene:` here. That makes
// Phaser auto-start it before `postBoot` fires, so `init({store})` runs
// with empty data and `this.store` ends up undefined for `create()`.
// Instead, add the scene in postBoot WITH init data — that guarantees
// the store is available by the time create() runs.
const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: gameContainer,
  backgroundColor: "#1a1208",
  scale: {
    mode: Phaser.Scale.RESIZE,
    width: gameContainer.clientWidth,
    height: gameContainer.clientHeight,
  },
  callbacks: {
    postBoot: (g) => {
      // add(key, sceneClass, autoStart, data) — 3rd=true starts it now,
      // 4th is forwarded to scene.init().
      g.scene.add("world", WorldScene, true, { store });
    },
  },
});

// Connect to the bridge. The returned handle lets us close cleanly on
// page unload — Vite HMR reloads otherwise leak WebSockets.
const conn = connect(store);
window.addEventListener("beforeunload", () => conn.close());

// Expose for ad-hoc debugging in the browser console.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).octobots = { store, game };

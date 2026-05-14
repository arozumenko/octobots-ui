// Reusable radial action menu — semicircle of Tiny Swords buttons that
// pops up around a selected building or unit. Mobile-game style: tap an
// entity, get an arc of icons; tap an icon, fire its action; tap outside
// or the same entity to dismiss.
//
// Usage:
//   const menu = new RadialMenu(scene);
//   menu.open({ x, y }, [
//     { id: "status", iconKey: "icon-01", label: "Status",  onPick: () => … },
//     { id: "board",  iconKey: "icon-02", label: "Board",   onPick: () => … },
//     …
//   ]);
//   menu.close();

import Phaser from "phaser";

export interface RadialAction {
  id: string;
  iconKey: string;     // texture key for the 64×64 icon (preloaded by the scene)
  label: string;
  onPick: () => void;
}

export interface RadialAnchor {
  x: number;
  y: number;
  /** Single-radius shortcut — sets both X and Y radii. */
  topRadius?: number;
  /** Half-width of the arc (controls how WIDE the buttons spread). */
  topRadiusX?: number;
  /** Half-height of the arc (controls how HIGH the top button sits). */
  topRadiusY?: number;
  /** Total arc angle in radians (default π = 180°). Values larger than π
   *  push the end buttons BELOW the anchor; smaller values keep them
   *  closer to the top. */
  arcRad?: number;
}

const BTN_TEX_REG = "ts-tiny-blue";
const BTN_TEX_PRESS = "ts-tiny-blue-pressed";

const BUTTON_SCALE = 0.9;             // 64 × 0.9 ≈ 58 px on screen
const ICON_SCALE   = 0.55;            // 64 × 0.55 ≈ 35 px icon inside the button
const RADIUS       = 110;             // distance from anchor to button centre

interface ButtonNode {
  container: Phaser.GameObjects.Container;
  bg: Phaser.GameObjects.Image;
  label: Phaser.GameObjects.Text;
}

export class RadialMenu {
  static preload(scene: Phaser.Scene): void {
    scene.load.image(BTN_TEX_REG,   "/assets/tinyswords/ui/buttons/tiny-blue.png");
    // The tiny button doesn't ship a separate "pressed" sprite; keep one
    // texture and shift tint on press. (If pressed-state art is wanted
    // later, just preload an additional key here.)
    scene.load.image(BTN_TEX_PRESS, "/assets/tinyswords/ui/buttons/tiny-blue.png");
    for (let i = 1; i <= 8; i++) {
      const k = `icon-${i.toString().padStart(2, "0")}`;
      scene.load.image(k, `/assets/tinyswords/ui/icons/${k}.png`);
    }
  }

  private scene: Phaser.Scene;
  private root: Phaser.GameObjects.Container | null = null;
  private dismissHandler: (() => void) | null = null;

  constructor(scene: Phaser.Scene) {
    this.scene = scene;
  }

  isOpen(): boolean {
    return this.root !== null;
  }

  open(anchor: RadialAnchor, actions: RadialAction[]): void {
    this.close();
    if (actions.length === 0) return;

    const rx = anchor.topRadiusX ?? anchor.topRadius ?? RADIUS;
    const ry = anchor.topRadiusY ?? anchor.topRadius ?? RADIUS;
    const arc = anchor.arcRad ?? Math.PI;         // default = 180°
    this.root = this.scene.add.container(anchor.x, anchor.y).setDepth(50);

    // Buttons swing around the anchor over an arc that's centred on
    // straight-up (1.5π). For arc=π we get exactly the left→top→right
    // half-circle; for arc>π the ends dip BELOW the anchor; for arc<π
    // they hug the top.
    const mid = 1.5 * Math.PI;
    const start = mid - arc / 2;
    actions.forEach((action, i) => {
      const t = actions.length === 1 ? 0.5 : i / (actions.length - 1);
      const angle = start + arc * t;
      const bx = Math.cos(angle) * rx;
      const by = Math.sin(angle) * ry;
      this.root!.add(this.buildButton(action, bx, by).container);
    });
  }

  /** Returns the close handler so the scene can hook outside-click logic. */
  onDismiss(cb: () => void): void {
    this.dismissHandler = cb;
  }

  close(): void {
    if (this.root) {
      this.root.destroy(true);
      this.root = null;
    }
  }

  private buildButton(action: RadialAction, x: number, y: number): ButtonNode {
    const container = this.scene.add.container(x, y);

    const bg = this.scene.add.image(0, 0, BTN_TEX_REG).setScale(BUTTON_SCALE);
    bg.setInteractive({ useHandCursor: true });

    const icon = this.scene.add.image(0, -2, action.iconKey).setScale(ICON_SCALE);

    const label = this.scene.add.text(0, 38, action.label, {
      fontFamily: "Cinzel, ui-monospace, monospace",
      fontSize: "11px",
      color: "#1a1208",
      backgroundColor: "rgba(247, 228, 179, 0.92)",
      padding: { left: 5, right: 5, top: 1, bottom: 1 },
    }).setOrigin(0.5, 0);

    container.add([bg, icon, label]);

    bg.on("pointerover", () => bg.setTint(0xfff2c4));
    bg.on("pointerout", () => bg.clearTint());
    bg.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      pointer.event?.stopPropagation?.();
      bg.setTexture(BTN_TEX_PRESS);
      bg.setTint(0xd4af37);
    });
    bg.on("pointerup", (pointer: Phaser.Input.Pointer) => {
      pointer.event?.stopPropagation?.();
      bg.setTexture(BTN_TEX_REG);
      bg.clearTint();
      // Fire action AFTER closing so the action handler can open a modal
      // without it being immediately re-closed by the same input pass.
      const cb = action.onPick;
      this.close();
      if (this.dismissHandler) this.dismissHandler();
      cb();
    });

    return { container, bg, label };
  }
}

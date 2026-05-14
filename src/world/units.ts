// Unit "class" catalogue. Each role on the map is rendered as one of
// these five Tiny Swords classes — different silhouettes + attack
// animations, plus the matching colour from heroAvatar.PALETTE.
//
// Asset layout under `public/assets/tinyswords/units/{color}/{class}/`:
//   idle.png    — looped idle (frame count varies, see CLASS_META.idle)
//   run.png     — looped run cycle
//   attack.png  — "work" animation triggered when the hero is at a resource
//   effect.png  — Monk-only: heal aura that floats above the hero during
//                 work; absent on every other class.

export type UnitClass = "pawn" | "warrior" | "archer" | "monk" | "lancer";

export const UNIT_CLASSES: readonly UnitClass[] = [
  "pawn", "warrior", "archer", "monk", "lancer",
] as const;

export interface ClassMeta {
  /** Source frame width = frame height. Lancer ships at 320; the rest at 192. */
  frame: number;
  /** Number of idle frames in idle.png. */
  idle: number;
  /** Number of run frames in run.png. */
  run: number;
  /** Number of attack frames in attack.png. */
  attack: number;
  /** True if effect.png exists for this class (Monk only). */
  hasEffect: boolean;
  /** Render scale for the sprite. Lancer is much larger at source so we
   *  scale it down more aggressively to match the rest visually. */
  scale: number;
  /** Vertical offset (px) applied to the sprite inside its container so
   *  the character's feet land on the shadow ellipse. Tiny Swords frames
   *  centre most classes vertically, but the Lancer's frame is taller
   *  (320 vs 192) with the spear extending upward, which puts the body's
   *  feet above the shadow by ~8px without this nudge. */
  spriteOffsetY: number;
  /** Multiplier for the foot-shadow ellipse size. Defaults to 1.0; the
   *  Lancer's bbox is computed from its 320-frame (vs 192 for everyone
   *  else) so its shadow would be naturally larger — 0.5 halves it back
   *  in line with the others. */
  shadowScale: number;
}

export const CLASS_META: Record<UnitClass, ClassMeta> = {
  pawn:    { frame: 192, idle: 8,  run: 6, attack: 3,  hasEffect: false, scale: 0.65, spriteOffsetY: 0,  shadowScale: 1.0 },
  warrior: { frame: 192, idle: 8,  run: 6, attack: 4,  hasEffect: false, scale: 0.65, spriteOffsetY: 0,  shadowScale: 1.0 },
  archer:  { frame: 192, idle: 6,  run: 4, attack: 8,  hasEffect: false, scale: 0.65, spriteOffsetY: 0,  shadowScale: 1.0 },
  monk:    { frame: 192, idle: 6,  run: 4, attack: 11, hasEffect: true,  scale: 0.65, spriteOffsetY: 0,  shadowScale: 1.0 },
  // Lancer's source is 320×320 (vs 192×192 for the rest) but the
  // character body inside the frame is similar in pixel size — the
  // extra space is mostly empty padding around the long spear. Keep
  // the same scale as the other classes so body dimensions match;
  // the spear naturally sticks up a bit higher, which fits the unit.
  // Nudged 15px down so the feet land on the shadow ellipse, and the
  // shadow itself is halved since the 320-frame bbox would otherwise
  // make it look oversized vs the other classes.
  lancer:  { frame: 320, idle: 12, run: 6, attack: 3,  hasEffect: false, scale: 0.65, spriteOffsetY: 15, shadowScale: 0.5 },
};

/** Pick the class for a role by name. Devs/leads fight with sword or
 *  spear, QA shoots from range, BA heals, everything else stays as
 *  the basic Pawn. Cheap heuristic — substring matches on the lower-
 *  cased role name. */
export function classForRole(role: string): UnitClass {
  const r = role.toLowerCase();
  if (r.includes("qa") || r.includes("test"))               return "archer";
  if (r.includes("tech") || r.includes("lead") || r.includes("arch")) return "warrior";
  if (r.includes("dev") || r.includes("eng"))               return "lancer";
  if (r.includes("ba") || r.includes("analyst") || r.includes("design")) return "monk";
  return "pawn";
}

// Anim key helpers — single source of truth so preload / play /
// registerAnimations all agree on the strings.
export const animKey = (color: string, cls: UnitClass, kind: "idle" | "run" | "attack" | "effect"): string =>
  `unit-${color}-${cls}-${kind}-anim`;
export const textureKey = (color: string, cls: UnitClass, kind: "idle" | "run" | "attack" | "effect"): string =>
  `unit-${color}-${cls}-${kind}`;

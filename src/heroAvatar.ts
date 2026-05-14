// Single source of truth for mapping a role name to a faction colour and
// to one of the 25 Tiny-Swords human avatar icons.
//
// Both the world scene (Pawn tint on the map) and the modal panels
// (avatar chip next to each role row) import from here, so a role's
// avatar visually agrees with its pawn no matter where it shows up.

export const PALETTE = ["blue", "red", "yellow", "purple", "black"] as const;
export type FactionColor = typeof PALETTE[number];

// Avatars_NN.png — the pack is laid out as 5 colour blocks × 5 helmet
// variations. The first index in each block:
const COLOR_BASE: Record<FactionColor, number> = {
  blue:   1,
  red:    6,
  yellow: 11,
  purple: 16,
  black:  21,
};

// djb2 — stable across runs, no Math.random.
function hash(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) + s.charCodeAt(i);
  return Math.abs(h | 0);
}

export function colorForRole(role: string): FactionColor {
  return PALETTE[hash(role) % PALETTE.length];
}

export function avatarForRole(role: string): string {
  const color = colorForRole(role);
  const variant = hash(role + ":v") % 5; // 0..4 within the colour block
  const num = COLOR_BASE[color] + variant;
  return `/assets/tinyswords/ui/avatars/Avatars_${String(num).padStart(2, "0")}.png`;
}

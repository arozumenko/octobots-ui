// Live cell reservations. Each hero claims the cell it's standing on AND
// the cell it's stepping into (while the move-tween is running), so no two
// heroes share a tile even at the boundary frame between steps.

export class OccupancyMap {
  private readonly byCell = new Map<string, string>();
  private readonly byRole = new Map<string, Set<string>>();

  private key(c: number, r: number): string { return `${c},${r}`; }

  /** Reserve `(c,r)` for `role`. Returns true if the claim succeeded,
   *  false if another role already holds it. Re-claiming a cell you
   *  already hold is a no-op success. */
  claim(role: string, c: number, r: number): boolean {
    const k = this.key(c, r);
    const owner = this.byCell.get(k);
    if (owner && owner !== role) return false;
    this.byCell.set(k, role);
    let owned = this.byRole.get(role);
    if (!owned) { owned = new Set(); this.byRole.set(role, owned); }
    owned.add(k);
    return true;
  }

  /** Release one cell. Silently ignores a release request from the wrong
   *  role (e.g., if two move-tweens race the release on the same key —
   *  the second hero now legitimately owns it). */
  release(role: string, c: number, r: number): void {
    const k = this.key(c, r);
    if (this.byCell.get(k) !== role) return;
    this.byCell.delete(k);
    this.byRole.get(role)?.delete(k);
  }

  /** Release every cell currently held by `role`. Used when a hero is
   *  removed from the scene or fully reset. */
  releaseAll(role: string): void {
    const owned = this.byRole.get(role);
    if (!owned) return;
    for (const k of owned) {
      if (this.byCell.get(k) === role) this.byCell.delete(k);
    }
    owned.clear();
  }

  /** True if `(c,r)` is reserved by any role other than `excludeRole`.
   *  Pass `undefined` to ignore ownership and ask "is anyone here?". */
  isOccupied(c: number, r: number, excludeRole?: string): boolean {
    const owner = this.byCell.get(this.key(c, r));
    if (!owner) return false;
    return owner !== excludeRole;
  }

  /** Who currently holds `(c,r)`, if anyone. */
  ownerOf(c: number, r: number): string | null {
    return this.byCell.get(this.key(c, r)) ?? null;
  }
}

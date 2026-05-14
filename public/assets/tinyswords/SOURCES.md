# Tiny Swords asset provenance

Track where each subtree came from so we can audit / replace later.

## units/{black,blue,purple,red,yellow}/, buildings/, terrain/, effects/, ui/, resources/

Pixel Frog **Tiny Swords (Pro)** pack — purchased copy at workspace root
`Tiny_Swords/`. Pre-sliced into per-animation PNGs.

License: Pixel Frog standard — commercial use OK, redistribution of raw files
forbidden. Stays in this private repo only.

## units/goblins/ and buildings/goblins/

Sourced 2026-05-14 from third-party Unity project
`https://github.com/Hdisa/Tiny-Swords` (master branch), path
`Assets/Tiny Swords/Factions/Goblins/`. Raw spritesheets, not yet sliced.

Files:
- `units/goblins/{blue,purple,red,yellow}/{barrel,tnt,torch}.png` — 12 troop
  spritesheets (1024x192 TNT, 768x768 Barrel, 1344x960 Torch)
- `units/goblins/dynamite.png` — TNT projectile
- `buildings/goblins/{house,house_destroyed}.png`
- `buildings/goblins/tower_{blue,purple,red,yellow,destroyed,in_construction}.png`

**License caveat:** the Hdisa repo has no LICENSE file (default = all rights
reserved) and the underlying art is Pixel Frog's copyrighted Tiny Swords
free-tier pack. Installed at user direction with that risk acknowledged.
Replace with assets from a purchased copy of the standard Tiny Swords pack
when convenient — same files, clean license.

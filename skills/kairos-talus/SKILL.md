---
name: kairos-talus
description: Load 16-bit Talus 4.1 heightfields (+ river masks) OR build procedural heightfields using pure `kairos/sim` (`decodeHeights16`, `makeHeightfield`, `sampleHeight`) and render/edit them in `kairos/three` (`makeHeightfieldMesh` with caller Material & `updateRegion`).
---

# Kairos × Talus 4.1 & Procedural Terrain (`makeHeightfield` + `makeHeightfieldMesh`)

Kairos Engine provides pure, vendor-free heightfield primitives (`decodeHeights16`, `makeHeightfield`, `sampleHeight` in `kairos/sim` and `makeHeightfieldMesh` in `kairos/three`) with **zero hardcoded biome palette or water shader** — games bring their own TSL/PBR `Material`!

## Entrypoint Map
- `kairos/sim`: `decodeHeights16`, `makeHeightfield`, `sampleHeight` — deterministic triangle-exact height queries (`0` Three.js, `Bun === Node`).
- `kairos/three`: `makeHeightfieldMesh` — chunked seamless mesh using caller's `Material`, `Float32` `heightMap` `DataTexture`, and incremental `updateRegion(x0, z0, x1, z1)`.

## Recipe 1 — Importing a Talus 4.1 16-bit Heightmap (+ Rivers)
1. Generate terrain offline with Talus 4.1 (`nullscape.cli`) exporting 16-bit RAW (`heightmap.r16`, little-endian `uint16`) and metadata JSON (`shape: [rows, cols]`, `cell_size_m`, `max_height_m`, `sea_level`, optional `heightmap_rivers.json`).
2. Compute height bounds using Talus's elevation formula (`minHeight = -sea_level * max_height_m`, `maxHeight = (1 - sea_level) * max_height_m`) and decode with `decodeHeights16(rawBytes, minHeight, maxHeight, true)`.
3. Build `makeHeightfield(heights, { cols, rows, cellSize })` for deterministic `sampleHeight(hf, x, z)` in `sim/` AND pass `hf` + your game's TSL biome/river `MeshStandardNodeMaterial` to `makeHeightfieldMesh(hf, { material })` in `client/`!
4. Pin VFX trails to the terrain via `groundAt: (x, z) => sampleHeight(hf, x, z)` in `vfx.stepTrails(...)`.

## Recipe 2 — Procedural & Runtime-Editable Terrain (`updateRegion`)
Generate any height grid deterministically in `Float32Array`, build `makeHeightfield` + `makeHeightfieldMesh`, and mutate craters/roads/terraforming in place via `mesh.updateRegion(x0, z0, x1, z1)` (recomputes ONLY affected chunks + boundary normals + `heightMap`!).

## Executable Talus 16-bit Decode + Procedural Terrain & `updateRegion` Example
```ts
import { MeshStandardMaterial } from "three/webgpu";
import { decodeHeights16, makeHeightfield, sampleHeight } from "kairos/sim";
import { makeHeightfieldMesh } from "kairos/three";

export function verifyTerrainRecipes(): void {
  // 1. Decode 16-bit little-endian heightmap (e.g. Talus 4.1 .r16 export)
  const cols = 17;
  const rows = 17;
  const raw16 = new Uint8Array(cols * rows * 2);
  const dv = new DataView(raw16.buffer);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const u16 = Math.round(((Math.sin(c * 0.4) * Math.cos(r * 0.4) + 1) * 0.5) * 65535);
      dv.setUint16((r * cols + c) * 2, u16, true);
    }
  }
  const heights = decodeHeights16(raw16, -10, 40, true);
  const hf = makeHeightfield(heights, { cols, rows, cellSize: 2, originX: -16, originZ: -16 });

  const hMid = sampleHeight(hf, 0, 0);
  if (!Number.isFinite(hMid)) throw new Error("Expected finite sampled height");

  // 2. Render with caller-owned Material & sculpt a local region without full rebuild
  const mat = new MeshStandardMaterial({ color: 0x5c7a4e, roughness: 0.9 });
  const mesh = makeHeightfieldMesh(hf, { material: mat, chunkCells: 8 });

  hf.heights[8 * cols + 8] = 25;
  const touched = mesh.updateRegion(-2, -2, 2, 2);
  if (touched < 1) throw new Error("Expected at least 1 chunk refreshed");

  mesh.dispose();
  mat.dispose();
}
```

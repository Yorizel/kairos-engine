---
name: kairos-model
description: Author procedural 3D models declaratively inside Kairos Engine with buildModel (bevel boxes, lathe, extrude, 3D tubes, winding-safe mirror:"x", procedural PBR variation, sockets), preview via kairos preview, and audit with kairos doctor.
---

# Kairos Model (`kairos/client/model`)

Build rich, silhouette-first 3D models directly in TypeScript with **zero external PNGs** and **1 draw call per surface** (`mergeGeometries` automatic per surface).

## Subpath Map
- `kairos/client/model`: `buildModel`, `buildPartGeometries`, `buildSurfaceMaterial`

## Core Rules
- **7 rich shapes:** `box` (with real `bevel`), `cylinder`, `cone`, `capsule`, `lathe` (2D profile, auto-fixes inverted winding), `extrude` (2D polygon with `bevelOffset = -bevel`), `tube` (3D spline curve).
- **Winding-safe `mirror: "x"`:** mirrors positions, normals, and flips triangle winding (`det = +1`) — never uses negative scale!
- **Never flat plastic:** add `variation: { amount: 0.14..0.28, scale: 1.5..4, seed }` on `SurfaceSpec` for box-projected procedural PBR colour + roughness micro-grain (shared 128px `DataTexture`).
- **Model in real metres:** pass `ground: true` to align `minY = 0` and declare named `sockets` (`hand_r`, `mount`, `tip`).
- **Visual loop (ABSOLUTE CHROME BAN):** never open Chrome/Playwright — run `kairos preview <file.ts> --out preview.png` (4 views + height ruler + 64px silhouette) → `kairos doctor <file.ts>` (T480 budget check).

```ts
import { buildModel, type ModelSpec } from "kairos/client/model";

export const LANTERN_POST_SPEC: ModelSpec = {
  surfaces: {
    base: { color: 0x5c626d, roughness: 0.82, metalness: 0.1, variation: { amount: 0.22, scale: 2.5, seed: 3 } },
    trim: { color: 0x9aa4b2, roughness: 0.35, metalness: 0.85, variation: { amount: 0.12, scale: 3.0, seed: 7 } },
    core: { color: 0xffd28a, roughness: 0.2, emissive: 0xffa040, emissiveIntensity: 2.4 },
  },
  parts: [
    { shape: "lathe", surface: "base", profile: [[0.35, 0], [0.28, 0.2], [0.16, 0.45], [0.12, 1.8], [0.22, 2.0]] },
    { shape: "extrude", surface: "trim", points: [[-0.25, 0], [0.25, 0], [0.16, 0.18], [-0.16, 0.18]], depth: 0.28, bevel: 0.02, at: [0, 2.08, 0] },
    { shape: "box", surface: "trim", size: [0.06, 0.35, 0.06], bevel: 0.01, at: [0.18, 2.25, 0], mirror: "x" },
    { shape: "capsule", surface: "core", radius: 0.11, length: 0.22, at: [0, 2.25, 0] },
    { shape: "tube", surface: "trim", path: [[0.14, 1.9, 0], [0.34, 2.15, 0], [0.2, 2.42, 0]], radius: 0.025, mirror: "x" },
  ],
  sockets: { flame: [0, 2.25, 0] },
  ground: true,
};

export function model() {
  return buildModel(LANTERN_POST_SPEC);
}
```

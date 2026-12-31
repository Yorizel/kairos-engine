---
name: kairos-2d
description: Build high-FPS 2D games in Kairos Engine over PixiJS v8 (createKairos2dRenderer, makeStage2d with isRenderGroup parallax/flash/BitmapText floaters, makeCamera2d, makeVfx2d ParticleContainer + ribbons, makeTilemap2d single-quad GPU tilemap) with zero Three.js dependency.
---

# Kairos 2D Backend (PixiJS v8 + SoA ECS)

Build crisp 2D games over **PixiJS v8** (`pixi.js` as optional `peerDependency` — **0 bytes of Three.js** loaded!) sharing the exact same deterministic `kairos/sim/*`, `kairos/client/input`, `kairos/client/sound`, `kairos/client/fx-clock`, and `effect/ui` HUDs.

## Subpath Map
- `kairos/client-2d/renderer`: `createKairos2dRenderer`, `createDrsController`, `createFixedLoop`
- `kairos/client-2d/stage`: `makeStage2d`, `makeCamera2d`, `makeRgbaTexture2d`
- `kairos/client-2d/vfx`: `makeVfx2d`
- `kairos/client-2d/tilemap`: `makeTilemap2d`
- `kairos/client/cues`: `makeCuePresenter`, `defineEventCue` (Three-free!)
- `kairos/testing/scene-2d`: `auditScene2d` (GPU-free 2D audit used by `kairos doctor`)

## Core Architecture & T480 Rules
- **Renderer (`createKairos2dRenderer`):** uses `preference: ["webgpu", "webgl"]` (never falls back silently to Canvas2D), `maxPixelRatio: 1.5`, injectable-clock DRS (with 60 Hz VSync plateau probing), and `pixelArt: true` (`nearest` scaleMode + `roundPixels: true`). Under strict CSP, import `"pixi.js/unsafe-eval"`.
- **Stage (`makeStage2d` + `makeCamera2d`):**
  - World + parallax layers are `Container({ isRenderGroup: true })` (1 GPU matrix per camera move).
  - Map ECS `Transform` via `plane: "xz"` (top-down) or `plane: "xy"` (side view, Y-up to screen `-Y`).
  - Use pooled silhouette overlay `stage.flash(ent)` (zero per-sprite filters) and pooled `BitmapText` `stage.floater(x, y, text)` (preinstalled `BitmapFont`, zero per-frame canvas allocs).
  - Cull coarse chunks via `cullArea` + `stage.cull(view)` rather than toggling individual sprites.
- **VFX (`makeVfx2d`):** batches flat `Particle` arrays in `ParticleContainer` (`1` draw call per texture source + blend) plus 2D `ribbon` trails; call `vfx.warm(renderer)` at startup to pre-size GPU buffers.
- **Tilemaps (`makeTilemap2d`):** 1-quad GPU tilemap (`rgba8unorm` + `no-premultiply-alpha` index texture, half-texel UV clamp for zero seams at any zoom, coalesced `set()` + `flush()` dirty span upload); call `tilemap.attach(renderer)` once after renderer init.
- **ZERO UI SLOP & ABSOLUTE CHROME BAN:** forge cohesive diegetic 2D HUDs in `effect/ui` with crisp custom inline SVGs — no SaaS cards or emoji icons. **NEVER open Chrome/Playwright/Puppeteer** for 2D screenshots, video, Hill-Climb, or benchmarks: run `kairos preview <file.ts>` (`view2d()` export), `kairos shot --entry <shot.ts> --out film.mp4` (`{ canvas, adapter, device, saveFrame }` with optional SVG/PNG HUD overlay), and `kairos bench <bench.ts>` natively on Dawn!

```ts
import { BufferImageSource, Container, Texture } from "pixi.js";
import { makeCamera2d, makeStage2d } from "kairos/client-2d/stage";
import { makeTilemap2d } from "kairos/client-2d/tilemap";
import { makeVfx2d } from "kairos/client-2d/vfx";
import { Transform, Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";

export function verify2dHeadless(): void {
  const world = makeWorld({ plugins: [Plugin.make({ id: "demo2d", components: [Transform, Visual] })] });
  const actor = world.spawn();
  world.attach(actor, Transform);
  world.attach(actor, Visual);
  const s = world.slotOf(actor);
  if (s !== undefined) {
    world.write(Transform.fields.x).set(s, 3);
    world.write(Transform.fields.z).set(s, 2);
    world.write(Visual.fields.asset).set(s, 1);
  }

  const root = new Container();
  const stage = makeStage2d({
    root,
    plane: "xz",
    pixelsPerMeter: 32,
    layers: [{ id: "bg", parallax: 0.4 }, { id: "world", parallax: 1 }],
    assets: [{ id: "runner", texture: Texture.WHITE, flashTexture: Texture.WHITE }],
  });
  stage.bind(world);
  stage.project(1);

  const cam = makeCamera2d({ deadzone: [32, 24], lookAhead: 0.25, zoom: [0.5, 2] });
  const pose = cam.step({ x: 96, y: 64 }, [1280, 720], 0.016);
  stage.applyCamera(pose, [1280, 720]);
  stage.flash(actor, { color: 0xffffff, durationSec: 0.08 });
  stage.stepPresentation(0.04);

  const vfx = makeVfx2d({ parent: stage.worldLayer, textures: { spark: Texture.WHITE } });
  vfx.play([{ kind: "burst", tex: "spark", count: 12, speed: 120, size: [1, 0.2], color: 0xffcc66, life: 0.3 }], { x: 96, y: 64 });
  vfx.step(0.05);
  if (vfx.live !== 12) throw new RangeError("Expected 12 live 2D particles");

  const atlas = new BufferImageSource({ resource: new Uint8Array(64 * 64 * 4), width: 64, height: 64, format: "rgba8unorm" });
  const tiles = new Uint16Array(16);
  tiles[0] = 1;
  const tilemap = makeTilemap2d({ cols: 4, rows: 4, tileSize: 16, atlas, tiles });
  tilemap.set(2, 1, 2);
  if (!tilemap.flush()) throw new RangeError("Expected dirty tilemap flush");

  tilemap.dispose();
  vfx.dispose();
  stage.dispose();
  atlas.destroy();
}
```

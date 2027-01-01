---
name: kairos-2d
description: Build high-FPS 2D games in Kairos Engine over PixiJS v8 (`kairos/pixi`: `makeRenderer`, `makeStage` + `.cues`, `makeCamera` + `.cues`, `makeVfx` + `.cues`, `makeTilemap` 1-quad GPU tilemap, `makeRgbaTexture`) with full `makePresenter` parity and zero Three.js dependency.
---

# Kairos 2D — Official PixiJS v8 Backend (`kairos/pixi`)

## Entrypoint Map
- `kairos/pixi`: `makeRenderer`, `makeStage`, `makeCamera`, `makeVfx`, `makeTilemap`, `makeRgbaTexture` — WebGPU/WebGL PixiJS v8 2D client (`0` bytes of Three.js).
- `kairos/client`: `makePresenter`, `makeInput`, `makeFixedLoop`, `makeFxClock` — shared backend-agnostic client primitives.
- `kairos/testing/pixi`: `auditScene` — GPU-free 2D scene budget & transform audit.

## Performance & Parity Rules
- **RenderGroups & flat particles:** `makeStage` creates `isRenderGroup: true` parallax & world layers, pooled `BitmapText` floaters, pooled flash overlays, and `Culler`. `makeVfx` batches particles in flat `ParticleContainer`s.
- **1-quad GPU Tilemap:** `makeTilemap` renders an entire grid in 1 draw call (WGSL on WebGPU, GLSL on WebGL) with coalesced `flush()` dirty uploads.
- **Identical Presenter UX:** plug `{ ...stage.cues, ...vfx.cues, ...camera.cues }` directly into `makePresenter` from `kairos/client`!

## Headless 2D Stage, Camera, VFX, Tilemap & Presenter Verification
```ts
import { Container, Texture } from "pixi.js";
import { makePresenter } from "kairos/client";
import { Visual, definePlugin, makeWorld } from "kairos/sim";
import { makeCamera, makeRgbaTexture, makeStage, makeTilemap, makeVfx } from "kairos/pixi";
import { auditScene } from "kairos/testing/pixi";

export function verify2dHeadless(): void {
  const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
  const hero = world.spawn();
  world.attach(hero, Visual);
  const slot = world.slotOf(hero);
  if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);

  const root = new Container();
  const tex = makeRgbaTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, { scaleMode: "nearest" });
  const stage = makeStage({
    root,
    plane: "xz",
    pixelsPerMeter: 32,
    assets: [{ id: "hero", texture: tex }],
  });
  stage.bind(world);
  stage.project(1);

  const cam = makeCamera({ deadzone: [40, 30], zoom: [0.5, 2] });
  stage.applyCamera(cam.step({ x: 0, y: 0 }, [1280, 720], 1 / 60), [1280, 720]);

  const vfx = makeVfx({ parent: stage.worldLayer, textures: { spark: tex }, plane: "xz", pixelsPerMeter: 32 });
  const presenter = makePresenter({
    handlers: { ...stage.cues, ...vfx.cues, ...cam.cues },
    cues: {
      "fx.hit2d": [
        { kind: "flash", on: "source", color: 0xffffff, durationSec: 0.08 },
        { kind: "cameraShake", dirX: 1, dirY: 0, amplitude: 8 },
        { kind: "vfx", ops: [{ kind: "burst", tex: "spark", count: 8, speed: 60, size: [1, 0.2], color: 0xffcc55, life: 0.2 }] },
      ],
    },
  });
  world.cue("fx.hit2d", { source: hero });
  presenter.present(world.cues);
  vfx.step(1 / 60);

  const map = makeTilemap({ cols: 4, rows: 4, tileSize: 16, atlas: Texture.WHITE.source, tiles: new Uint16Array(16).fill(1) });
  map.set(1, 1, 2);
  map.flush();

  if (!auditScene(root).ok) throw new Error("2D scene audit failed");
  map.dispose();
  vfx.dispose();
  stage.dispose();
  tex.destroy(true);
}
```

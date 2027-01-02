---
name: kairos-2d
description: Build high-FPS 2D games in Kairos Engine over PixiJS v8 (`kairos/pixi`: `makeRenderer`, `makeStage` with declarative/lazy `SpriteSource`, GPU `warm()` & `.cues`, `makeCamera` + `.cues`, `makeVfx` + `.cues`, `makeTilemap` 1-quad GPU tilemap, `makeRgbaTexture`) with full `makePresenter` parity and zero Three.js dependency.
---

# Kairos 2D — Official PixiJS v8 Backend (`kairos/pixi`)

## Entrypoint Map
- `kairos/pixi`: `makeRenderer`, `makeStage`, `makeCamera`, `makeVfx`, `makeTilemap`, `makeRgbaTexture`, `type SpriteAsset`, `type SpriteSource` — WebGPU/WebGL PixiJS v8 2D client (`0` bytes of Three.js).
- `kairos/client`: `makePresenter`, `makeInput`, `makeFixedLoop`, `makeFxClock` — shared backend-agnostic client primitives.
- `kairos/testing/pixi`: `auditScene` — GPU-free 2D scene budget & transform audit.

## Performance & Parity Rules
- **Real `.webp` Art via Declarative `SpriteAsset` URLs (No Procedural Canvas Painting!):** in real 2D games, author sprites/cards/portraits/tilesets as real **`.webp` assets** (`nano-banana` or orthographic/isometric renders from **Blender 5.3.1**) and register them declaratively by `id → url` (`texture: "/assets/hero.webp"`) + `await stage.warm(renderer)`. Entities carry only `Visual.fields.asset` (1-based index). Reserve `() => Texture` / `makeRgbaTexture` for tiny runtime badges or headless unit tests — NEVER write thousands of lines of procedural `<canvas>` painting!
- **Declarative & Lazy `SpriteSource` Ownership:** `texture`, `frames`, and `flashTexture` accept `SpriteSource = Texture | string | (() => Texture)`. `Texture` and URL strings (`Assets.load` / custom `options.load`) are borrowed; `() => Texture` builders transfer ownership of the returned `Texture` & `TextureSource` to Stage (use `Texture.from(canvas, true)` to skip Pixi's global cache).
- **Zero-stutter `stage.warm(renderer?)` & clean `stage.dispose()`:** `await stage.warm(kr)` resolves all declarative assets and uploads unique `TextureSource`s via `renderer.renderer.texture.initSource(src)` (note: Pixi GC may evict textures unused for 60 s). `stage.dispose()` detaches sprites/filters before destroying Stage-owned textures and unloading borrowed URL sources with **zero `[BindGroup]` warnings**.
- **Thin-client mode without `World`:** drive `Stage2d` directly from `makeViewClient` snapshots using `stage.capture()` + `stage.projectActors(actors, alpha)` (`Stage2dActor`: `id`, `asset` index or string id, `x`/`y`/`z`, `yaw`, `frame`, `tint` preserved across hit-flashes, `scale`) and pass `CueEmission[]` directly to `presenter.present(cues)` — **zero `sim/world.ts` in the 2D client bundle!**
- **RenderGroups, flat particles & 1-quad GPU Tilemap:** `makeStage` uses `isRenderGroup: true` layers, pooled `BitmapText` floaters, pooled flash overlays, and `Culler`. `makeTilemap` draws an entire grid in 1 draw call; `{ ...stage.cues, ...vfx.cues, ...camera.cues }` plugs directly into `makePresenter`.

## Headless 2D Stage (Lazy Builder + `warm`), Camera, VFX, Tilemap & Presenter Verification
```ts
import { Container, Texture } from "pixi.js";
import { makePresenter } from "kairos/client";
import { Visual, definePlugin, entityId, makeWorld } from "kairos/sim";
import { makeCamera, makeRgbaTexture, makeStage, makeTilemap, makeVfx } from "kairos/pixi";
import { auditScene } from "kairos/testing/pixi";

export function verify2dHeadless(): void {
  const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
  const hero = world.spawn();
  world.attach(hero, Visual);
  const slot = world.slotOf(hero);
  if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);

  const root = new Container();
  const sparkTex = makeRgbaTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, { scaleMode: "nearest" });
  const stage = makeStage({
    root,
    plane: "xz",
    pixelsPerMeter: 32,
    assets: [{ id: "hero", texture: () => makeRgbaTexture(new Uint8Array([255, 200, 120, 255]), 1, 1, { scaleMode: "nearest" }) }],
  });
  stage.bind(world);
  stage.project(1);

  const cam = makeCamera({ deadzone: [40, 30], zoom: [0.5, 2] });
  stage.applyCamera(cam.step({ x: 0, y: 0 }, [1280, 720], 1 / 60), [1280, 720]);

  const vfx = makeVfx({ parent: stage.worldLayer, textures: { spark: sparkTex }, plane: "xz", pixelsPerMeter: 32 });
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
  stage.projectActors([{ id: entityId(99), asset: "hero", x: 1, y: 0, z: 2, tint: 0xaaccff }], 1);
  if (stage.size !== 1) throw new Error("Expected 1 projected 2D actor");
  map.dispose();
  vfx.dispose();
  stage.dispose();
  sparkTex.destroy(true);
}
```

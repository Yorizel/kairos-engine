---
name: kairos-client
description: Build a 3D WebGPU client and `effect/ui` HUD with `kairos/client` (`makeInput` with `repeat`, `makeFixedLoop`, `makeFxClock`, `makeHudSurface`, `makePresenter`, `SendIntent`) and `kairos/three` (`makeRenderer`, `makeStage` + `VisualAsset.instances`, `makeInstances`, `makeCamera`/`syncCamera`, `makeLightRig`, `makeVfx`, `makeTwoBoneIk`, `makeInertializer`).
---

# Kairos Client — 3D WebGPU (`kairos/client` + `kairos/three`)

## Entrypoint Map
- `kairos/client`: `makeInput`, `intersectHorizontalPlane`, `makeFixedLoop`, `makeResolutionScaler`, `makeFxClock`, `makeHudSurface`, `makePresenter`, `defineEventCue`, `SendIntent`, `sendIntentLayer` — backend-agnostic client primitives (`0` Three.js, `0` PixiJS).
- `kairos/three`: `makeRenderer`, `makeStage`, `makeInstances`, `makeCamera`, `syncCamera`, `makeLightRig`, `makeVfx`, `makeHeightfieldMesh`, `makeVolumeOverlay`, `instanceStatic`, `makeTwoBoneIk`, `makeInertializer` — WebGPU Three.js 3D projector (`0` PixiJS).

## Rules
1. **Zero Synthetic TS 3D Art — Blender `.glb` + ECS Catalog Only:** NEVER build characters, props, environments, weapons, or VFX geometry with Three.js primitives in TypeScript! Author all 3D models/rigs/PBR textures in **Blender 5.3.1** (`kairos-blender`) and declare `assets: [{ id, url: "/assets/....glb", instances? }]` in `makeStage` (`builders` in the headless snippet below exists ONLY because the skill test runs without `.glb` files on disk — NEVER in real game art!).
2. **Read-only World on client (`kairos/no-client-world-write`):** the client (`src/client/**`, `src/client-2d/**`, `src/screen(s)/**`, plus configurable `clientFiles`) reads `World` (`read`, `get`, `query`, `stats.get`, `tags.has`, `events`) and sends player actions exclusively via `makeInput` / `SendIntent`. Visual-only ECS systems inside `defineSystem`/`defineRoutine`/`ViewFor` are cleanly exempted on their `SystemView` parameter while direct `World` writes remain blocked everywhere. For true thin-client bundles (**zero `World` in client bundle**), drive `makeStage` via `stage.projectActors(actors, alpha, dtOf)` (supports `VisualAsset.instances`, `clip`, `attach`, `tint`, and `capture()` interpolation) and `makePresenter.present(cues)` with `ReadonlyArray<CueEmission>`!
3. **Extensible `makePresenter`:** spread subsystem `.cues` handlers (`{ ...stage.cues, ...vfx.cues, ...sound.cues, ...camera.cues, ...fxClock.cues, custom }`) into `makePresenter` and call `presenter.present(world.cues)` + `presenter.presentEvents(world)` **once per fixed sim step**.
4. **GPU Crowd Instancing:** set `VisualAsset.instances: N` on horde/prop `.glb` assets in `makeStage` (or use `makeInstances` directly) to render up to `N` skinned animated entities in 1 draw call via GPU `RGBA32F` pose textures.
5. **Deterministic held-key repeat:** configure `repeat: { afterTicks, everyTicks }` on `DiscreteBinding` / `GamepadButtonBinding` and call `input.sample(world.clock.tick, camera.inputBasis)` every sim tick (never OS `ev.repeat`).

## Headless 3D Presenter, Input Repeat, Crowd Instancing & IK Example
```ts
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D, PerspectiveCamera, Scene, Vector3 } from "three/webgpu";
import { SendIntent, makeFxClock, makeInput, makePresenter, sendIntentLayer, type CueContext } from "kairos/client";
import { Transform, Visual, controllerId, definePlugin, makeWorld, type EntityId, type World } from "kairos/sim";
import { makeSoundBank } from "kairos/sound";
import { makeCamera, makeInertializer, makeLightRig, makeStage, makeTwoBoneIk, makeVfx, syncCamera } from "kairos/three";

export function verifyClient3d(): void {
  const world = makeWorld({ seed: 1, plugins: [definePlugin({ id: "vis", components: [Visual] })] });
  const hero = world.spawn();
  world.attach(hero, Visual);
  const slot = world.slotOf(hero);
  if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);

  const scene = new Scene();
  const rig = makeLightRig(scene, { env: true });
  const vfx = makeVfx({ scene });
  const fxClock = makeFxClock();
  const sound = makeSoundBank({ ping: { layers: [{ osc: { wave: "sine", freqFrom: 440 }, duration: 0.08, gain: 0.3 }] } });
  const camera = makeCamera({ position: { x: 0, y: 4, z: 6 }, target: { x: 0, y: 1, z: 0 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 });

  // Headless disk-free stub ONLY — real games load Blender `.glb` files via `assets: [{ id: "crowd", url: "/assets/crowd.glb", instances: 32 }]`!
  const stage = makeStage({
    scene,
    assets: [{ id: "crowd", instances: 32 }],
    builders: { crowd: () => new Mesh(new BoxGeometry(0.6, 1.4, 0.6), new MeshStandardMaterial({ color: 0x6688aa })) },
  });
  stage.bind(world);
  stage.project(1, () => 1 / 60);
  stage.projectActors([{ id: hero, asset: "crowd", x: 0, y: 0, z: 0, yaw: 0, tint: 0x88ccff }], 1, 1 / 60);

  let customHits = 0;
  const presenter = makePresenter({
    handlers: {
      ...stage.cues,
      ...vfx.cues,
      ...sound.cues,
      ...camera.cues,
      ...fxClock.cues,
      custom: (_spec: { readonly tag: string }, ctx: CueContext) => { if (ctx.focused) customHits += 1; },
    },
    cues: {
      "fx.ping": [
        { kind: "flash", on: "source", color: 0xffffff, intensity: 1.5 },
        { kind: "sound", id: "ping" },
        { kind: "custom", tag: "ok" },
      ],
    },
  });

  world.cue("fx.ping", { source: hero });
  presenter.present(world.cues);
  if (customHits !== 1) throw new Error("Expected custom cue handler to fire");

  const input = makeInput({
    controller: controllerId(1),
    discrete: [{ code: "KeyJ", actions: ["step"], repeat: { afterTicks: 2, everyTicks: 2 } }],
  });
  input.setKey("KeyJ", true, world.clock.tick);
  const hudLayer = sendIntentLayer(input, () => world.clock.tick);
  const cmd = SendIntent.make({ actionId: "step" });
  if (Object.keys(hudLayer).length === 0 || Object.keys(cmd).length === 0) throw new Error("Expected SendIntent");

  const threeCam = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
  syncCamera(camera.step({ position: { x: 0, y: 4, z: 6 }, target: { x: 0, y: 1, z: 0 }, up: { x: 0, y: 1, z: 0 }, fovDeg: 50 }, 1 / 60), threeCam);

  const upper = new Object3D();
  const lower = new Object3D();
  const tip = new Object3D();
  lower.position.set(0, -1, 0);
  tip.position.set(0, -1, 0);
  upper.add(lower);
  lower.add(tip);
  const ik = makeTwoBoneIk(upper, lower, tip);
  ik.solve(new Vector3(0.5, -1.2, 0.5), new Vector3(0, -1, 1));
  ik.release();
  makeInertializer(20).step(new Vector3(1, 0, 0), "a", 1 / 60);

  stage.dispose();
  vfx.dispose();
  rig.dispose();
  sound.dispose();
}

export function readEntityX(world: World, entity: EntityId): number {
  return world.get(entity, Transform.fields.x);
}
```

---
name: kairos-client
description: Build a Kairos Engine WebGPU 3D client and HUD using three/webgpu, makeStage, makeVfx, makeCameraStack, makeInputRouter, createKairosRenderer, createFixedLoop, and effect/ui SendIntent. Use when authoring rendering, 3D visuals, VFX, camera, input bindings, or UI/HUD code for a Kairos game.
---

# Kairos Client (WebGPU + Stage + VFX + Input + `effect/ui`)

All client modules live under `kairos/client/*` and import `three/webgpu` (`peerDependency`) directly — **zero `adapters/`**, **zero geometry/material recreation per frame**, **zero custom UI framework** (`effect/ui` directly). **ABSOLUTE CHROME BAN:** never launch Chrome, Playwright, or Puppeteer for testing, Hill-Climb, screenshots, video, or benchmarks — use `kairos preview`, `kairos shot` (with optional SVG/PNG HUD overlays), `kairos doctor`, and `kairos bench`.

## Subpath Map
- `kairos/client/renderer`: `createKairosRenderer`, `createFixedLoop`
- `kairos/client/light`: `makeLightRig`
- `kairos/client/sound`: `makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `mixSoundTrackPcm`, `renderSoundPcm`, `encodeWav`
- `kairos/client/scene`: `makeStage`, `makeCuePresenter`, `defineEventCue`, `makeVolumeOverlay`, `instanceStatic`, `makeInstancePool`
- `kairos/client/cues`: `makeCuePresenter`, `defineEventCue` — Three-free cue & event presenter
- `kairos/client/model`: `buildModel`, `buildPartGeometries`, `buildSurfaceMaterial`
- `kairos/client/anim`: `defineRig`, `defineClip`, `defineAnimGraph`
- `kairos/client/vfx`: `makeVfx`
- `kairos/client/camera`: `makeCameraStack`, `syncThreeCamera`
- `kairos/client/input`: `makeInputRouter`, `intersectHorizontalPlane`
- `kairos/client/fx-clock`: `makeFxClock`
- `kairos/client/ui`: `SendIntent`, `sendIntentLayer`

## Renderer, Fixed Loop, Stage, VFX, Camera & Input

- **`createKairosRenderer`**: WebGPU-first with WebGL2 fallback, shadows + ACES Filmic tone mapping on by default, optional native r188 `bloom: true | { strength, radius, threshold }`, and post-bloom `compose(frame)`.
- **`makeStage`**: projects ECS `Visual` + `Transform` + `Attached` (+ optional `origin` floating origin) into Three.js with shadow defaults and a fixed PointLight pool (default 2 for T480 budget). Use `stage.model(entity)` to inspect the built/loaded model directly inside the entity pivot.
  - Share builder geometry/materials safely via `resource.userData.shared = true` or multi-instance sharing — `makeStage` disposes only single-entity owned resources.
  - For `url` + embedded or external `clips` assets, `clipOf(world, entity)` may return `"idle"`, `{ clip: "fall", loop: false, play?, atSec?, fade?, lower? }` (with `upperBone` split-body support), or `undefined` (hold). Pass `(e) => fxClock.entityDt(e)` as the second argument to `stage.project(alpha, dtOf)` so `AnimationMixer` advances each frame.
- **`makeVfx`**: 3 ops (`burst` | `mesh` | `light`) + `stepTrails`. Supports `blend: "additive" | "normal"` (pooled by `(geo, tex, blend)`), HDR `intensity > 1.0`, and `yOffset`.
- **`makeVolumeOverlay`**: cached geometry with `setPose`, `setOpacity`, and `setVisible(id, boolean)` (toggles visibility without disposing).
- **`makeInputRouter`**: 1D/2D `AxisBinding` (`space: "basis" | "raw"`), `DiscreteBinding` (`actions` priority fallback + `bufferTicks`), `pointerLock`, `consumeLook()`, `consumeWheel()`, canvas-scoped `attachWindow(window, getTick, canvas)`.

```ts
import { AnimationClip, BoxGeometry, Group, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { makeCameraStack, syncThreeCamera, type CameraPose } from "kairos/client/camera";
import { makeFxClock } from "kairos/client/fx-clock";
import { makeInputRouter } from "kairos/client/input";
import { makeLightRig } from "kairos/client/light";
import { createFixedLoop, createKairosRenderer } from "kairos/client/renderer";
import { makeCuePresenter, makeStage, makeVolumeOverlay, type LoadedModel } from "kairos/client/scene";
import { makeVfx, type VfxOp } from "kairos/client/vfx";
import { controllerId } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { Transform, Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld } from "kairos/sim/world";

const DASH_VFX: ReadonlyArray<VfxOp> = [
  { kind: "burst", count: 10, speed: 5, size: [0.3, 0.05], color: 0xffaa44, blend: "normal", intensity: 2.0, yOffset: 0.5, life: 0.35 },
  { kind: "mesh", geo: "ring", radius: 1.4, grow: [0.2, 1.0], color: 0x66ccff, blend: "additive", intensity: 1.6, yOffset: 0.05, life: 0.25 },
  { kind: "light", color: 0xffaa44, intensity: 4, range: 8, yOffset: 0.8, life: 0.2 },
];

const BASE_POSE: CameraPose = {
  position: { x: 0, y: 10, z: 12 },
  target: { x: 0, y: 0, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  fovDeg: 60,
};

const DemoMove = System.define({
  id: "client.demo_move",
  phase: 10,
  owns: [Transform.fields.x, Transform.fields.z],
  reads: [],
  run(w) {
    const x = w.write(Transform.fields.x);
    const z = w.write(Transform.fields.z);
    for (let i = 0; i < w.tickIntents.count; i += 1) {
      const env = w.tickIntents.at(i);
      if (env.intent.kind !== "analog") continue;
      const ent = w.intents.possession.entityOf(env.controller);
      if (ent === 0) continue;
      const slot = w.slotOf(ent);
      if (slot === undefined) continue;
      x.set(slot, x.get(slot) + env.intent.x * 6 * w.clock.fixedDt);
      z.set(slot, z.get(slot) + env.intent.y * 6 * w.clock.fixedDt);
    }
  },
});

const DemoDash = defineAction({
  id: "dash",
  duration: 6,
  gate: { none: ["locked"] },
  effects: [
    { op: "tag", target: "source", tag: "locked", ticks: 10 },
    { op: "cue", cueId: "dash.burst" },
  ],
  windows: [{ key: "active", fromTick: 0, toTick: 3 }],
});

const stubLoad = async (): Promise<LoadedModel> => ({
  scene: new Group(),
  animations: [new AnimationClip("idle", 1, []), new AnimationClip("fall", 0.5, [])],
});

export async function mountClient(container: HTMLElement): Promise<() => Promise<void>> {
  const world = makeWorld({
    plugins: [
      Plugin.make({
        id: "client.demo",
        tags: ["locked", "fallen"],
        actions: [DemoDash],
        components: [Visual],
        systems: [DemoMove],
      }),
    ],
  });
  const player = world.spawn();
  world.attach(player, Visual);
  const slot = world.slotOf(player);
  if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);

  const renderer = await createKairosRenderer({
    container,
    bloom: { strength: 0.4, radius: 0.35, threshold: 0.85 },
  });
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 200);
  const lightRig = makeLightRig(scene, {
    sun: { azimuth: 0.7, elevation: 0.9, color: 0xfff3de, intensity: 2.4 },
    sky: 0x9ec5ff,
    ground: 0x4b4238,
    fog: { color: 0x9ec5ff, near: 35, far: 140 },
  });

  // Shared geometry/material: mark `userData.shared = true`
  const sharedGeo = new BoxGeometry(1, 2, 1);
  sharedGeo.userData.shared = true;
  const sharedMat = new MeshStandardMaterial({ color: 0x4488ff });
  sharedMat.userData.shared = true;

  const stage = makeStage({
    scene,
    assets: [
      { id: "runner" },
      // GLB assets with `clips` are driven by `clipOf` + `stage.project(alpha, dtOf)`
      { id: "hero", url: "/hero.glb", clips: { idle: "/hero_idle.glb", fall: "/hero_fall.glb" } },
    ],
    builders: { runner: () => new Mesh(sharedGeo, sharedMat) },
    load: stubLoad,
    clipOf: (w, ent) => (w.tags.has(ent, "fallen") ? { clip: "fall", loop: false } : "idle"),
  });
  stage.bind(world);

  const vfx = makeVfx({ scene });
  const fxClock = makeFxClock();
  const camStack = makeCameraStack(BASE_POSE);
  const overlay = makeVolumeOverlay(scene);
  overlay.show({
    id: "zone",
    shape: { shape: "cylinder", radius: 2, halfHeight: 0.05 },
    pose: { x: 0, y: 0.05, z: 0, yaw: 0 },
    style: { color: 0x33ddff, opacity: 0.4 },
  });
  overlay.setVisible("zone", false);

  const cues = makeCuePresenter(
    { "dash.burst": [{ kind: "vfx", ops: DASH_VFX }] },
    { vfx, camera: camStack, stage, fxClock },
  );

  const ctrl = controllerId(1);
  world.possess(ctrl, player);
  const router = makeInputRouter({
    controller: ctrl,
    discrete: [{ code: "Space", actions: ["dash"], bufferTicks: 4 }],
    axes: [{ axisId: "move", posX: "KeyD", negX: "KeyA", posY: "KeyW", negY: "KeyS", space: "basis", normalize: true }],
  });
  const detachWindow = router.attachWindow(window, () => world.clock.tick, renderer.canvas);

  const loop = createFixedLoop({
    fixedDt: world.clock.fixedDt,
    capture: () => { stage.capture(); },
    step: () => {
      router.sampleAxes(world.clock.tick, camStack.inputBasis);
      router.drain((env) => { world.intents.push(env); });
      world.step();
      cues.present(world.cues);
    },
    render: (alpha, frameDtSec) => {
      fxClock.advance(frameDtSec);
      const pose = camStack.step(BASE_POSE, frameDtSec);
      syncThreeCamera(pose, camera);
      stage.project(alpha, (e) => fxClock.entityDt(e));
      stage.stepPresentation(fxClock);
      vfx.step(frameDtSec, camera);
      renderer.render(scene, camera);
    },
  });
  loop.start();

  return async () => {
    loop.stop();
    detachWindow();
    overlay.dispose();
    vfx.dispose();
    stage.dispose();
    lightRig.dispose();
    sharedGeo.dispose();
    sharedMat.dispose();
    await renderer.dispose();
  };
}
```

## HUD & Menus (`effect/ui` + `SendIntent`)

Use `effect/ui` (`Html.component` + `UiAtom.share`) with `SendIntent` and `sendIntentLayer(router, () => world.clock.tick)` so HUD buttons dispatch straight into `InputRouter` and remain 100% headlessly testable without a browser:

```ts
import { Layer, Schema } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { UiAtom, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { InputRouter } from "kairos/client/input";
import { SendIntent, sendIntentLayer } from "kairos/client/ui";
import type { EntityId } from "kairos/protocol/ids";
import type { World } from "kairos/sim/world";

const HudStateSchema = Schema.Struct({
  active: Schema.String,
  lockTicks: Schema.Finite,
});

const HudMsg = UiSchema.TaggedEnum({
  Trigger: { actionId: Schema.String },
});

export function makeHud(world: World, player: EntityId, router: InputRouter) {
  const read = () => ({
    active: world.actions.activeAction(player) ?? "",
    lockTicks: world.tags.ticksLeft(player, "locked"),
  });
  const atom = Atom.make(read()).pipe(Atom.keepAlive);
  const HudState = UiAtom.share(atom, { name: "HudState", schema: HudStateSchema });

  const component = Html.component({
    name: "Hud",
    model: Schema.Null,
    message: HudMsg,
    reads: { hud: HudState },
  }).make({
    init: () => null,
    update: {
      Trigger: ($, { actionId }) => $.run(SendIntent.make({ actionId, bufferTicks: 3 })),
    },
    view: (h) =>
      h.div(
        h.span.attr("role", "status").children(`lock:${String(h.reads.hud.lockTicks)}`),
        h.button.on("click", HudMsg.Trigger({ actionId: "dash" })).children("Dash"),
      ),
  });

  const registry = AtomRegistry.make();
  const layer = Layer.mergeAll(
    Layer.succeed(AtomRegistry.AtomRegistry, registry),
    sendIntentLayer(router, () => world.clock.tick),
  );
  const sync = (): void => { registry.set(atom, read()); };

  return { component, layer, sync };
}
```

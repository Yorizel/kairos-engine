---
name: kairos-testing
description: Write 100% headless deterministic tests with `kairos/testing` (`runScenario`, `shuffleSchedule`, `proveScheduleInvariance`, `checkInvariants`, `assertFiniteWorld`, `assertSaveRoundTrip`, `profileSystems`, `makeTestWorld`, `runMatrix`, `makeBot`, `measureCameraJerk`), `kairos/testing/three` (`auditScene`, `measureClipJoints`), and `kairos/testing/pixi` (`auditScene`). Zero Chrome, zero Playwright, zero mocks.
---

# Kairos Testing — Pro Headless Verification Toolkit

## Entrypoint Map
- `kairos/testing`: `runScenario`, `shuffleSchedule`, `proveScheduleInvariance`, `checkInvariants`, `assertFiniteWorld`, `assertSaveRoundTrip`, `profileSystems`, `makeTestWorld`, `runMatrix`, `makeBot`, `stepBots`, `measureCameraJerk`, `measurePoseJump` — `0` Three.js, `0` PixiJS.
- `kairos/testing/three`: `auditScene`, `measureClipJoints` — GPU-free Three.js scene & clip audits (`0` Chrome).
- `kairos/testing/pixi`: `auditScene` — GPU-free PixiJS v8 2D scene audits (`0` Chrome, `0` Three.js).

## Standard Verification Suite
1. **Bit-exact save/restore (`assertSaveRoundTrip`):** proves `run(N) === run(N/2) → JSON save/parse → restore() → run(N/2)`.
2. **Schedule invariance (`shuffleSchedule` + `proveScheduleInvariance`):** permutes systems inside parallel `schedule` groups `[A, B]` and asserts identical `StateHash`.
3. **Finite SoA columns (`assertFiniteWorld`):** scans every numeric and stat column across live slots for `NaN`/`Infinity`.
4. **Per-system CPU profiler (`profileSystems`):** reports `p50Ms / p95Ms / maxMs / totalMs` sorted slowest-first (ECS `query()` & `single()` use structural caching automatically).
5. **Balance & seed sweeps (`runMatrix`):** executes N data cases headlessly and aggregates `passRate` + `min / p50 / p95 / max` (throws `RangeError` on `undefined` cases or non-finite metrics).

## Headless Simulation & Scene Audit Example
```ts
import { Container, Sprite, Texture } from "pixi.js";
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { Col, Transform, controllerId, defineComponent, definePlugin, defineSystem, lit } from "kairos/sim";
import {
  assertFiniteWorld,
  assertSaveRoundTrip,
  makeBot,
  makeTestWorld,
  measureCameraJerk,
  profileSystems,
  proveScheduleInvariance,
  runMatrix,
  runScenario,
  shuffleSchedule,
} from "kairos/testing";
import { auditScene as auditScene2d } from "kairos/testing/pixi";
import { auditScene as auditScene3d } from "kairos/testing/three";
import { makeLightRig } from "kairos/three";

const Counter = defineComponent("ctr", { a: Col.f64, b: Col.f64 });
const Q_ALL = lit({ all: [Counter] });
const SYS_A = defineSystem({
  id: "a",
  writes: [Counter.fields.a],
  run(w) {
    const q = w.query(Q_ALL);
    const col = w.write(Counter.fields.a);
    for (let i = 0; i < q.count; i += 1) col.set(q.slotAt(i), col.get(q.slotAt(i)) + 1);
  },
});
const SYS_B = defineSystem({
  id: "b",
  writes: [Counter.fields.b],
  run(w) {
    const q = w.query(Q_ALL);
    const col = w.write(Counter.fields.b);
    for (let i = 0; i < q.count; i += 1) col.set(q.slotAt(i), col.get(q.slotAt(i)) + 2);
  },
});
const PLUGIN = definePlugin({ id: "demo", components: [Counter], systems: [SYS_A, SYS_B] });

function boot(seed = 1) {
  const w = makeTestWorld(PLUGIN, { seed, schedule: [[SYS_A, SYS_B]] });
  const e = w.spawn();
  w.attach(e, Counter);
  return w;
}

export function verifyTestingPro(): void {
  const scen = runScenario({ ticks: 10, seed: 7, world: { plugins: [PLUGIN], schedule: [[SYS_A, SYS_B]] }, setup: (w) => { const e = w.spawn(); w.attach(e, Counter); return e; } });
  if (scen.entityCount !== 1) throw new Error("Expected 1 entity");

  assertSaveRoundTrip(() => boot(3), 12);

  const inv = proveScheduleInvariance(
    (seed) => {
      const w = boot(5);
      const { order } = shuffleSchedule(w, seed);
      for (let i = 0; i < 6; i += 1) w.step();
      return { seed, order, stateHash: w.stateHash() };
    },
    [1, 2, 3, 4],
  );
  if (!inv.invariant) throw new Error("Parallel group must be order-invariant");

  const w = boot(1);
  const bot = makeBot(w, controllerId(1), w.spawn());
  bot.step(4);
  assertFiniteWorld(w);

  const prof = profileSystems(w, 8);
  if (prof.systems.length !== 2) throw new Error("Expected 2 profiled systems");

  const matrix = runMatrix([1, 2, 3], (seed) => {
    const mw = boot(seed);
    mw.step();
    return { ok: mw.entityCount === 1, metrics: { x: mw.read(Transform.fields.x).length } };
  });
  if (matrix.passRate !== 1) throw new Error("Expected 100% pass rate");

  const jerk = measureCameraJerk(
    [
      { position: { x: 0, y: 2, z: 5 }, fovDeg: 50 },
      { position: { x: 0.1, y: 2, z: 5 }, fovDeg: 50 },
    ],
    1 / 60,
  );
  if (!Number.isFinite(jerk.maxJerk)) throw new Error("Invalid jerk");

  const scene = new Scene();
  const rig = makeLightRig(scene);
  scene.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x8899aa })));
  const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
  cam.position.set(0, 2, 5);
  cam.lookAt(0, 0, 0);
  if (!auditScene3d(scene, cam, { focus: { x: 0, y: 0, z: 0 } }).ok) throw new Error("3D scene audit failed");
  rig.dispose();

  const root2d = new Container();
  root2d.addChild(new Sprite(Texture.WHITE));
  if (!auditScene2d(root2d).ok) throw new Error("2D scene audit failed");
  root2d.destroy({ children: true });
}
```

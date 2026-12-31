---
name: kairos-testing
description: Write 100% headless tests, bots, schedule-invariance proofs, property checks, headless Three.js Stage/VFX tests, and headless effect/ui HUD tests for Kairos games. Zero Chrome, zero Playwright, zero mocks.
---

# Kairos Testing (100% Headless, Zero Mocks, ABSOLUTE CHROME BAN)

**ABSOLUTE CHROME BAN:** Chrome, Chromium, Playwright, and Puppeteer are **STRICTLY FORBIDDEN** for any purpose — never for tests, Hill-Climb, screenshots, video, or benchmarks. Verify logic under `bun test` (zero jsdom, zero mocks) and run 100% of visual/GPU checks natively via `kairos preview`, `kairos shot` (with optional SVG/PNG HUD overlays), `kairos doctor`, and `kairos bench`. Only the human opens `kairos dev` in a browser to play.

## Subpath Map
- `kairos/testing/scenario`: `runScenario` — pure synchronous deterministic runner returning `stateHash`, `entityCount`, and `ctx`
- `kairos/testing/shuffle`: `applyScheduleShuffle`, `proveScheduleInvariance` — proves same-phase system order never affects `stateHash`
- `kairos/testing/invariant`: `assertFiniteColumns`, `checkWorldProperty` — `effect` `Arbitrary.checkEffect` property runner (checks finiteness, predicate, AND replay determinism)
- `kairos/testing/bot`: `makeBot`, `stepBots` — ergonomic headless single/multi-bot playtest driver (`press`, `release`, `tap`, `hold`, `axis`, `step`, `until`, `get`, `set`, `cues`)
- `kairos/testing/scene`: `auditScene` — GPU-free Three.js scene health check (matrices, geometry, lighting, emissive ceiling, camera focus & occlusion, layer filtering)
- `kairos/testing/scene-2d`: `auditScene2d` — GPU-free PixiJS v8 2D scene health check (transforms, draw estimate, texture budget)
- `kairos/testing/motion`: `measureCameraJerk`, `measurePoseJump` — headless animation & camera smoothness metrics
- `effect/ui/html/testing` + `effect/ui/testing`: `HtmlScene`, `HtmlPlay`, `HtmlLocator`, `TestHost.layer()` — headless `effect/ui` HUD & menu verification (`typeof document === "undefined"`)

## Scenario, Schedule Invariance & Property Testing

```ts
import { expect } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import { lit } from "kairos/protocol/ids";
import { Col, Component, Transform } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld } from "kairos/sim/world";
import { assertFiniteColumns, checkWorldProperty } from "kairos/testing/invariant";
import { runScenario } from "kairos/testing/scenario";
import { applyScheduleShuffle, proveScheduleInvariance } from "kairos/testing/shuffle";

const Vel = Component.define("Vel", { x: Col.f64, z: Col.f64 });
const MOVING = lit({ all: [Transform, Vel] });

const IntegrateX = System.define({
  id: "test.integrate_x",
  phase: 10,
  owns: [Transform.fields.x],
  reads: [Vel.fields.x],
  run(w) {
    const x = w.write(Transform.fields.x);
    const vx = w.read(Vel.fields.x);
    const q = w.query(MOVING);
    for (let i = 0; i < q.count; i += 1) {
      const s = q.slotAt(i);
      x.set(s, x.get(s) + vx.get(s) * w.clock.fixedDt);
    }
  },
});

const IntegrateZ = System.define({
  id: "test.integrate_z",
  phase: 10,
  owns: [Transform.fields.z],
  reads: [Vel.fields.z],
  run(w) {
    const z = w.write(Transform.fields.z);
    const vz = w.read(Vel.fields.z);
    const q = w.query(MOVING);
    for (let i = 0; i < q.count; i += 1) {
      const s = q.slotAt(i);
      z.set(s, z.get(s) + vz.get(s) * w.clock.fixedDt);
    }
  },
});

const testPlugin = Plugin.make({
  id: "test.motion",
  components: [Vel],
  systems: [IntegrateX, IntegrateZ],
});

const runMotionScenario = () =>
  runScenario({
    ticks: 60,
    seed: 7,
    world: { plugins: [testPlugin] },
    setup(w) {
      const ent = w.spawn();
      w.attach(ent, Vel);
      const s = w.slotOf(ent);
      if (s !== undefined) {
        w.write(Vel.fields.x).set(s, 4);
        w.write(Vel.fields.z).set(s, -2);
      }
      return ent;
    },
  });

export async function verifySimulation(): Promise<void> {
  // 1. Deterministic replay via runScenario
  expect(runMotionScenario().stateHash).toBe(runMotionScenario().stateHash);

  // 2. Non-vacuous schedule invariance across distinct same-phase permutations
  const report = proveScheduleInvariance((shuffleSeed) => {
    const w = makeWorld({ seed: 7, plugins: [testPlugin] });
    const ent = w.spawn();
    w.attach(ent, Vel);
    const s = w.slotOf(ent);
    if (s !== undefined) {
      w.write(Vel.fields.x).set(s, 5);
      w.write(Vel.fields.z).set(s, -3);
    }
    const order = applyScheduleShuffle(w, shuffleSeed);
    for (let i = 0; i < 30; i += 1) w.step();
    assertFiniteColumns(w);
    return { ...order, stateHash: w.snapshot().stateHash };
  }, [1, 2, 3, 4]);
  expect(report.distinctOrders).toBeGreaterThan(1);
  expect(report.invariant).toBe(true);

  // 3. Property test with Effect Schema + Arbitrary (verifies finiteness + predicate + replay)
  const InputSchema = Schema.Struct({
    seed: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
    vx: Schema.Finite.check(Schema.isBetween({ minimum: -50, maximum: 50 })),
  });
  const result = await Effect.runPromise(
    checkWorldProperty(
      Arbitrary.schema(InputSchema),
      ({ seed, vx }) => {
        const w = makeWorld({ seed, plugins: [testPlugin] });
        const e = w.spawn();
        w.attach(e, Vel);
        const s = w.slotOf(e);
        if (s !== undefined) w.write(Vel.fields.x).set(s, vx);
        for (let i = 0; i < 10; i += 1) w.step();
        return w;
      },
      { runs: 25 },
      (w) => w.entityCount === 1,
    ),
  );
  expect(result._tag).toBe("Passed");
}
```

## Headless Client (`Stage` / `Vfx`) & Headless `effect/ui` (`HtmlPlay`)

Instantiate Three.js `Scene` / `PerspectiveCamera` and `effect/ui` `HtmlPlay` directly in Bun without any DOM or WebGPU context:

```ts
import { expect } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { UiAtom, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { makeInputRouter } from "kairos/client/input";
import { makeStage } from "kairos/client/scene";
import { SendIntent, sendIntentLayer } from "kairos/client/ui";
import { makeVfx } from "kairos/client/vfx";
import { controllerId } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { Visual } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";

const HudViewSchema = Schema.Struct({ lockTicks: Schema.Finite });
const HudMsg = UiSchema.TaggedEnum({ Fire: {} });

export async function verifyClientHeadless(): Promise<void> {
  expect(typeof document).toBe("undefined");

  const fire = defineAction({
    id: "fire",
    duration: 4,
    effects: [{ op: "tag", target: "source", tag: "locked", ticks: 5 }],
    windows: [{ key: "w", fromTick: 0, toTick: 1 }],
  });
  const world = makeWorld({
    plugins: [Plugin.make({ id: "headless.ui", tags: ["locked"], actions: [fire], components: [Visual] })],
  });
  const player = world.spawn();
  world.attach(player, Visual);
  const slot = world.slotOf(player);
  if (slot !== undefined) world.write(Visual.fields.asset).set(slot, 1);

  const ctrl = controllerId(1);
  world.possess(ctrl, player);
  const router = makeInputRouter({ controller: ctrl });

  // Headless Three.js Stage + VFX check
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
  const stage = makeStage({
    scene,
    assets: [{ id: "hero" }],
    builders: { hero: () => new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()) },
  });
  stage.bind(world);
  stage.project(1);
  expect(stage.size).toBe(1);

  const vfx = makeVfx({ scene });
  vfx.play([{ kind: "burst", count: 4, speed: 2, size: [0.5, 0.1], color: 0xffffff, blend: "normal", intensity: 2, life: 0.5 }], { x: 0, y: 1, z: 0 });
  vfx.step(0.05, camera);
  expect(vfx.live).toBe(4);

  // Headless effect/ui HtmlPlay click -> SendIntent -> InputRouter -> World
  const atom = Atom.make({ lockTicks: 0 }).pipe(Atom.keepAlive);
  const HudState = UiAtom.share(atom, { name: "HeadlessHud", schema: HudViewSchema });
  const Hud = Html.component({
    name: "HeadlessHud",
    model: Schema.Null,
    message: HudMsg,
    reads: { hud: HudState },
  }).make({
    init: () => null,
    update: { Fire: ($) => $.run(SendIntent.make({ actionId: "fire", bufferTicks: 2 })) },
    view: (h) =>
      h.div(
        h.span.attr("role", "status").children(String(h.reads.hud.lockTicks)),
        h.button.on("click", HudMsg.Fire()).children("Fire"),
      ),
  });

  const registry = AtomRegistry.make();
  const layer = Layer.mergeAll(
    Layer.succeed(AtomRegistry.AtomRegistry, registry),
    sendIntentLayer(router, () => world.clock.tick),
  );

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hud, {});
    yield* play.click(HtmlLocator.role("button", { name: "Fire" }));
    router.drain((env) => { world.intents.push(env); });
    world.step();
    registry.set(atom, { lockTicks: world.tags.ticksLeft(player, "locked") });
    yield* play.expect(HtmlLocator.role("status")).toHaveText("4");
  }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(TestHost.layer()))), Effect.runPromise);

  vfx.dispose();
  stage.dispose();
}
```

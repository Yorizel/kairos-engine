import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import { controllerId, lit, seqNo, simTick } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { Col, Component, denseSlot } from "kairos/sim/columns";
import { makePluginRegistry, Plugin } from "kairos/sim/plugin";
import { makeWorld, System, type World } from "kairos/sim/world";
import { assertFiniteColumns, checkWorldProperty } from "kairos/testing/invariant";
import { runScenarioPromise } from "kairos/testing/scenario";
import { applyScheduleShuffle, proveScheduleInvariance } from "kairos/testing/shuffle";

function buildArenaWorld(seed: number, shuffleSeed?: number): World {
  const world = makeWorld({
    capacity: 16,
    seed,
    fixedDt: 1 / 60,
    rewindTicks: 8,
    stats: [
      { name: "speed", base: 6 },
      { name: "accel", base: 2 },
    ],
    statEdges: [{ from: "accel", to: "speed" }],
    actions: [defineAction("dash", 3, [{ key: "dash_active", fromTick: 0, toTick: 2 }])],
    ...(shuffleSeed === undefined ? {} : { shuffleSeed }),
  });

  const body = Component.define("body", [Col.f64("x"), Col.f64("y"), Col.f64("vx"), Col.f64("vy")]);
  const writeX = System.define({
    id: "integrate_x",
    phase: 1,
    owns: lit(["body.x"]),
    reads: lit(["body.vx"]),
    run(w): void {
      const xCol = w.column("body", "x");
      const vxCol = w.column("body", "vx");
      for (let i = 0; i < w.entityCount; i += 1) {
        const slot = denseSlot(i);
        xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
      }
    },
  });
  const writeY = System.define({
    id: "integrate_y",
    phase: 1,
    owns: lit(["body.y"]),
    reads: lit(["body.vy"]),
    run(w): void {
      const yCol = w.column("body", "y");
      const vyCol = w.column("body", "vy");
      for (let i = 0; i < w.entityCount; i += 1) {
        const slot = denseSlot(i);
        yCol.set(slot, yCol.get(slot) + vyCol.get(slot) * w.clock.fixedDt);
      }
    },
  });
  const syncSpatial = System.define({
    id: "sync_spatial",
    phase: 2,
    owns: lit([]),
    reads: lit(["body.x", "body.y"]),
    run(w): void {
      const xCol = w.column("body", "x");
      const yCol = w.column("body", "y");
      for (let i = 0; i < w.entityCount; i += 1) {
        const slot = denseSlot(i);
        w.spatial.hierarchy.setLocal(w.entityAt(slot), xCol.get(slot), yCol.get(slot), 0, 0);
      }
    },
  });

  const registry = makePluginRegistry();
  registry.register(
    Plugin.make({
      id: "poc.arena",
      version: "0.1.0",
      components: [body],
      systems: [writeX, writeY, syncSpatial],
    }),
  );
  registry.apply(world);

  const rng = world.clock.stream("spawn");
  const vxCol = world.column("body", "vx");
  const vyCol = world.column("body", "vy");
  for (let i = 0; i < 4; i += 1) {
    const e = world.spawn();
    const slot = world.slotOf(e);
    if (slot !== undefined) {
      vxCol.set(slot, 1 + rng.nextFloat() * 4);
      vyCol.set(slot, 0.5 + rng.nextFloat() * 2);
    }
    world.possess(controllerId(i + 1), e);
    world.pushIntent({
      tick: simTick(i),
      controller: controllerId(i + 1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "dash", pressed: true },
    });
  }
  return world;
}

describe("kairos/testing POC end-to-end (< 100 ms)", () => {
  test("runs deterministic Scenario paced by TestClock and seeded by Random.withSeed", async () => {
    const t0 = performance.now();
    const r1 = await runScenarioPromise({
      ticks: 60,
      seed: "kairos-poc-v0.1",
      world: { fixedDt: 1 / 60 },
      setup(world): void {
        const body = Component.define("body", [Col.f64("x"), Col.f64("vx")]);
        world.addComponent(body);
        world.addSystem(
          System.define({
            id: "drift",
            phase: 1,
            owns: lit(["body.x"]),
            reads: lit(["body.vx"]),
            run(w): void {
              const xCol = w.column("body", "x");
              const vxCol = w.column("body", "vx");
              for (let i = 0; i < w.entityCount; i += 1) {
                const slot = denseSlot(i);
                xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
              }
            },
          }),
        );
        const rng = world.clock.stream("init");
        const e = world.spawn();
        const slot = world.slotOf(e);
        if (slot !== undefined) {
          world.column("body", "vx").set(slot, 10 * rng.nextFloat());
        }
      },
    });
    const elapsedMs = performance.now() - t0;

    const r2 = await runScenarioPromise({
      ticks: 60,
      seed: "kairos-poc-v0.1",
      world: { fixedDt: 1 / 60 },
      setup(world): void {
        const body = Component.define("body", [Col.f64("x"), Col.f64("vx")]);
        world.addComponent(body);
        world.addSystem(
          System.define({
            id: "drift",
            phase: 1,
            owns: lit(["body.x"]),
            reads: lit(["body.vx"]),
            run(w): void {
              const xCol = w.column("body", "x");
              const vxCol = w.column("body", "vx");
              for (let i = 0; i < w.entityCount; i += 1) {
                const slot = denseSlot(i);
                xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
              }
            },
          }),
        );
        const rng = world.clock.stream("init");
        const e = world.spawn();
        const slot = world.slotOf(e);
        if (slot !== undefined) {
          world.column("body", "vx").set(slot, 10 * rng.nextFloat());
        }
      },
    });

    const rDifferentSeed = await runScenarioPromise({
      ticks: 60,
      seed: "different-seed",
      world: { fixedDt: 1 / 60 },
      setup(world): void {
        const body = Component.define("body", [Col.f64("x"), Col.f64("vx")]);
        world.addComponent(body);
        world.addSystem(
          System.define({
            id: "drift",
            phase: 1,
            owns: lit(["body.x"]),
            reads: lit(["body.vx"]),
            run(w): void {
              const xCol = w.column("body", "x");
              const vxCol = w.column("body", "vx");
              for (let i = 0; i < w.entityCount; i += 1) {
                const slot = denseSlot(i);
                xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
              }
            },
          }),
        );
        const rng = world.clock.stream("init");
        const e = world.spawn();
        const slot = world.slotOf(e);
        if (slot !== undefined) {
          world.column("body", "vx").set(slot, 10 * rng.nextFloat());
        }
      },
    });

    expect(elapsedMs).toBeLessThan(100);
    expect(r1.derivedSeed).toBe(r2.derivedSeed);
    expect(r1.stateHash).toBe(r2.stateHash);
    expect(r1.derivedSeed).not.toBe(rDifferentSeed.derivedSeed);
    expect(r1.stateHash).not.toBe(rDifferentSeed.stateHash);
  });

  test("ScheduleShuffle observes distinct same-phase orders while proving identical StateHash", () => {
    const report = proveScheduleInvariance(
      (shuffleSeed) => {
        const world = buildArenaWorld(1337, shuffleSeed);
        const shuffled = applyScheduleShuffle(world, shuffleSeed);
        for (let t = 0; t < 30; t += 1) {
          world.step();
        }
        assertFiniteColumns(world);
        return {
          seed: shuffleSeed,
          order: shuffled.order,
          stateHash: world.snapshot().stateHash,
        };
      },
      [1, 2, 3, 7, 42, 99],
    );

    expect(report.invariant).toBe(true);
    expect(report.distinctOrders).toBeGreaterThanOrEqual(2);
    expect(report.stateHash).toBeDefined();
  });

  test("Arbitrary.checkEffect proves finiteness and determinism over arbitrary command streams", async () => {
    const CommandSchema = Schema.Struct({
      seed: Schema.Int,
      ticks: Schema.Int,
      vx: Schema.Finite,
    });
    const result = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(CommandSchema),
        (cmd) => {
          const seed = Math.abs(cmd.seed) % 100000 + 1;
          const ticks = (Math.abs(cmd.ticks) % 12) + 1;
          const vx = Math.max(-100, Math.min(100, cmd.vx));
          const world = buildArenaWorld(seed);
          const vxCol = world.column("body", "vx");
          vxCol.set(denseSlot(0), vx);
          for (let t = 0; t < ticks; t += 1) {
            world.step();
          }
          return world;
        },
        { runs: 25, seed: 2026 },
      ),
    );
    expect(result._tag).toBe("Passed");
  });
});

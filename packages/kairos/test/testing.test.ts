import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import { controllerId, lit, seqNo, simTick, type EntityId } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { Col, Component, denseSlot } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld, System, type World } from "kairos/sim/world";
import { assertFiniteColumns, checkWorldProperty } from "kairos/testing/invariant";
import { runScenarioPromise } from "kairos/testing/scenario";
import { applyScheduleShuffle, proveScheduleInvariance } from "kairos/testing/shuffle";

function setupDriftWorld(world: World): EntityId {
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
  if (slot !== undefined) world.column("body", "vx").set(slot, 10 * rng.nextFloat());
  return e;
}

function buildArenaWorld(seed: number): World {
  const body = Component.define("body", [Col.f64("x"), Col.f64("y"), Col.f64("vx"), Col.f64("vy")]);
  const arenaPlugin = Plugin.make({
    id: "poc.arena",
    version: "0.1.0",
    stats: [
      { name: "speed", base: 6 },
      { name: "accel", base: 2 },
    ],
    statEdges: [{ from: "accel", to: "speed" }],
    actions: [defineAction({ id: "dash", duration: 3, windows: [{ key: "dash_active", fromTick: 0, toTick: 2 }] })],
    components: [body],
    systems: [
      System.define({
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
      }),
      System.define({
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
      }),
      System.define({
        id: "sync_spatial",
        phase: 2,
        owns: lit([]),
        reads: lit(["body.x", "body.y"]),
        run(w): void {
          const xCol = w.column("body", "x");
          const yCol = w.column("body", "y");
          for (let i = 0; i < w.entityCount; i += 1) {
            const slot = denseSlot(i);
            w.spatial.setLocal(w.entityAt(slot), xCol.get(slot), yCol.get(slot), 0, 0);
          }
        },
      }),
    ],
  });

  const world = makeWorld({ capacity: 16, seed, fixedDt: 1 / 60, plugins: [arenaPlugin] });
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
    world.intents.push({
      tick: simTick(i),
      controller: controllerId(i + 1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "dash", pressed: true },
    });
  }
  return world;
}

describe("kairos/testing POC end-to-end", () => {
  test("runs deterministic Scenario with typed Ctx, TestClock, Random.withSeed, and early-exit on error", async () => {
    let onTickCalls = 0;
    const r1 = await runScenarioPromise({
      ticks: 60,
      seed: "kairos-poc-v0.1.3",
      world: { fixedDt: 1 / 60 },
      setup: setupDriftWorld,
      onTick: (_world, entity) => {
        expect(entity).toBeGreaterThanOrEqual(1);
        onTickCalls += 1;
      },
    });
    const r2 = await runScenarioPromise({
      ticks: 60,
      seed: "kairos-poc-v0.1.3",
      world: { fixedDt: 1 / 60 },
      setup: setupDriftWorld,
    });
    const rDiff = await runScenarioPromise({
      ticks: 60,
      seed: "other-seed",
      world: { fixedDt: 1 / 60 },
      setup: setupDriftWorld,
    });

    expect(onTickCalls).toBe(60);
    expect(r1.derivedSeed).toBe(r2.derivedSeed);
    expect(r1.stateHash).toBe(r2.stateHash);
    expect(r1.derivedSeed).not.toBe(rDiff.derivedSeed);
    expect(r1.stateHash).not.toBe(rDiff.stateHash);

    await expect(
      runScenarioPromise({
        ticks: 10,
        seed: "fail-seed",
        world: {
          fixedDt: 1 / 60,
          systems: [
            System.define({
              id: "explode",
              phase: 1,
              owns: lit([]),
              reads: lit([]),
              run: () => {
                throw new Error("kaboom");
              },
            }),
          ],
        },
        setup: () => undefined,
      }),
    ).rejects.toThrow("kaboom");
  });

  test("ScheduleShuffle observes distinct same-phase orders while proving identical StateHash", () => {
    const report = proveScheduleInvariance(
      (shuffleSeed) => {
        const world = buildArenaWorld(1337);
        const shuffled = applyScheduleShuffle(world, shuffleSeed);
        for (let t = 0; t < 30; t += 1) world.step();
        assertFiniteColumns(world);
        return { seed: shuffleSeed, order: shuffled.order, stateHash: world.snapshot().stateHash };
      },
      [1, 2, 3, 7, 42, 99],
    );

    expect(report.invariant).toBe(true);
    expect(report.distinctOrders).toBeGreaterThanOrEqual(2);
    expect(report.stateHash).toBeDefined();
  });

  test("Arbitrary.checkEffect proves finiteness, custom predicate, and determinism over bounded Schemas", async () => {
    const CommandSchema = Schema.Struct({
      seed: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50000 })),
      ticks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
      vx: Schema.Finite.check(Schema.isBetween({ minimum: -100, maximum: 100 })),
    });
    const result = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(CommandSchema),
        (cmd) => {
          const world = buildArenaWorld(cmd.seed);
          world.column("body", "vx").set(denseSlot(0), cmd.vx);
          for (let t = 0; t < cmd.ticks; t += 1) world.step();
          return world;
        },
        { runs: 25, seed: 2026 },
        (world, cmd) => world.clock.tick === simTick(cmd.ticks),
      ),
    );
    expect(result._tag).toBe("Passed");
  });
});

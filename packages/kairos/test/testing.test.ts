import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import { controllerId, seqNo, simTick, type EntityId } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { Col, Component, denseSlot, Transform } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld, type World } from "kairos/sim/world";
import { assertFiniteColumns, checkWorldProperty } from "kairos/testing/invariant";
import { runScenario } from "kairos/testing/scenario";
import { applyScheduleShuffle, proveScheduleInvariance } from "kairos/testing/shuffle";

const DriftVel = Component.define("drift_vel", { vx: Col.f64 });
const ArenaVel = Component.define("arena_vel", { vx: Col.f64, vz: Col.f64 });

const driftPlugin = Plugin.make({
  id: "poc.drift",
  components: [DriftVel],
  systems: [
    System.define({
      id: "drift",
      phase: 1,
      owns: [Transform.fields.x],
      reads: [DriftVel.fields.vx],
      run(w): void {
        const xCol = w.write(Transform.fields.x);
        const vxCol = w.read(DriftVel.fields.vx);
        const q = w.query({ all: [Transform, DriftVel] });
        for (let i = 0; i < q.count; i += 1) {
          const slot = q.slotAt(i);
          xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
        }
      },
    }),
  ],
});

function setupDriftWorld(world: World): EntityId {
  const rng = world.clock.stream("init");
  const e = world.spawn();
  world.attach(e, DriftVel);
  const slot = world.slotOf(e);
  if (slot !== undefined) world.write(DriftVel.fields.vx).set(slot, 10 * rng.nextFloat());
  return e;
}

const arenaPlugin = Plugin.make({
  id: "poc.arena",
  stats: [
    { name: "speed", base: 6 },
    { name: "accel", base: 2 },
  ],
  statEdges: [{ from: "accel", to: "speed" }],
  actions: [defineAction({ id: "dash", duration: 3, windows: [{ key: "dash_active", fromTick: 0, toTick: 2 }] })],
  components: [ArenaVel],
  systems: [
    System.define({
      id: "integrate_x",
      phase: 1,
      owns: [Transform.fields.x],
      reads: [ArenaVel.fields.vx],
      run(w): void {
        const xCol = w.write(Transform.fields.x);
        const vxCol = w.read(ArenaVel.fields.vx);
        const q = w.query({ all: [Transform, ArenaVel] });
        for (let i = 0; i < q.count; i += 1) {
          const slot = q.slotAt(i);
          xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
        }
      },
    }),
    System.define({
      id: "integrate_z",
      phase: 1,
      owns: [Transform.fields.z],
      reads: [ArenaVel.fields.vz],
      run(w): void {
        const zCol = w.write(Transform.fields.z);
        const vzCol = w.read(ArenaVel.fields.vz);
        const q = w.query({ all: [Transform, ArenaVel] });
        for (let i = 0; i < q.count; i += 1) {
          const slot = q.slotAt(i);
          zCol.set(slot, zCol.get(slot) + vzCol.get(slot) * w.clock.fixedDt);
        }
      },
    }),
  ],
});

function buildArenaWorld(seed: number): World {
  const world = makeWorld({ capacity: 16, seed, fixedDt: 1 / 60, plugins: [arenaPlugin] });
  const rng = world.clock.stream("spawn");
  const vxCol = world.write(ArenaVel.fields.vx);
  const vzCol = world.write(ArenaVel.fields.vz);
  for (let i = 0; i < 4; i += 1) {
    const e = world.spawn();
    world.attach(e, ArenaVel);
    const slot = world.slotOf(e);
    if (slot !== undefined) {
      vxCol.set(slot, 1 + rng.nextFloat() * 4);
      vzCol.set(slot, 0.5 + rng.nextFloat() * 2);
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
  test("runs synchronous deterministic Scenario with typed Ctx and immediate error propagation", () => {
    let onTickCalls = 0;
    const r1 = runScenario({
      ticks: 60,
      seed: 2026,
      world: { fixedDt: 1 / 60, plugins: [driftPlugin] },
      setup: setupDriftWorld,
      onTick: (_world, entity) => {
        expect(entity).toBeGreaterThanOrEqual(1);
        onTickCalls += 1;
      },
    });
    const r2 = runScenario({
      ticks: 60,
      seed: 2026,
      world: { fixedDt: 1 / 60, plugins: [driftPlugin] },
      setup: setupDriftWorld,
    });
    const rDiff = runScenario({
      ticks: 60,
      seed: 9999,
      world: { fixedDt: 1 / 60, plugins: [driftPlugin] },
      setup: setupDriftWorld,
    });

    expect(onTickCalls).toBe(60);
    expect(r1.seed).toBe(2026);
    expect(r1.stateHash).toBe(r2.stateHash);
    expect(r1.stateHash).not.toBe(rDiff.stateHash);

    const explodePlugin = Plugin.make({
      id: "poc.explode",
      systems: [
        System.define({
          id: "explode",
          phase: 1,
          owns: [],
          reads: [],
          run: () => {
            throw new Error("kaboom");
          },
        }),
      ],
    });
    expect(() =>
      runScenario({
        ticks: 10,
        seed: 7,
        world: { fixedDt: 1 / 60, plugins: [explodePlugin] },
        setup: () => undefined,
      }),
    ).toThrow("kaboom");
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
    expect(() => proveScheduleInvariance(() => ({ seed: 1, order: [], stateHash: buildArenaWorld(1).snapshot().stateHash }), [])).toThrow(RangeError);
  });

  test("Arbitrary.checkEffect proves finiteness, determinism, and shrinks throws into Falsified counterexamples", async () => {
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
          world.write(ArenaVel.fields.vx).set(denseSlot(0), cmd.vx);
          for (let t = 0; t < cmd.ticks; t += 1) world.step();
          return world;
        },
        { runs: 25, seed: 2026 },
        (world, cmd) => world.clock.tick === simTick(cmd.ticks),
      ),
    );
    expect(result._tag).toBe("Passed");

    // Throw inside buildAndRun MUST produce Falsified with shrunkInput (NEVER Die)!
    const NumSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }));
    const failRes = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(NumSchema),
        (n) => {
          if (n >= 50) throw new Error("sys boom");
          return buildArenaWorld(1);
        },
        { runs: 50, seed: 7 },
      ),
    );
    expect(failRes._tag).toBe("Falsified");
    if (failRes._tag === "Falsified") {
      expect(failRes.shrunkInput).toBe(50);
    }
  });
});

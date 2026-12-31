import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import { controllerId, seqNo, simTick, stateHash, type EntityId } from "kairos/protocol/ids";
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
      intent: { kind: "discrete", actions: ["dash"], pressed: true },
    });
  }
  return world;
}

describe("kairos/testing POC end-to-end", () => {
  test("runs synchronous deterministic Scenario with typed Ctx and immediate error propagation", () => {
    const onTickCalls = { value: 0 };
    const r1 = runScenario({
      ticks: 60,
      seed: 2026,
      world: { fixedDt: 1 / 60, plugins: [driftPlugin] },
      setup: setupDriftWorld,
      onTick: (_world, entity) => {
        expect(entity).toBeGreaterThanOrEqual(1);
        onTickCalls.value += 1;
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

    expect(onTickCalls.value).toBe(60);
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
    expect(report.mismatch).toBeUndefined();

    const orders = [["a,b", "c"], ["a", "b,c"]];
    const broken = proveScheduleInvariance((seed) => ({ seed, order: orders[seed] ?? [], stateHash: stateHash(seed) }), [0, 1]);
    expect(broken.distinctOrders).toBe(2);
    expect([broken.invariant, broken.mismatch?.baseline.seed, broken.mismatch?.diverging.seed]).toEqual([false, 0, 1]);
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

    // Throw inside buildAndRun MUST produce Falsified with reason "threw" and shrunkInput (NEVER Die)!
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
      expect(failRes.failure._tag).toBe("PropertyError");
      if (failRes.failure._tag === "PropertyError") {
        expect(failRes.failure.error.reason).toBe("threw");
      }
    }

    // Nondeterministic buildAndRun MUST produce Falsified with reason "nondeterministic"
    const callCount = { value: 0 };
    const nondetRes = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(NumSchema),
        (n) => {
          callCount.value += 1;
          const world = buildArenaWorld(1 + (callCount.value % 2));
          world.write(ArenaVel.fields.vx).set(denseSlot(0), n);
          world.step();
          return world;
        },
        { runs: 5, seed: 11 },
      ),
    );
    expect(nondetRes._tag).toBe("Falsified");
    if (nondetRes._tag === "Falsified") {
      expect(nondetRes.failure._tag).toBe("PropertyError");
      if (nondetRes.failure._tag === "PropertyError") {
        expect(nondetRes.failure.error.reason).toBe("nondeterministic");
      }
    }

    // Predicate failure produces Falsified with reason "predicate_failed"
    const predFailRes = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(NumSchema),
        () => buildArenaWorld(1),
        { runs: 25, seed: 13 },
        (_world, n) => n < 10,
      ),
    );
    expect(predFailRes._tag).toBe("Falsified");
    if (predFailRes._tag === "Falsified") {
      expect(predFailRes.shrunkInput).toBe(10);
      expect(predFailRes.failure._tag).toBe("PropertyError");
      if (predFailRes.failure._tag === "PropertyError") {
        expect(predFailRes.failure.error.reason).toBe("predicate_failed");
      }
    }

    // stateHash is captured at end of each run BEFORE predicate or replay can step the world again
    const stepInPredRes = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
        (seed) => {
          const world = buildArenaWorld(seed);
          world.step();
          return world;
        },
        { runs: 5, seed: 17 },
        (world) => {
          world.step();
          return world.clock.tick === simTick(2);
        },
      ),
    );
    expect(stepInPredRes._tag).toBe("Passed");

    // Non-finite column writes are rejected by columns themselves, yielding Falsified with reason "threw"
    const nonFiniteWriteRes = await Effect.runPromise(
      checkWorldProperty(
        Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
        (seed) => {
          const world = buildArenaWorld(seed);
          world.write(ArenaVel.fields.vx).set(denseSlot(0), Number.POSITIVE_INFINITY);
          return world;
        },
        { runs: 3, seed: 19 },
      ),
    );
    expect(nonFiniteWriteRes._tag).toBe("Falsified");
    if (nonFiniteWriteRes._tag === "Falsified") {
      expect(nonFiniteWriteRes.failure._tag).toBe("PropertyError");
      if (nonFiniteWriteRes.failure._tag === "PropertyError") {
        expect(nonFiniteWriteRes.failure.error.reason).toBe("threw");
      }
    }
  });
});

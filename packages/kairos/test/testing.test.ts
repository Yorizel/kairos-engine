import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect, Schema } from "effect";
import { Col, Transform, controllerId, defineComponent, definePlugin, defineSystem, lit, simTick } from "kairos/sim";
import {
  assertFiniteWorld,
  assertSaveRoundTrip,
  checkInvariants,
  makeBot,
  makeTestWorld,
  measureCameraJerk,
  measurePoseJump,
  profileSystems,
  proveScheduleInvariance,
  runMatrix,
  runScenario,
  shuffleSchedule,
  stepBots,
} from "kairos/testing";

const Score = defineComponent("score", { a: Col.f64, b: Col.f64 });
const Q_ALL = lit({ all: [Score] });

const SYS_A = defineSystem({
  id: "sys.a",
  writes: [Score.fields.a],
  run(v): void {
    const q = v.query(Q_ALL);
    const col = v.write(Score.fields.a);
    for (let i = 0; i < q.count; i += 1) col.set(q.slotAt(i), col.get(q.slotAt(i)) + 1);
  },
});

const SYS_B = defineSystem({
  id: "sys.b",
  writes: [Score.fields.b],
  run(v): void {
    const q = v.query(Q_ALL);
    const col = v.write(Score.fields.b);
    for (let i = 0; i < q.count; i += 1) col.set(q.slotAt(i), col.get(q.slotAt(i)) + 2);
  },
});

const SYS_SUM = defineSystem({
  id: "sys.sum",
  writes: [Transform.fields.x],
  reads: [Score],
  run(v): void {
    const q = v.query(lit({ all: [Transform, Score] }));
    const a = v.read(Score.fields.a);
    const b = v.read(Score.fields.b);
    const xs = v.write(Transform.fields.x);
    for (let i = 0; i < q.count; i += 1) xs.set(q.slotAt(i), a.get(q.slotAt(i)) + b.get(q.slotAt(i)));
  },
});

const PLUGIN = definePlugin({ id: "testing_p", components: [Score], systems: [SYS_A, SYS_B, SYS_SUM] });

const boot = (seed = 1) => {
  const w = makeTestWorld(PLUGIN, { seed, schedule: [[SYS_A, SYS_B], SYS_SUM] });
  const e = w.spawn();
  w.attach(e, Score);
  return w;
};

describe("kairos/testing: Pro Toolkit (assertSaveRoundTrip, assertFiniteWorld, profileSystems, makeTestWorld, runMatrix, shuffleSchedule, checkInvariants, bots, motion)", () => {
  test("shuffleSchedule permutes ONLY inside parallel groups & proveScheduleInvariance passes", () => {
    const report = proveScheduleInvariance(
      (seed) => {
        const w = boot(1);
        const { order } = shuffleSchedule(w, seed);
        // Sequential step `sys.sum` MUST stay last!
        expect(order[2]).toBe("sys.sum");
        for (let i = 0; i < 8; i += 1) w.step();
        return { seed, order, stateHash: w.stateHash() };
      },
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    expect(report.invariant).toBe(true);
    expect(report.distinctOrders).toBe(2);
  });

  test("assertSaveRoundTrip, assertFiniteWorld, profileSystems, makeTestWorld, runMatrix & runScenario", () => {
    const rt = assertSaveRoundTrip(() => boot(13), 10);
    expect(rt.splitTick).toBe(5);
    expect(rt.jsonBytes).toBeGreaterThan(20);

    const w = boot(1);
    const prof = profileSystems(w, 12);
    expect(prof.ticks).toBe(12);
    expect(prof.systems.length).toBe(3);
    expect(prof.systems.every((s) => s.calls === 12 && s.p95Ms >= s.p50Ms)).toBe(true);
    assertFiniteWorld(w);

    const scen = runScenario({
      ticks: 5,
      seed: 2,
      world: { plugins: [PLUGIN], schedule: [[SYS_A, SYS_B], SYS_SUM] },
      setup: (sw) => { const e = sw.spawn(); sw.attach(e, Score); return e; },
    });
    expect(scen.ticks).toBe(5);
    expect(scen.entityCount).toBe(1);

    const matrix = runMatrix([1, 2, 3, 4, 5], (ticks) => {
      const mw = boot(ticks);
      for (let i = 0; i < ticks; i += 1) mw.step();
      const x = mw.get(mw.entityAt(mw.query(Q_ALL).slotAt(0)), Transform.fields.x);
      return { ok: x === ticks * 3, metrics: { x } };
    });
    expect(matrix.total).toBe(5);
    expect(matrix.passRate).toBe(1);
    expect(matrix.metrics.x?.min).toBe(3);
    expect(matrix.metrics.x?.max).toBe(15);
    expect(() => runMatrix([1], () => ({ ok: true, metrics: { bad: Number.NaN } }))).toThrow(RangeError);
  });

  test("checkInvariants (Effect Arbitrary), makeBot/stepBots & motion metrics", () => {
    const arb = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })));
    const checked = Effect.runSync(
      checkInvariants(
        arb,
        (ticks) => {
          const w = boot(ticks);
          for (let i = 0; i < ticks; i += 1) w.step();
          return w;
        },
        { runs: 10 },
        (w, ticks) => w.get(w.entityAt(w.query(Q_ALL).slotAt(0)), Transform.fields.x) === ticks * 3,
      ),
    );
    expect(checked._tag).toBe("Passed");

    const w = boot(1);
    const b1 = makeBot(w, controllerId(1), w.spawn());
    const b2 = makeBot(w, controllerId(2), w.spawn());
    stepBots(w, [b1, b2], 3);
    expect(w.clock.tick).toBe(simTick(3));

    const jerk = measureCameraJerk(
      [
        { position: { x: 0, y: 2, z: 5 }, target: { x: 0, y: 0, z: 0 }, fovDeg: 50 },
        { position: { x: 0.1, y: 2, z: 5 }, target: { x: 0, y: 0, z: 0 }, fovDeg: 50 },
        { position: { x: 0.2, y: 2, z: 5 }, target: { x: 0, y: 0, z: 0 }, fovDeg: 50 },
      ],
      1 / 60,
    );
    expect(jerk.maxJerk).toBeLessThan(1e-6);

    const jump = measurePoseJump(
      [
        { x: 0, y: 0, z: 0, yaw: 0 },
        { x: 0.5, y: 0, z: 0, yaw: 0.1 },
      ],
      1 / 60,
    );
    expect(jump.maxStepDist).toBeCloseTo(0.5, 6);
  });
});

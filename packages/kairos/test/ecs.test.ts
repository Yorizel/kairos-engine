import { describe, expect, test } from "bun:test";
import { controllerId, entityId, type EntityId, lit, seqNo, simTick, stateHash } from "kairos/protocol/ids";
import { PHASE_ALL, phaseMask } from "kairos/protocol/phase";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32, fnvMixU53, hashSnapshotColumns } from "kairos/protocol/snapshot";
import { volumeContainsPoint, type SpatialVolume, type VolumeShape } from "kairos/protocol/volume";
import { defineAction, makeActionRuntime } from "kairos/sim/actions";
import { makeSimClock } from "kairos/sim/clock";
import { Col, Component, denseSlot, Transform } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeSpatialIndex, type ContactView } from "kairos/sim/spatial";
import { compileStatGraph, makeStatStore } from "kairos/sim/stats";
import { System } from "kairos/sim/system";
import { compileTagGraph, makeRefTagSet, type InteractionRule } from "kairos/sim/tags";
import { makeWorld } from "kairos/sim/world";
import { makeEcsStore, resetEcsQueryArena, runEcsQuery, spawnEcsEntity } from "../src/sim/_world_ecs.ts";

describe("spatial.ts P0-1: nested contact queries inside filter.include", () => {
  test("preserves outer origin/normals, stays valid across arena regrowth, and keeps nested views valid while stepping", () => {
    const outerTargets: EntityId[] = [];
    const outerNormalsX: number[] = [];
    const nestedViews: ContactView[] = [];
    const nestedSnapshotTargets: EntityId[][] = [];

    const probe = System.define({
      id: "nested_probe",
      phase: 1,
      owns: [],
      reads: [Transform.fields.x, Transform.fields.y, Transform.fields.z, Transform.fields.yaw],
      run(w): void {
        outerTargets.length = 0;
        outerNormalsX.length = 0;
        nestedViews.length = 0;
        nestedSnapshotTargets.length = 0;

        const outer = w.queryContacts(
          { shape: { shape: "sphere", radius: 10 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 },
          PHASE_ALL,
          {
            include(target): boolean {
              // Nested query at a DIFFERENT origin (+100, 0, 0) large enough to force ContactArena regrowth (> 128)
              const inner = w.queryContacts(
                { shape: { shape: "sphere", radius: 50 }, anchor: { kind: "world", x: 100, y: 0, z: 0 }, yaw: 0 },
                PHASE_ALL,
              );
              nestedViews.push(inner);
              const snap: EntityId[] = [];
              for (let k = 0; k < inner.count; k += 1) snap.push(inner.targetAt(k));
              nestedSnapshotTargets.push(snap);
              // Keep only entities with odd id
              return target % 2 === 1;
            },
          },
        );

        for (let i = 0; i < outer.count; i += 1) {
          outerTargets.push(outer.targetAt(i));
          outerNormalsX.push(outer.normalX(i));
        }

        // Every nested view obtained inside include must remain valid after outer compaction!
        for (let j = 0; j < nestedViews.length; j += 1) {
          const v = nestedViews[j];
          const expected = nestedSnapshotTargets[j];
          expect(v).toBeDefined();
          expect(expected).toBeDefined();
          if (v === undefined || expected === undefined) continue;
          expect(v.count).toBe(expected.length);
          for (let k = 0; k < v.count; k += 1) {
            expect(v.targetAt(k)).toBe(expected[k] ?? entityId(1));
            // Inner origin is x=100; cluster around x=105 has positive normalX (+1)
            expect(v.normalX(k)).toBeCloseTo(1, 6);
          }
        }
      },
    });

    const w = makeWorld({ capacity: 200, plugins: [Plugin.make({ id: "p", systems: [probe] })] });
    // 4 outer targets near x=-5 (normalX from outer origin 0 MUST be -1, NOT overwritten by inner origin 100)
    const outerIds: EntityId[] = [];
    for (let i = 0; i < 4; i += 1) {
      const e = w.spawn();
      outerIds.push(e);
      const s = w.slotOf(e);
      if (s !== undefined) w.write(Transform.fields.x).set(s, -5 - i);
    }
    // 150 inner targets at x=105 so a single nested query pushes > 128 entries and forces arena regrowth
    for (let i = 0; i < 150; i += 1) {
      const e = w.spawn();
      const s = w.slotOf(e);
      if (s !== undefined) w.write(Transform.fields.x).set(s, 105);
    }

    w.step();

    expect(outerTargets).toEqual(outerIds.filter((id) => id % 2 === 1));
    expect(outerTargets.length).toBe(2);
    for (const nx of outerNormalsX) {
      // From outer origin (0,0,0) to x=-5..-8, normalX is -1
      expect(nx).toBeCloseTo(-1, 6);
    }
    expect(nestedViews.length).toBe(4);
    expect(nestedSnapshotTargets[0]?.length).toBe(150);
  });

  test("preserves outer & nested contact views outside step() without touching shared arena", () => {
    const w = makeWorld({ capacity: 16 });
    const e1 = w.spawn();
    const e2 = w.spawn();
    const e3 = w.spawn();
    const s1 = w.slotOf(e1);
    const s2 = w.slotOf(e2);
    const s3 = w.slotOf(e3);
    if (s1 !== undefined) w.write(Transform.fields.x).set(s1, -4);
    if (s2 !== undefined) w.write(Transform.fields.x).set(s2, -6);
    if (s3 !== undefined) w.write(Transform.fields.x).set(s3, 50);

    const nested: { value: ContactView | undefined } = { value: undefined };
    const outer = w.queryContacts(
      { shape: { shape: "sphere", radius: 10 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 },
      PHASE_ALL,
      {
        include(target): boolean {
          nested.value = w.queryContacts(
            { shape: { shape: "sphere", radius: 5 }, anchor: { kind: "world", x: 48, y: 0, z: 0 }, yaw: 0 },
            PHASE_ALL,
          );
          return target === e2;
        },
      },
    );

    expect(outer.count).toBe(1);
    expect(outer.targetAt(0)).toBe(e2);
    expect(outer.normalX(0)).toBeCloseTo(-1, 6);
    expect(nested.value?.count).toBe(1);
    expect(nested.value?.targetAt(0)).toBe(e3);
    expect(nested.value?.normalX(0)).toBeCloseTo(1, 6);
  });
});

function randomShape(nextFloat: () => number, kindIdx: number): VolumeShape {
  switch (kindIdx) {
    case 0:
      return { shape: "sphere", radius: nextFloat() < 0.1 ? 0 : nextFloat() * 12 };
    case 1:
      return { shape: "cylinder", radius: nextFloat() * 10, halfHeight: nextFloat() * 8 };
    case 2: {
      const inner = nextFloat() * 5;
      return { shape: "annulus", innerRadius: inner, outerRadius: inner + nextFloat() * 8, halfHeight: nextFloat() * 6 };
    }
    case 3:
      return { shape: "obb", halfX: nextFloat() * 10, halfY: nextFloat() * 6, halfZ: nextFloat() * 10 };
    case 4:
      return { shape: "corridor", length: nextFloat() * 15, halfWidth: nextFloat() * 6, halfHeight: nextFloat() * 6 };
    case 5:
      return { shape: "cone", radius: nextFloat() * 12, halfAngleRad: nextFloat() * Math.PI, halfHeight: nextFloat() * 6 };
    default:
      return { shape: "capsule", halfHeight: nextFloat() * 8, radius: nextFloat() * 6, pitch: (nextFloat() - 0.5) * Math.PI * 2 };
  }
}

function makeOrderHooks(log: string[]) {
  return {
    onActionStart: (): void => {},
    onActionEnd: (e: EntityId): void => { log.push(`end:${String(e)}`); },
    onEnter: (e: EntityId): void => { log.push(`enter:${String(e)}`); },
    onActive: (e: EntityId): void => { log.push(`active:${String(e)}`); },
    onExit: (e: EntityId): void => { log.push(`exit:${String(e)}`); },
  };
}

describe("spatial.ts P0-2: conservative AABB reject property test vs brute-force volumeContainsPoint", () => {

  test("matches brute-force volumeContainsPoint identically (same contacts & order) across random shapes, yaw, pitch, and exact boundary points", () => {
    const rng = makeSimClock({ fixedDt: 1 / 60, seed: 1337 }).stream("prop");
    const w = makeWorld({ capacity: 128 });
    const count = 80;
    const ids: EntityId[] = [];
    const pts: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [];

    // Seed entities with random positions plus exact boundary/zero/axis coordinates
    const xCol = w.write(Transform.fields.x);
    const yCol = w.write(Transform.fields.y);
    const zCol = w.write(Transform.fields.z);
    for (let i = 0; i < count; i += 1) {
      const e = w.spawn();
      ids.push(e);
      const s = w.slotOf(e);
      const px = i < 10 ? (i - 5) * 2 : (rng.nextFloat() - 0.5) * 30;
      const py = i < 10 ? 0 : (rng.nextFloat() - 0.5) * 16;
      const pz = i < 10 ? (i % 3) * 2 : (rng.nextFloat() - 0.5) * 30;
      pts.push({ x: px, y: py, z: pz });
      if (s !== undefined) {
        xCol.set(s, px);
        yCol.set(s, py);
        zCol.set(s, pz);
      }
    }

    // Place exact boundary points for a rotated OBB, sphere, corridor, cone, capsule, cylinder, annulus
    const boundaryPts: ReadonlyArray<readonly [number, number, number]> = [
      [5, 0, 0],
      [-5, 0, 0],
      [0, 5, 0],
      [0, 0, 5],
      [3, 4, 0],
      [3, 0, 4],
      [1e-165, 0, 0],
      [Math.SQRT1_2 * 5, 0, Math.SQRT1_2 * 5],
    ];
    for (const [bx, by, bz] of boundaryPts) {
      const e = w.spawn();
      ids.push(e);
      pts.push({ x: bx, y: by, z: bz });
      const s = w.slotOf(e);
      if (s !== undefined) {
        xCol.set(s, bx);
        yCol.set(s, by);
        zCol.set(s, bz);
      }
    }

    // Test 140 random volumes across all 7 shapes (20 per shape) + exact boundary checks
    const testVolumes: SpatialVolume[] = [
      { shape: { shape: "sphere", radius: 5 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 },
      { shape: { shape: "sphere", radius: 0 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 },
      { shape: { shape: "obb", halfX: 5, halfY: 5, halfZ: 5 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: Math.PI / 4 },
      { shape: { shape: "corridor", length: 5, halfWidth: 5, halfHeight: 5 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: Math.PI / 4 },
      { shape: { shape: "cylinder", radius: 5, halfHeight: 5 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 },
      { shape: { shape: "annulus", innerRadius: 5, outerRadius: 5, halfHeight: 5 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 },
      { shape: { shape: "cone", radius: 5, halfAngleRad: Math.PI / 4, halfHeight: 5 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: Math.PI / 4 },
      { shape: { shape: "capsule", halfHeight: 3, radius: 2, pitch: Math.PI / 3 }, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 1.1 },
    ];
    for (let trial = 0; trial < 140; trial += 1) {
      const shape = randomShape(() => rng.nextFloat(), trial % 7);
      const ox = (rng.nextFloat() - 0.5) * 16;
      const oy = (rng.nextFloat() - 0.5) * 8;
      const oz = (rng.nextFloat() - 0.5) * 16;
      const yaw = (rng.nextFloat() - 0.5) * Math.PI * 4;
      testVolumes.push({ shape, anchor: { kind: "world", x: ox, y: oy, z: oz }, yaw });
    }

    for (const vol of testVolumes) {
      const origin = vol.anchor.kind === "world" ? { x: vol.anchor.x, y: vol.anchor.y, z: vol.anchor.z } : { x: 0, y: 0, z: 0 };
      const expected: EntityId[] = [];
      for (let i = 0; i < ids.length; i += 1) {
        const pt = pts[i];
        const id = ids[i];
        if (pt !== undefined && id !== undefined && volumeContainsPoint(vol, origin, pt)) {
          expected.push(id);
        }
      }
      const view = w.queryContacts(vol, PHASE_ALL);
      const actual: EntityId[] = [];
      for (let k = 0; k < view.count; k += 1) actual.push(view.targetAt(k));
      expect(actual).toEqual(expected);
    }
  });
});

describe("TargetLimitPool per-entity index & canonical hash", () => {
  test("enforces per-target limits, clears per-window/per-entity independently, and hashes canonically regardless of insertion order", () => {
    const act = defineAction({
      id: "swing",
      duration: 6,
      windows: [
        { key: "w0", fromTick: 0, toTick: 3, limitPerTarget: 2 },
        { key: "w1", fromTick: 0, toTick: 5, limitPerTarget: 1 },
      ],
    });
    const noopHooks = {
      onActionStart: (): void => {},
      onActionEnd: (): void => {},
      onEnter: (): void => {},
      onActive: (): void => {},
      onExit: (): void => {},
    };

    const rtA = makeActionRuntime([act], noopHooks, 16);
    const rtB = makeActionRuntime([act], noopHooks, 16);
    const e1 = entityId(1);
    const e2 = entityId(2);
    const t1 = entityId(10);
    const t2 = entityId(20);
    const t3 = entityId(30);

    rtA.start(e1, "swing", simTick(0));
    rtA.start(e2, "swing", simTick(0));
    rtA.advance(simTick(0));

    rtB.start(e2, "swing", simTick(0));
    rtB.start(e1, "swing", simTick(0));
    rtB.advance(simTick(0));

    // Record in completely opposite orders on A vs B
    expect(rtA.recordWindowTarget(e1, 0, t1)).toBe(true);
    expect(rtA.recordWindowTarget(e1, 0, t1)).toBe(true);
    expect(rtA.recordWindowTarget(e1, 0, t1)).toBe(false); // max 2 reached
    expect(rtA.recordWindowTarget(e1, 0, t2)).toBe(true);
    expect(rtA.recordWindowTarget(e1, 1, t3)).toBe(true);
    expect(rtA.recordWindowTarget(e2, 0, t3)).toBe(true);

    expect(rtB.recordWindowTarget(e2, 0, t3)).toBe(true);
    expect(rtB.recordWindowTarget(e1, 1, t3)).toBe(true);
    expect(rtB.recordWindowTarget(e1, 0, t2)).toBe(true);
    expect(rtB.recordWindowTarget(e1, 0, t1)).toBe(true);
    expect(rtB.recordWindowTarget(e1, 0, t1)).toBe(true);

    const ents = new Uint32Array([1, 2]);
    const scratch = new DataView(new ArrayBuffer(8));
    expect(rtA.hashState(FNV_OFFSET_BASIS, ents, scratch)).toBe(rtB.hashState(FNV_OFFSET_BASIS, ents, scratch));

    // The unordered combine must still tell apart two records that only swapped targets between entities.
    const swapA = makeActionRuntime([act], noopHooks, 16);
    const swapB = makeActionRuntime([act], noopHooks, 16);
    for (const rt of [swapA, swapB]) {
      rt.start(e1, "swing", simTick(0));
      rt.start(e2, "swing", simTick(0));
      rt.advance(simTick(0));
    }
    for (let a = 1; a <= 64; a += 1) {
      const b = a ^ 1;
      if (b === 0) continue;
      swapA.start(e1, "swing", simTick(1));
      swapB.start(e1, "swing", simTick(1));
      swapA.start(e2, "swing", simTick(1));
      swapB.start(e2, "swing", simTick(1));
      swapA.advance(simTick(2));
      swapB.advance(simTick(2));
      swapA.recordWindowTarget(e1, 0, entityId(a));
      swapA.recordWindowTarget(e2, 0, entityId(b));
      swapB.recordWindowTarget(e1, 0, entityId(b));
      swapB.recordWindowTarget(e2, 0, entityId(a));
      expect(swapA.hashState(FNV_OFFSET_BASIS, ents, scratch)).not.toBe(swapB.hashState(FNV_OFFSET_BASIS, ents, scratch));
    }

    // Advancing to tick 3 exits window 0 (clearing w0 records only) while keeping w1 records intact!
    rtA.advance(simTick(3));
    expect(rtA.recordWindowTarget(e1, 1, t3)).toBe(false); // w1 still open and still at max 1!

    // Cancelling e1 clears only e1's records and recycles nodes; e2's w1 record stays valid
    rtA.cancel(e1, simTick(3));
    expect(rtA.recordWindowTarget(e2, 1, t3)).toBe(true);
    expect(rtA.recordWindowTarget(e2, 1, t3)).toBe(false);
  });
});

describe("Column views (shared read/write implementation & validation)", () => {
  test("shares get implementation, exposes no set on read view, and preserves validation errors", () => {
    const Sample = Component.define("sample", {
      f32: Col.f32,
      f64: Col.f64,
      i32: Col.i32,
      u32: Col.u32,
      u16: Col.u16,
      u8: Col.u8,
      ent: Col.entity,
      v3: Col.vec3,
    });
    const w = makeWorld({ plugins: [Plugin.make({ id: "col_test", components: [Sample] })] });
    const e = w.spawn();
    w.attach(e, Sample);
    const s = w.slotOf(e);
    expect(s).toBeDefined();
    if (s === undefined) return;

    const rF64 = w.read(Sample.fields.f64);
    const wF64 = w.write(Sample.fields.f64);
    expect("set" in rF64).toBe(false);
    expect(rF64.length).toBe(1);
    expect(wF64.length).toBe(1);

    wF64.set(s, -0);
    expect(Object.is(rF64.get(s), 0)).toBe(true);
    wF64.set(s, 42.5);
    expect(rF64.get(s)).toBe(42.5);

    const wV3 = w.write(Sample.fields.v3);
    wV3.set(s, 1, 0);
    wV3.set(s, 2, 1);
    wV3.set(s, 3, 2);
    expect(w.read(Sample.fields.v3).get(s, 2)).toBe(3);

    expect(() => rF64.get(denseSlot(1))).toThrow(RangeError);
    expect(() => wF64.set(denseSlot(1), 1)).toThrow(RangeError);
    expect(() => wV3.get(s, 3)).toThrow(RangeError);
    expect(() => wV3.set(s, 1, -1)).toThrow(RangeError);
    expect(() => wF64.set(s, Number.NaN)).toThrow(RangeError);
    expect(() => wF64.set(s, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => w.write(Sample.fields.f32).set(s, 1e39)).toThrow(RangeError);
    expect(() => w.write(Sample.fields.u8).set(s, 256)).toThrow(RangeError);
    expect(() => w.write(Sample.fields.u16).set(s, -1)).toThrow(RangeError);
    expect(() => w.write(Sample.fields.i32).set(s, 0x8000_0000)).toThrow(RangeError);
    expect(() => w.write(Sample.fields.u32).set(s, -1)).toThrow(RangeError);
    expect(() => w.write(Sample.fields.ent).set(s, -1)).toThrow(RangeError);
  });
});

describe("ActionRuntime P1 #2, #12 & contract 6, 7: expire, start after advance -> tick+1, ascending EntityId order", () => {
  test("window [0, 1) on a system-started action yields enter+active then exit, identical to an intent-started action", () => {
    const pulse = defineAction({
      id: "pulse",
      duration: 1,
      windows: [{ key: "win", fromTick: 0, toTick: 1 }],
    });

    const intentLog: string[][] = [];
    const sysLog: string[][] = [];

    const recordIntent = System.define({
      id: "rec_intent",
      phase: 1,
      owns: [],
      reads: [],
      run(w): void {
        const tickEvents: string[] = [];
        for (let i = 0; i < w.windowEvents.count; i += 1) tickEvents.push(w.windowEvents.phaseAt(i));
        intentLog.push(tickEvents);
      },
    });

    const startAndRecord = System.define({
      id: "start_and_rec",
      phase: 1,
      owns: [],
      reads: [],
      run(w): void {
        const tickEvents: string[] = [];
        for (let i = 0; i < w.windowEvents.count; i += 1) tickEvents.push(w.windowEvents.phaseAt(i));
        sysLog.push(tickEvents);
        if (w.clock.tick === 0) {
          const q = w.query({ all: [Transform] });
          if (q.count > 0) w.actions.start(q.entityAt(0), "pulse", w.clock.tick);
        }
      },
    });

    const wIntent = makeWorld({ plugins: [Plugin.make({ id: "pi", actions: [pulse], systems: [recordIntent] })] });
    const ei = wIntent.spawn();
    wIntent.possess(controllerId(1), ei);
    wIntent.intents.push({
      tick: simTick(1),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "pulse", pressed: true },
    });

    const wSys = makeWorld({ plugins: [Plugin.make({ id: "ps", actions: [pulse], systems: [startAndRecord] })] });
    wSys.spawn();

    for (let t = 0; t < 4; t += 1) {
      wIntent.step();
      wSys.step();
    }

    expect(intentLog).toEqual([[], ["enter", "active"], ["exit"], []]);
    expect(sysLog).toEqual([[], ["enter", "active"], ["exit"], []]);
  });

  test("a point window at local tick === duration still fires on the expiry tick, before the buffered restart", () => {
    const log: string[] = [];
    const act = defineAction({
      id: "swing",
      duration: 3,
      windows: [
        { key: "body", fromTick: 0, toTick: 3 },
        { key: "tail", fromTick: 3, toTick: 3 },
      ],
    });
    const rt = makeActionRuntime([act], {
      onActionStart: () => log.push("start"),
      onActionEnd: () => log.push("end"),
      onEnter: (_e, _a, w) => log.push(`enter ${w.key}`),
      onActive: () => {},
      onExit: (_e, _a, w) => log.push(`exit ${w.key}`),
    });
    const e = entityId(1);
    rt.start(e, "swing", simTick(0));
    for (let t = 0; t < 3; t += 1) {
      rt.expire(simTick(t));
      rt.advance(simTick(t));
    }
    rt.expire(simTick(3));
    expect(rt.isActive(e)).toBe(false);
    rt.start(e, "swing", simTick(3));
    expect(log).toEqual(["start", "enter body", "exit body", "enter tail", "exit tail", "end", "start"]);
  });

  test("advance and expire always iterate in ascending EntityId order regardless of action start order", () => {
    const act = defineAction({
      id: "swing",
      duration: 2,
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const orderA: string[] = [];
    const orderB: string[] = [];

    const rtA = makeActionRuntime([act], makeOrderHooks(orderA), 16);
    const rtB = makeActionRuntime([act], makeOrderHooks(orderB), 16);

    // Start in reverse EntityId order on A vs ascending order on B
    rtA.start(entityId(5), "swing", simTick(0));
    rtA.start(entityId(2), "swing", simTick(0));
    rtA.start(entityId(9), "swing", simTick(0));
    rtA.start(entityId(1), "swing", simTick(0));

    rtB.start(entityId(1), "swing", simTick(0));
    rtB.start(entityId(2), "swing", simTick(0));
    rtB.start(entityId(5), "swing", simTick(0));
    rtB.start(entityId(9), "swing", simTick(0));

    for (let t = 0; t <= 2; t += 1) {
      rtA.expire(simTick(t));
      rtA.advance(simTick(t));
      rtB.expire(simTick(t));
      rtB.advance(simTick(t));
    }

    expect(orderA).toEqual(orderB);
    expect(orderA.slice(0, 8)).toEqual([
      "enter:1", "active:1",
      "enter:2", "active:2",
      "enter:5", "active:5",
      "enter:9", "active:9",
    ]);
    expect(orderA.slice(-8)).toEqual([
      "exit:1", "end:1",
      "exit:2", "end:2",
      "exit:5", "end:5",
      "exit:9", "end:9",
    ]);
  });
});

describe("P1 #7 & #8: paused queries never grow arenas, and despawn invalidates old views", () => {
  test("thousands of queries outside step() never grow queryArena or contact arena and keep views valid until step/despawn", () => {
    const store = makeEcsStore(16);
    const stats = makeStatStore(compileStatGraph([], []), []);
    const spatial = makeSpatialIndex(store);
    const e1 = spawnEcsEntity(store, stats);
    const e2 = spawnEcsEntity(store, stats);
    store.transform.x[0] = 1;
    store.transform.x[1] = 2;

    const initialArenaLen = store.queryArena.length;
    const firstQueryView = runEcsQuery(store, { all: [Transform] });
    const firstContactView = spatial.queryEntityContacts(e1, { shape: "sphere", radius: 5 }, PHASE_ALL);

    for (let i = 0; i < 3000; i += 1) {
      const q = runEcsQuery(store, { all: [Transform] });
      expect(q.count).toBe(2);
      const c = spatial.queryEntityContacts(e1, { shape: "sphere", radius: 5 }, PHASE_ALL);
      expect(c.count).toBe(2);
    }

    expect(store.queryArena.length).toBe(initialArenaLen);
    expect(store.queryTop).toBe(0);
    // Previously obtained views stay valid until step()/despawn()
    expect(firstQueryView.count).toBe(2);
    expect(firstQueryView.entityAt(0)).toBe(e1);
    expect(firstQueryView.entityAt(1)).toBe(e2);
    expect(firstContactView.count).toBe(2);
    expect(firstContactView.targetAt(1)).toBe(e2);

    // Next step invalidates both
    resetEcsQueryArena(store);
    spatial.resetContacts();
    expect(() => firstQueryView.count).toThrow(/step\(\).*despawn\(\)/u);
    expect(() => firstContactView.count).toThrow(/step\(\).*despawn\(\)/u);
  });

  test("despawn bumps epoch so stale EntityQueryView and ContactView throw stale error instead of Invalid EntityId: 0", () => {
    const w = makeWorld({ capacity: 8 });
    const e1 = w.spawn();
    const e2 = w.spawn();
    const qView = w.query({ all: [Transform] });
    const cView = w.queryEntityContacts(e1, { shape: "sphere", radius: 5 }, PHASE_ALL);
    expect(qView.count).toBe(2);
    expect(cView.count).toBe(2);

    w.despawn(e2);

    expect(() => qView.count).toThrow(/step\(\).*despawn\(\)/u);
    expect(() => qView.entityAt(1)).toThrow(/step\(\).*despawn\(\)/u);
    expect(() => qView.slotAt(0)).toThrow(/step\(\).*despawn\(\)/u);
    expect(() => cView.count).toThrow(/step\(\).*despawn\(\)/u);
    expect(() => cView.targetAt(1)).toThrow(/step\(\).*despawn\(\)/u);
  });
});

describe("P1 #15: lazy memoized snapshot.stateHash & exact direct typed-array hashing", () => {
  test("memoizes stateHash on first read and throws RangeError if first read after step() or despawn()", () => {
    const w = makeWorld({ capacity: 8 });
    const e1 = w.spawn();
    w.spawn();

    // First read before step memoizes and survives subsequent steps
    const snap1 = w.snapshot();
    const h1 = snap1.stateHash;
    w.step();
    expect(snap1.stateHash).toBe(h1);

    // Unread snapshot throws RangeError if read after step()
    const snap2 = w.snapshot();
    w.step();
    expect(() => snap2.stateHash).toThrow(RangeError);

    // Unread snapshot throws RangeError if read after despawn()
    const snap3 = w.snapshot();
    w.despawn(e1);
    expect(() => snap3.stateHash).toThrow(RangeError);
  });

  test("direct typed-array hashSnapshotColumns matches reference byte-by-byte FNV-1a across all kinds, -0, NaN, and Bun === Node", () => {
    const tick = simTick(42);
    const entities = new Uint32Array([1, 2, 3]);
    const f64 = new Float64Array([0, -0, Number.NaN]);
    const f64Vals = new Float64Array([1.25, -3.5, 1e100]);
    const u32 = new Uint32Array([0, 7, 0xffff_ffff]);
    const i32 = new Int32Array([-123456, 0, 99999]);
    const f32 = new Float32Array([0, 1.5, -0.25]);
    const u16 = new Uint16Array([0, 512, 65535]);
    const u8 = new Uint8Array([0, 42, 255]);

    const cols = [
      { name: "a_f64_edge", data: f64, length: 3 },
      { name: "b_f64_vals", data: f64Vals, length: 3 },
      { name: "c_u32", data: u32, length: 3 },
      { name: "d_i32", data: i32, length: 3 },
      { name: "e_f32", data: f32, length: 3 },
      { name: "f_u16", data: u16, length: 3 },
      { name: "g_u8", data: u8, length: 3 },
    ];

    // Reference computation using DataView fnvMixF64
    const dv = new DataView(new ArrayBuffer(8));
    const seed = fnvMixU32(fnvMixU53(fnvMixU32(FNV_OFFSET_BASIS, FNV_OFFSET_BASIS), tick), 3);
    const withEntities = entities.reduce((h, ent) => fnvMixU32(h, ent), seed);
    const ref = cols.reduce(
      (h, c) =>
        Array.from(c.data).reduce(
          (acc, v) => fnvMixF64(acc, v, dv),
          fnvMixU32(fnvMixString(h, c.name), c.length),
        ),
      withEntities,
    );

    const bunHash = hashSnapshotColumns(tick, 3, entities, cols);
    expect(bunHash).toBe(stateHash(ref));

    // Cross-engine Node V8 bit-identity check
    const script = [
      `import { simTick } from "${import.meta.dir}/../src/protocol/ids.ts";`,
      `import { hashSnapshotColumns } from "${import.meta.dir}/../src/protocol/snapshot.ts";`,
      "const entities = new Uint32Array([1, 2, 3]);",
      "const cols = [",
      '  { name: "a_f64_edge", data: new Float64Array([0, -0, Number.NaN]), length: 3 },',
      '  { name: "b_f64_vals", data: new Float64Array([1.25, -3.5, 1e100]), length: 3 },',
      '  { name: "c_u32", data: new Uint32Array([0, 7, 0xffff_ffff]), length: 3 },',
      '  { name: "d_i32", data: new Int32Array([-123456, 0, 99999]), length: 3 },',
      '  { name: "e_f32", data: new Float32Array([0, 1.5, -0.25]), length: 3 },',
      '  { name: "f_u16", data: new Uint16Array([0, 512, 65535]), length: 3 },',
      '  { name: "g_u8", data: new Uint8Array([0, 42, 255]), length: 3 },',
      "];",
      "console.log(String(hashSnapshotColumns(simTick(42), 3, entities, cols)));",
    ].join("\n");
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(Number(new TextDecoder().decode(proc.stdout).trim())).toBe(bunHash);
  });
});

describe("StatStore lazy eval & RefTagSet incremental bits / cached cancel rules", () => {
  test("StatStore evaluates lazily on get/getByIndex and drops deleted methods", () => {
    const graph = compileStatGraph([{ name: "a", base: 10 }, { name: "b", base: 5 }], [{ from: "a", to: "b" }]);
    const stats = makeStatStore(graph, [{ name: "a", base: 10 }, { name: "b", base: 5 }]);
    const e = entityId(1);
    stats.ensure(e);
    expect("evaluate" in stats).toBe(false);
    expect("evaluateAll" in stats).toBe(false);
    expect("setLocal" in stats).toBe(false);
    expect("removeModifier" in stats).toBe(false);
    expect("order" in graph).toBe(false);

    expect(stats.get(e, "a")).toBe(10);
    stats.setBase(e, "a", 20);
    const buff = lit({ source: "buff", stat: "a", kind: "flat", value: 5 });
    stats.addModifier(e, buff, 7);
    stats.addModifier(e, buff);
    expect(stats.getByIndex(e, 0)).toBe(30);
    stats.removeModifiers(e, 7);
    expect(stats.get(e, "a")).toBe(25);
  });

  test("RefTagSet updates bits incrementally on acquire/release and caches cancel rules", () => {
    const graph = compileTagGraph(["child", "parent", "stopper"], [["child", "parent"]]);
    expect("order" in graph).toBe(false);
    const tags = makeRefTagSet(graph);
    expect("add" in tags).toBe(false);
    expect("clear" in tags).toBe(false);

    const e = entityId(1);
    const childBit = graph.bitOf("child");
    const stopperBit = graph.bitOf("stopper");
    const g1 = tags.acquireBit(e, childBit);
    const g2 = tags.acquireBit(e, childBit);
    expect(tags.has(e, "child")).toBe(true);
    expect(tags.has(e, "parent")).toBe(true);

    // Releasing 1 of 2 refs keeps bits intact
    tags.releaseBit(e, childBit, g1);
    expect(tags.has(e, "child")).toBe(true);
    expect(tags.has(e, "parent")).toBe(true);

    // Releasing last ref clears both child and implied parent
    tags.releaseBit(e, childBit, g2);
    expect(tags.has(e, "child")).toBe(false);
    expect(tags.has(e, "parent")).toBe(false);

    // Cancel rules fire across repeated calls with cached compiled bits
    const rules: ReadonlyArray<InteractionRule> = [{ when: "stopper", target: "parent", kind: "cancels" }];
    const cancelled: number[] = [];
    tags.acquireBit(e, childBit);
    tags.applyRules(e, rules, (bit) => { cancelled.push(bit); });
    expect(cancelled).toEqual([]);
    expect(tags.has(e, "child")).toBe(true);

    tags.acquireBit(e, stopperBit);
    tags.applyRules(e, rules, (bit) => { cancelled.push(bit); });
    expect(cancelled).toEqual([graph.bitOf("parent")]);
    expect(tags.has(e, "child")).toBe(false);
    expect(tags.has(e, "parent")).toBe(false);
    expect(tags.has(e, "stopper")).toBe(true);
    expect(phaseMask(0)).toBe(1);
  });
});

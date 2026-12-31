import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { cueBinding } from "kairos/protocol/cue";
import { controllerId, entityId, lit, seqNo, simTick, socketId } from "kairos/protocol/ids";
import { phaseMask } from "kairos/protocol/phase";
import {
  compileProfile,
  defineAction,
  definePatch,
  makeActionRuntime,
  PATCH_PHASE_BASE,
  PATCH_PHASE_CONTACT,
  PATCH_PHASE_DELIVERY,
  PATCH_PHASE_EFFECTS,
  PATCH_PHASE_VOLUME,
} from "kairos/sim/actions";
import { makeSimClock } from "kairos/sim/clock";
import { Col, Component, denseSlot, Transform } from "kairos/sim/columns";
import { compileSequenceGraph, makeIntentScheduler } from "kairos/sim/intents";
import { Plugin } from "kairos/sim/plugin";
import { Room, RoomStepError } from "kairos/sim/room";
import { compileStatGraph, makeStatStore } from "kairos/sim/stats";
import { System, type ValidateDisjoint } from "kairos/sim/system";
import { canAddTag, compileTagGraph, makeRefTagSet } from "kairos/sim/tags";
import { makeWorld } from "kairos/sim/world";
import { runSharedWorldHashes } from "./_determinism_fixture.ts";

const Body = Component.define("body", {
  f: Col.f32,
  x: Col.f64,
  vel: Col.vec3,
  flags: Col.u8,
  delta: Col.i32,
});
const Marker = Component.define("marker", { weight: Col.f64 });
const Motion = Component.define("motion", { vx: Col.f64 });

function proveOverlapRejected(): void {
  // @ts-expect-error overlapping owns and reads must fail ValidateDisjoint in tsrs
  System.define({
    id: "bad_overlap",
    phase: 1,
    owns: [Body.fields.x],
    reads: [Body.fields.x],
    run: () => {},
  });
}

describe("kairos/sim unified ECS (32nd component bit 31, nested queries, identity, strict scoped SystemView)", () => {
  test("matches the 32nd component (bit 31), supports nested queries safely, enforces component identity, and guards spatial reads", () => {
    const ok: ValidateDisjoint<"a", "b"> = true;
    expect(ok).toBe(true);
    expect(typeof proveOverlapRejected).toBe("function");

    // 32 components total (Transform = bit 0, c1..c31 = bits 1..31) — bit 31 MUST match query()!
    const extraComps = Array.from({ length: 31 }, (_, i) => Component.define(`c_${String(i + 1)}`, { v: Col.u8 }));
    const c31 = extraComps[30];
    expect(c31).toBeDefined();
    const w32 = makeWorld({ plugins: [Plugin.make({ id: "p32", components: extraComps })] });
    const e32 = w32.spawn();
    if (c31 !== undefined) {
      w32.attach(e32, c31);
      expect(w32.has(e32, c31)).toBe(true);
      const q31 = w32.query({ all: [c31] });
      expect(q31.count).toBe(1);
      expect(q31.entityAt(0)).toBe(e32);
    }

    // Duplicate "transform" or "stat.*" component name MUST throw
    expect(() => Component.define("stat.foo", { v: Col.f64 })).toThrow(RangeError);
    const FakeTransform = Component.define("transform", { extra: Col.f64 });
    expect(() => makeWorld({ plugins: [Plugin.make({ id: "fake_tx", components: [FakeTransform] })] })).toThrow(RangeError);

    // Nested query() up to ring size works without corrupting outer loop, and stale view throws!
    const world = makeWorld({ capacity: 2, plugins: [Plugin.make({ id: "ecs", components: [Body, Marker] })] });
    const e1 = world.spawn();
    const e2 = world.spawn();
    const e3 = world.spawn();
    const e4 = world.spawn();
    for (const id of [e1, e2, e3, e4]) world.attach(id, Body);
    world.attach(e2, Marker);

    const outer = world.query({ all: [Body] });
    let visited = 0;
    for (let i = 0; i < outer.count; i += 1) {
      const inner = world.query({ all: [Body, Marker] });
      expect(inner.count).toBe(1);
      expect(outer.entityAt(i)).toBeGreaterThanOrEqual(1);
      visited += 1;
    }
    expect(visited).toBe(4);

    // After world.step() resets the tick arena, outer becomes stale and throws immediately!
    world.step();
    expect(() => outer.count).toThrow(RangeError);

    // Live columns across grow/despawn & strict range validation
    const xCol = world.write(Body.fields.x);
    const flagsCol = world.write(Body.fields.flags);
    expect(() => { flagsCol.set(denseSlot(0), 256); }).toThrow(RangeError);
    expect(() => { world.write(Body.fields.f).set(denseSlot(0), 1e39); }).toThrow(RangeError);
    xCol.set(denseSlot(0), 10);
    xCol.set(denseSlot(3), 40);
    world.despawn(e1);
    expect(xCol.length).toBe(3);
    expect(xCol.get(denseSlot(0))).toBe(40);
    expect(world.entityAt(denseSlot(0))).toBe(e4);
    expect(() => { world.detach(e2, Transform); }).toThrow(RangeError);

    // Dual writers AND reader+writer in same phase MUST throw
    expect(() =>
      makeWorld({
        plugins: [
          Plugin.make({
            id: "rw",
            components: [Body],
            systems: [
              System.define({ id: "w", phase: 1, owns: [Body.fields.x], reads: [], run: () => {} }),
              System.define({ id: "r", phase: 1, owns: [], reads: [Body.fields.x], run: () => {} }),
            ],
          }),
        ],
      }),
    ).toThrow(RangeError);

    // Spatial queries inside a system WITHOUT declaring Transform.{x,y,z,yaw} in reads/owns MUST throw!
    const wSpatialGuard = makeWorld({
      plugins: [
        Plugin.make({
          id: "sp_guard",
          systems: [
            System.define({
              id: "sneaky_spatial",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                v.queryContacts({ shape: { shape: "sphere", radius: 5 }, anchor: lit({ kind: "world", x: 0, y: 0, z: 0 }), yaw: 0 }, phaseMask(0));
              },
            }),
          ],
        }),
      ],
    });
    expect(() => { wSpatialGuard.step(); }).toThrow(RangeError);
  });
});

describe("kairos/sim/clock (full-period Mulberry32)", () => {
  test("maintains immutable seed and 100k-step full-period Mulberry32 without cycling", () => {
    const clock = makeSimClock({ fixedDt: 1 / 60, seed: 42 });
    expect(clock.seed).toBe(42);
    expect(clock.fixedDt).toBeCloseTo(1 / 60, 10);

    const rng = clock.stream("period_check");
    const initialState = rng.state();
    for (let i = 0; i < 100_000; i += 1) {
      rng.nextU32();
      expect(rng.state()).not.toBe(initialState);
    }
  });
});

describe("kairos/sim/spatial (flat f64 Transform, defensive sockets, nested contact queries)", () => {
  test("resolves sockets safely, supports nested contact queries, and routes cues via emitContactAt", () => {
    const world = makeWorld({ plugins: [Plugin.make({ id: "sp", tags: ["solid", "evading"] })] });
    const src = world.spawn();
    const t1 = world.spawn();
    const t2 = world.spawn();
    const p0 = phaseMask(0);
    for (const id of [src, t1, t2]) world.spatial.setPhase(id, p0);

    const setPose = (e: typeof src, x: number, y: number, z: number, yaw: number): void => {
      const s = world.slotOf(e);
      if (s === undefined) return;
      world.write(Transform.fields.x).set(s, x);
      world.write(Transform.fields.y).set(s, y);
      world.write(Transform.fields.z).set(s, z);
      world.write(Transform.fields.yaw).set(s, yaw);
    };
    setPose(src, 0, 0, 0, 0);
    setPose(t1, 0, 0, 3, 0);
    setPose(t2, 0, 0, 2, 0);
    world.addTag(t1, "solid");
    world.addTag(t2, "evading");

    // Socket offset must be defensively copied (mutating caller object cannot mutate sim state!)
    const mutableOffset = { x: 0, y: 0, z: 1 };
    world.spatial.setSocket(src, socketId("tip"), mutableOffset);
    mutableOffset.z = 999;
    const pos = new Float64Array(3);
    world.spatial.socketPosition(src, socketId("tip"), pos);
    expect(pos[2]).toBeCloseTo(1, 6);

    // Nested contact queries do NOT corrupt outer ContactView!
    const outerContacts = world.queryEntityContacts(src, { shape: "cone", radius: 5, halfAngleRad: Math.PI / 4, halfHeight: 1 }, p0, { excludeSource: src });
    expect(outerContacts.count).toBe(2);
    const seenTargets: number[] = [];
    for (let i = 0; i < outerContacts.count; i += 1) {
      const target = outerContacts.targetAt(i);
      const innerContacts = world.queryEntityContacts(target, { shape: "sphere", radius: 0.5 }, p0, { excludeSource: target });
      expect(innerContacts.count).toBe(0);
      seenTargets.push(target);
      const contactCue = cueBinding("on_event", "contact", "vfx.contact");
      const evadeCue = cueBinding("on_event", "evade", "vfx.evade");
      world.cues.emitContactAt(world.tags.has(target, "evading") ? evadeCue : contactCue, src, outerContacts, i);
    }
    expect(seenTargets).toEqual([t1, t2]);
    expect(world.cues.count).toBe(2);
  });
});

describe("kairos/sim/tags, stats & complete StateHash (leases + profile content + modifiers + intents)", () => {
  test("compiles DAGs, hashes tag leases, action profile content, raw stat modifiers, and pending intents", () => {
    const graph = compileTagGraph(["active", "bound", "muted"], [["bound", "active"]]);
    const tags = makeRefTagSet(graph);
    const e = entityId(1);
    const rules = lit([
      { when: "muted", target: "active", kind: "cancels" },
      { when: "muted", target: "active", kind: "blocks" },
    ]);
    const l1 = tags.add(e, "bound");
    expect(tags.has(e, "active")).toBe(true);
    const muted = tags.add(e, "muted");
    tags.applyRules(e, rules);
    expect(tags.has(e, "active")).toBe(false);
    expect(l1.revoked).toBe(true);
    expect(canAddTag(tags, graph, e, "bound", rules)).toBe(false);
    muted.revoke();

    // MUST-FIX #4: StateHash distinguishes action-scoped lease vs manual lease even with identical tag count!
    const actDef = defineAction({ id: "a", duration: 6, grantTags: ["T"], windows: [{ key: "w", fromTick: 0, toTick: 4 }] });
    const wLeaseA = makeWorld({ plugins: [Plugin.make({ id: "l", tags: ["T"], actions: [actDef] })] });
    const wLeaseB = makeWorld({ plugins: [Plugin.make({ id: "l", tags: ["T"], actions: [actDef] })] });
    const ea = wLeaseA.spawn();
    const eb = wLeaseB.spawn();
    wLeaseA.actions.start(ea, "a", simTick(0)); // holds action lease on T (revokes on end!)
    wLeaseB.actions.start(eb, "a", simTick(0));
    // Cancel action in both? No: start in A (lease on T), manual tag in B with no action lease on T (using alt action without grantTags)
    const noGrant = compileProfile([defineAction({ id: "a", duration: 6, windows: [{ key: "w", fromTick: 0, toTick: 4 }] })], []);
    wLeaseB.actions.cancel(eb, simTick(0));
    wLeaseB.actions.setProfile(eb, noGrant);
    wLeaseB.actions.start(eb, "a", simTick(0));
    wLeaseB.addTag(eb, "T");
    expect(wLeaseA.tags.count(ea, "T")).toBe(1);
    expect(wLeaseB.tags.count(eb, "T")).toBe(1);
    expect(wLeaseA.snapshot().stateHash).not.toBe(wLeaseB.snapshot().stateHash);

    // MUST-FIX #5: StateHash distinguishes action profile CONTENT even when patch IDs are identical!
    const baseAct = defineAction({ id: "strike", duration: 16, lockTicks: 4, windows: [{ key: "w", fromTick: 2, toTick: 6 }] });
    const prof1 = compileProfile([baseAct], [definePatch({ id: "same_id", actionId: "strike", phase: PATCH_PHASE_BASE, durationDelta: 1 })]);
    const prof2 = compileProfile([baseAct], [definePatch({ id: "same_id", actionId: "strike", phase: PATCH_PHASE_BASE, durationDelta: 50 })]);
    const wP1 = makeWorld({ plugins: [Plugin.make({ id: "p", actions: [baseAct] })] });
    const wP2 = makeWorld({ plugins: [Plugin.make({ id: "p", actions: [baseAct] })] });
    const ep1 = wP1.spawn();
    const ep2 = wP2.spawn();
    wP1.actions.setProfile(ep1, prof1);
    wP2.actions.setProfile(ep2, prof2);
    expect(wP1.snapshot().stateHash).not.toBe(wP2.snapshot().stateHash);

    // Stat DAG + raw modifier + pending intent hashing
    const defs = lit([{ name: "a", base: 10 }, { name: "b", base: 0 }]);
    const stStore = makeStatStore(compileStatGraph(defs, [{ from: "a", to: "b" }]), defs);
    stStore.addModifier(e, { source: "conv", stat: "a", kind: "convert", value: 0.5, convertTo: "b" });
    expect(stStore.get(e, "b")).toBeCloseTo(5, 6);
    expect(stStore.explain(e, "a", 4).some((entry) => entry.kind === "convertOut")).toBe(true);

    const wS1 = makeWorld({ plugins: [Plugin.make({ id: "sh", stats: [{ name: "s", base: 10 }] })] });
    const wS2 = makeWorld({ plugins: [Plugin.make({ id: "sh", stats: [{ name: "s", base: 10 }] })] });
    const es1 = wS1.spawn();
    wS2.spawn();
    wS1.stats.addModifier(es1, { source: "cap", stat: "s", kind: "clampMax", value: 10 });
    expect(wS1.snapshot().stateHash).not.toBe(wS2.snapshot().stateHash);

    const hBeforeIntent = wS2.snapshot().stateHash;
    wS2.intents.push({ tick: simTick(99), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actionId: "act", pressed: true } });
    expect(wS2.snapshot().stateHash).not.toBe(hBeforeIntent);
  });
});

describe("kairos/sim/actions (phased ActionPatch + per-window limitPerTarget + multi-tick active)", () => {
  test("compiles ActionPatch in phase order 0->10->20->30->40 and enforces window target limits + auto-cancel", () => {
    const base = defineAction({
      id: "strike",
      duration: 16,
      lockTicks: 10,
      volume: { shape: "cone", radius: 3, halfAngleRad: Math.PI / 4, halfHeight: 1.5 },
      windows: [{ key: "active", fromTick: 4, toTick: 8, limitPerTarget: 1 }],
    });

    const profile = compileProfile([base], [
      definePatch({ id: "p40", actionId: "strike", phase: PATCH_PHASE_EFFECTS, magnitudeScaleMul: 1.5, addGrantTags: ["acting"] }),
      definePatch({ id: "p20_scale", actionId: "strike", phase: PATCH_PHASE_VOLUME, volumeScale: 2, limitPerTarget: 2 }),
      definePatch({ id: "p0_base", actionId: "strike", phase: PATCH_PHASE_BASE, durationDelta: -2, setVolume: { shape: "corridor", length: 5, halfWidth: 1, halfHeight: 1.5 } }),
      definePatch({ id: "p30_hook", actionId: "strike", phase: PATCH_PHASE_CONTACT, addContactHooks: [{ id: "h1", key: "pulse", magnitude: 10 }] }),
      definePatch({ id: "p10_spawn", actionId: "strike", phase: PATCH_PHASE_DELIVERY, setDelivery: { kind: "spawn_entity", templateId: "orb", count: 3, lifetimeTicks: 30 } }),
    ]);

    const compiled = profile.action("strike");
    expect(compiled.duration).toBe(14);
    expect(compiled.volume).toEqual({ shape: "corridor", length: 10, halfWidth: 2, halfHeight: 1.5 });
    expect(compiled.windows[0]?.limitPerTarget).toBe(2);
    expect(profile.appliedPatchIds).toEqual(["p0_base", "p10_spawn", "p20_scale", "p30_hook", "p40"]);

    const sweep = defineAction({
      id: "sweep",
      duration: 6,
      lockTicks: 8,
      grantTags: ["acting"],
      blockedByTags: ["halted"],
      windows: [{ key: "arc", fromTick: 1, toTick: 5, limitPerTarget: 1 }],
    });
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "act",
          tags: ["acting", "halted"],
          interactionRules: [
            { when: "halted", target: "acting", kind: "cancels" },
            { when: "halted", target: "acting", kind: "blocks" },
          ],
          actions: [sweep],
        }),
      ],
    });
    const actor = world.spawn();
    const target = world.spawn();
    world.possess(controllerId(1), actor);
    world.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actionId: "sweep", pressed: true } });
    world.step();
    expect(world.tickIntents.startedAt(0)).toBe(true);
    expect(world.lockRemaining(actor, "sweep")).toBe(7);

    world.step();
    expect(world.windowEvents.count).toBe(2);
    expect(world.actions.recordWindowTarget(actor, 0, target)).toBe(true);
    expect(world.actions.recordWindowTarget(actor, 0, target)).toBe(false);

    world.addTag(actor, "halted");
    expect(world.actions.isActive(actor)).toBe(false);

    // Mid-advance grow() preserves iteration
    const enteredIds: number[] = [];
    const rt = makeActionRuntime(
      [defineAction({ id: "dash", duration: 3, windows: [{ key: "w", fromTick: 0, toTick: 2 }] })],
      {
        onActionStart(): void {},
        onActionEnd(): void {},
        onActive(): void {},
        onEnter(ent, _aid, _win, _idx, tick): void {
          enteredIds.push(ent);
          if (ent === entityId(1)) {
            for (let k = 100; k < 120; k += 1) rt.start(entityId(k), "dash", tick);
          }
        },
        onExit(): void {},
      },
      16,
    );
    for (let id = 1; id <= 10; id += 1) rt.start(entityId(id), "dash", simTick(0));
    rt.advance(simTick(0));
    for (let id = 1; id <= 10; id += 1) expect(enteredIds.includes(id)).toBe(true);
  });
});

describe("kairos/sim/intents, Room Layer.sync, and shared-fixture per-tick Bun === Node Determinism", () => {
  test("drains intents, runs Room.layerOf, and proves per-tick bit-identical World StateHash between Bun (JSC) and Node (V8)", async () => {
    const seq = compileSequenceGraph(["a", "b"], [["a", "b"]]);
    expect(seq.canFollow("a", "b")).toBe(true);
    const sched = makeIntentScheduler(seq, 16);
    const seen: number[] = [];
    for (const env of [
      { tick: simTick(2), controller: controllerId(1), seq: seqNo(0), intent: lit({ kind: "discrete", actionId: "a", pressed: true }) },
      { tick: simTick(1), controller: controllerId(2), seq: seqNo(0), intent: lit({ kind: "discrete", actionId: "a", pressed: true }) },
    ]) {
      sched.push(env);
    }
    sched.drainDue(simTick(2), (env) => { seen.push(env.tick); });
    expect(seen).toEqual([1, 2]);

    const motionPlugin = Plugin.make({
      id: "core.motion",
      components: [Motion],
      systems: [
        System.define({
          id: "apply_analog",
          phase: 1,
          owns: [Motion.fields.vx],
          reads: [],
          run(w): void {
            const vxCol = w.write(Motion.fields.vx);
            for (let i = 0; i < w.tickIntents.count; i += 1) {
              const env = w.tickIntents.at(i);
              if (env.intent.kind !== "analog") continue;
              const ent = w.intents.possession.entityOf(env.controller);
              if (ent === 0) continue;
              const slot = w.slotOf(ent);
              if (slot !== undefined) vxCol.set(slot, env.intent.x * 60);
            }
          },
        }),
        System.define({
          id: "integrate",
          phase: 2,
          owns: [Transform.fields.x],
          reads: [Motion.fields.vx],
          run(w): void {
            const xCol = w.write(Transform.fields.x);
            const vxCol = w.read(Motion.fields.vx);
            const q = w.query({ all: [Transform, Motion] });
            for (let i = 0; i < q.count; i += 1) {
              const slot = q.slotAt(i);
              xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
            }
          },
        }),
      ],
    });

    const snap = await Effect.runPromise(
      Effect.gen(function* () {
        const room = yield* Room;
        const e = room.world.spawn();
        room.world.attach(e, Motion);
        room.world.possess(controllerId(1), e);
        room.world.intents.push({
          tick: simTick(0),
          controller: controllerId(1),
          seq: seqNo(0),
          intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 },
        });
        yield* room.step;
        return yield* room.snapshot;
      }).pipe(Effect.provide(Room.layerOf({ fixedDt: 1 / 60, plugins: [motionPlugin] }))),
    );
    expect(snap.columns["transform.x"]?.get(0)).toBeCloseTo(1, 6);

    const boomPlugin = Plugin.make({
      id: "boom_p",
      systems: [System.define({ id: "boom", phase: 1, owns: [], reads: [], run: () => { throw new Error("boom"); } })],
    });
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const room = yield* Room;
        return yield* room.step.pipe(Effect.flip);
      }).pipe(Effect.provide(Room.layerOf({ plugins: [boomPlugin] }))),
    );
    expect(err).toBeInstanceOf(RoomStepError);

    // Run the EXACT SAME shared fixture in Bun (JSC) AND Node (V8) and assert EVERY SINGLE TICK hash matches!
    const bunHashes = runSharedWorldHashes(30);
    const nodeCmd = `import { runSharedWorldHashes } from "${import.meta.dir}/_determinism_fixture.ts"; console.log(JSON.stringify(runSharedWorldHashes(30)));`;
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", nodeCmd], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    const nodeHashes: unknown = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(nodeHashes).toEqual(bunHashes);
  });
});

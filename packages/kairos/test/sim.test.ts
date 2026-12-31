import { describe, expect, test } from "bun:test";
import { Arbitrary, Effect } from "effect";
import { cueBinding } from "kairos/protocol/cue";
import {
  controllerId,
  entityId,
  lit,
  seqNo,
  simTick,
  socketId,
} from "kairos/protocol/ids";
import { phaseMask } from "kairos/protocol/phase";
import {
  applyActionPatches,
  compileActionTable,
  defineAction,
  definePatch,
  makeActionRuntime,
} from "kairos/sim/actions";
import { makeSimClock } from "kairos/sim/clock";
import { Col, Component, denseSlot } from "kairos/sim/columns";
import { compileSequenceGraph, makeIntentScheduler } from "kairos/sim/intents";
import { Plugin } from "kairos/sim/plugin";
import { Room, RoomSpawnError, RoomStepError } from "kairos/sim/room";
import { makeSpatialFrame, normalizeSector, SECTOR_SIZE } from "kairos/sim/spatial";
import { compileStatGraph, makeStatStore } from "kairos/sim/stats";
import { canAddTag, compileTagGraph, makeRefTagSet } from "kairos/sim/tags";
import { makeWorld, System, type ValidateDisjoint } from "kairos/sim/world";

describe("kairos/sim/columns & ValidateDisjoint", () => {
  test("generates bounded per-column Arbitrary/JsonSchema and keeps live column views across grow/despawn", async () => {
    const body = Component.define("body", [Col.f32("f"), Col.f64("x"), Col.vec3("vel"), Col.u8("flags"), Col.i32("delta")]);
    const bodyProps = body.jsonSchema.schema.properties;
    expect(Object.keys(bodyProps ?? {}).sort()).toEqual(["delta", "f", "flags", "vel", "x"]);

    // Verify bounded Component.arbitrary never generates out-of-range f32/u8/i32 values!
    const samples = await Effect.runPromise(Arbitrary.sampleEffect(body.arbitrary, { count: 20, seed: 42 }));
    for (const s of samples) {
      const f = s["f"];
      const flags = s["flags"];
      const delta = s["delta"];
      expect(typeof f === "number" && Number.isFinite(Math.fround(f))).toBe(true);
      expect(typeof flags === "number" && Number.isInteger(flags) && flags >= 0 && flags <= 255).toBe(true);
      expect(typeof delta === "number" && Number.isInteger(delta) && delta >= -0x8000_0000 && delta <= 0x7fff_ffff).toBe(true);
    }

    const ok: ValidateDisjoint<"a", "b"> = true;
    expect(ok).toBe(true);
    const proveOverlapRejected = (): void => {
      // @ts-expect-error overlapping owns and reads must fail ValidateDisjoint in tsrs
      System.define({
        id: "bad_overlap",
        phase: 1,
        owns: lit(["body.x"]),
        reads: lit(["body.x"]),
        run: () => {},
      });
    };
    expect(typeof proveOverlapRejected).toBe("function");

    const world = makeWorld({ capacity: 2, components: [body] });
    const e1 = world.spawn();
    const e2 = world.spawn();
    const xCol = world.column("body", "x");
    const flagsCol = world.column("body", "flags");

    expect(() => flagsCol.set(denseSlot(0), 256)).toThrow(RangeError);
    expect(() => flagsCol.set(denseSlot(0), -1)).toThrow(RangeError);
    expect(() => flagsCol.set(denseSlot(0), 1.5)).toThrow(RangeError);
    expect(() => world.column("body", "f").set(denseSlot(0), 1e39)).toThrow(RangeError);
    flagsCol.set(denseSlot(0), 7);
    expect(flagsCol.get(denseSlot(0))).toBe(7);

    xCol.set(denseSlot(0), 10);
    xCol.set(denseSlot(1), 20);
    const e3 = world.spawn(); // grow 2 -> 4
    xCol.set(denseSlot(2), 30);
    expect(xCol.length).toBe(3);
    expect(xCol.get(denseSlot(2))).toBe(30);

    world.despawn(e1);
    expect(xCol.length).toBe(2);
    expect(xCol.get(denseSlot(0))).toBe(30);
    expect(world.entityAt(denseSlot(0))).toBe(e3);
    expect(world.entityAt(denseSlot(1))).toBe(e2);
    expect(() => xCol.get(denseSlot(2))).toThrow(RangeError);

    // Same-phase owns conflict rejected by makeWorld / addSystem
    expect(() =>
      makeWorld({
        components: [body],
        systems: [
          System.define({ id: "s1", phase: 1, owns: lit(["body.x"]), reads: lit([]), run: () => {} }),
          System.define({ id: "s2", phase: 1, owns: lit(["body.x"]), reads: lit([]), run: () => {} }),
        ],
      }),
    ).toThrow(RangeError);
  });
});

describe("kairos/sim/clock", () => {
  test("exposes immutable seed, validates timeScale, and drains u32 WakeHeap deterministically", () => {
    const clock = makeSimClock({ fixedDt: 1 / 60, seed: 42 });
    expect(clock.seed).toBe(42);
    expect(clock.effectiveDt).toBeCloseTo(1 / 60, 10);
    clock.timeScale = 0.5;
    expect(clock.effectiveDt).toBeCloseTo(1 / 120, 10);
    expect(() => {
      clock.timeScale = 0;
    }).toThrow(RangeError);

    const highId = 0xf000_0001;
    clock.wakes.schedule(highId, simTick(2));
    clock.wakes.schedule(5, simTick(2));
    clock.wakes.schedule(1, simTick(1));

    const out = new Uint32Array(8);
    expect(clock.wakes.drainDue(simTick(1), out)).toBe(1);
    expect(out[0]).toBe(1);
    expect(clock.wakes.drainDue(simTick(2), out)).toBe(2);
    expect(out[0]).toBe(5);
    expect(out[1]).toBe(highId);
  });
});

describe("kairos/sim/spatial & unified contacts", () => {
  test("handles flattened hierarchy, 512m sectors, overflow PhaseMask, Shape contacts, and CueQueue", () => {
    const far = normalizeSector(0, 0, 1e12 + 3.5, 1, -513);
    expect(far.x).toBeGreaterThanOrEqual(0);
    expect(far.x).toBeLessThan(SECTOR_SIZE);
    expect(far.sz).toBe(-2);
    expect(far.z).toBe(511);

    const spatial = makeSpatialFrame(4);
    const grand = entityId(1);
    const parent = entityId(2);
    const child = entityId(3);
    spatial.ensure(grand);
    spatial.ensure(parent);
    spatial.ensure(child);

    spatial.setLocal(grand, 10, 0, 0, Math.PI / 2);
    spatial.setParent(parent, grand);
    spatial.setLocal(parent, 0, 0, 2, Math.PI / 2);
    spatial.setParent(child, parent);
    spatial.setLocal(child, 0, 0, 3, 0);

    const pos = new Float64Array(3);
    spatial.worldPosition(child, pos);
    expect(pos[0]).toBeCloseTo(12, 6);
    expect(pos[2]).toBeCloseTo(-3, 6);

    spatial.setSocket(parent, socketId("tip"), 0, 0, 1);
    spatial.socketPosition(parent, socketId("tip"), pos);
    expect(pos[0]).toBeCloseTo(12, 6);
    expect(pos[2]).toBeCloseTo(-1, 6);

    expect(() => spatial.setParent(grand, child)).toThrow(RangeError);
    expect(() => spatial.setParent(grand, entityId(999))).toThrow(RangeError);

    const p70 = phaseMask(70);
    const p71 = phaseMask(71);
    spatial.setPhase(child, p70);
    spatial.setPhase(parent, p71);
    spatial.setPhase(grand, p71);
    const hits = spatial.queryContacts(
      { shape: "sphere", anchor: lit({ kind: "world", x: 12, y: 0, z: -3 }), radius: 1 },
      p70,
    );
    expect(hits.count).toBe(1);
    expect(hits.targetAt(0)).toBe(child);

    // Detaches children cleanly when parent removed
    spatial.remove(parent);
    expect(spatial.parentOf(child)).toBe(0);

    // Unified contacts via queryShapeContacts + CueQueue declarative emit
    const world = makeWorld({ tags: ["solid", "light", "blocked"] });
    const src = world.spawn();
    const actor = world.spawn();
    const piece = world.spawn();
    const skipped = world.spawn();
    const p0 = phaseMask(0);
    for (const id of [src, actor, piece, skipped]) world.spatial.setPhase(id, p0);
    world.spatial.setLocal(src, 0, 0, 0, 0);
    world.spatial.setLocal(actor, 3, 0, 4, 0);
    world.spatial.setLocal(piece, 0, 0, 0, 0);
    world.spatial.setLocal(skipped, 1, 0, 0, 0);
    world.addTag(actor, "solid");
    world.addTag(piece, "light");
    world.addTag(skipped, "blocked");

    const contacts = world.queryShapeContacts({ shape: "sphere", radius: 6 }, src, 0, p0, {
      excludeSource: src,
      requiredTags: { any: ["solid", "light"], none: ["blocked"] },
    });
    expect(contacts.count).toBe(2);
    expect(contacts.targetAt(0)).toBe(actor);
    expect(contacts.normalX(0)).toBeCloseTo(0.6, 6);
    expect(contacts.normalZ(0)).toBeCloseTo(0.8, 6);
    expect(contacts.targetAt(1)).toBe(piece);
    expect(contacts.normalY(1)).toBe(1);

    const binding = cueBinding("on_event", "arc_contact", "vfx.contact");
    expect(world.cues.emitContacts(binding, src, contacts)).toBe(2);
    expect(world.cues.read(0).payload.targets).toEqual([actor, piece]);
    world.cues.emit({ binding, source: src, point: { x: 1, y: 2, z: 3 } });
    expect(world.cues.count).toBe(3);
    expect(world.cues.read(2).payload.target).toBeUndefined();

    // Missing RefTagSet guard fires upfront even on empty spatial
    expect(() =>
      makeSpatialFrame().queryContacts(
        { shape: "sphere", anchor: lit({ kind: "world", x: 0, y: 0, z: 0 }), radius: 5 },
        p0,
        { requiredTags: { all: ["solid"] } },
      ),
    ).toThrow(RangeError);
  });
});

describe("kairos/sim/tags", () => {
  test("compiles DAG via _dag + Graph.dfs, respects implied rules, and rejects dead entities", () => {
    const graph = compileTagGraph(["active", "bound", "muted"], [["bound", "active"]]);
    const tags = makeRefTagSet(graph);
    const e = entityId(1);
    const rules = lit([
      { when: "muted", target: "active", kind: "cancels" },
      { when: "muted", target: "active", kind: "blocks" },
    ]);

    const l1 = tags.add(e, "bound");
    expect(tags.has(e, "active")).toBe(true);
    expect(tags.matches(e, { all: ["active"], none: ["muted"] })).toBe(true);

    const muted = tags.add(e, "muted");
    tags.applyRules(e, rules);
    expect(tags.has(e, "active")).toBe(false);
    expect(l1.revoked).toBe(true);
    expect(canAddTag(tags, graph, e, "bound", rules)).toBe(false);

    muted.revoke();
    const l2 = tags.add(e, "bound");
    l1.revoke(); // stale lease must NOT revoke l2
    expect(tags.count(e, "bound")).toBe(1);
    expect(l2.revoked).toBe(false);

    // Dead entity mutation rejected in World
    const w = makeWorld({ tags: ["active"] });
    const dead = w.spawn();
    w.despawn(dead);
    expect(() => w.addTag(dead, "active")).toThrow(RangeError);
  });
});

describe("kairos/sim/stats", () => {
  test("checks real DAG reachability, handles negative available, emits convertOut + real sources in explain", () => {
    const defs = lit([
      { name: "a", base: 10 },
      { name: "b", base: 0 },
      { name: "c", base: 0 },
      { name: "isolated", base: 5 },
    ]);
    const graph = compileStatGraph(defs, [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ]);
    const store = makeStatStore(graph, defs);
    const e = entityId(1);
    store.ensure(e);

    // No path from a -> isolated even though isolated appears later in defs array!
    expect(() => store.addConversion({ from: "a", to: "isolated", ratio: 0.5 })).toThrow(RangeError);
    expect(() => store.addConversion({ from: "b", to: "a", ratio: 0.5 })).toThrow(RangeError);

    store.addModifier(e, { source: "conv_ab", stat: "a", kind: "convert", value: 1.0, convertTo: "b" });
    store.addModifier(e, { source: "gain_ac", stat: "a", kind: "gain", value: 0.5, convertTo: "c" });
    store.addModifier(e, { source: "conv_bc", stat: "b", kind: "convert", value: 0.5, convertTo: "c" });

    expect(store.get(e, "a")).toBeCloseTo(0, 6);
    expect(store.get(e, "b")).toBeCloseTo(5, 6);
    expect(store.get(e, "c")).toBeCloseTo(10, 6);

    // Source stat `a` explain MUST emit convertOut attributed to `conv_ab`!
    const explainA = store.explain(e, "a", 4);
    expect(explainA.some((entry) => entry.kind === "convertOut" && entry.source === "conv_ab" && entry.delta === -10)).toBe(true);
    // Target stat `c` explain attributes real sources (`conv_bc` and `gain_ac`), NEVER generic strings!
    const explainC = store.explain(e, "c", 4);
    expect(explainC.some((entry) => entry.source === "conv_bc" && entry.kind === "convertIn")).toBe(true);
    expect(explainC.some((entry) => entry.source === "gain_ac" && entry.kind === "gainIn")).toBe(true);

    // Negative available must NOT produce negative conversions
    const eNeg = entityId(2);
    store.ensure(eNeg);
    store.setBase(eNeg, "a", -10);
    store.addModifier(eNeg, { source: "conv_ab", stat: "a", kind: "convert", value: 0.5, convertTo: "b" });
    expect(store.get(eNeg, "a")).toBe(-10);
    expect(store.get(eNeg, "b")).toBe(0);
  });
});

describe("kairos/sim/actions & automatic grantTags", () => {
  test("preserves iteration across grow() mid-advance, handles re-entrant cancel, and auto-grants/revokes window tags", () => {
    const a1 = defineAction("dash", 4, [{ key: "win", fromTick: 0, toTick: 2 }]);
    const patched = applyActionPatches(a1, [definePatch("haste", "dash", -1)]);
    expect(patched.duration).toBe(3);

    // Prove grow() mid-advance does NOT skip entities!
    const table = compileActionTable([patched]);
    const enteredIds: number[] = [];
    const rt = makeActionRuntime(
      table,
      {
        onEnter(ent, _aid, _win, _idx, tick): void {
          enteredIds.push(ent);
          if (ent === entityId(1)) {
            // Spawn 20 more active actions mid-advance to force capacity 16 -> 32 grow()!
            for (let k = 100; k < 120; k += 1) {
              rt.start(entityId(k), "dash", tick);
            }
          }
        },
        onExit(): void {},
      },
      16,
    );
    for (let id = 1; id <= 10; id += 1) {
      rt.start(entityId(id), "dash", simTick(0));
    }
    rt.advance(simTick(0));
    for (let id = 1; id <= 10; id += 1) {
      expect(enteredIds.includes(id)).toBe(true);
    }

    // Declarative ActiveWindow.grantTags auto-grants on enter and auto-revokes on exit/cancel/despawn!
    const world = makeWorld({
      tags: ["evading", "downed"],
      actions: [
        defineAction("evade", 5, [{ key: "iframes", fromTick: 0, toTick: 2, grantTags: ["evading"] }], ["downed"]),
      ],
    });
    const actor = world.spawn();
    world.possess(controllerId(1), actor);
    world.intents.push({
      tick: simTick(0),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "evade", pressed: true },
    });
    world.step(); // tick 0: enters iframes -> evading tag granted automatically!
    expect(world.tags.has(actor, "evading")).toBe(true);
    expect(world.windowEvents.count).toBe(1);
    expect(world.windowEvents.keyAt(0)).toBe("iframes");
    expect(world.windowEvents.phaseAt(0)).toBe("enter");

    // Cancel immediately revokes grantTags!
    world.actions.cancel(actor, world.clock.tick);
    expect(world.tags.has(actor, "evading")).toBe(false);

    // blockedByTags prevents starting action when downed; dead entities rejected; upfront tag typo rejected
    world.addTag(actor, "downed");
    world.intents.push({
      tick: world.clock.tick,
      controller: controllerId(1),
      seq: seqNo(1),
      intent: { kind: "discrete", actionId: "evade", pressed: true },
    });
    world.step();
    expect(world.actions.isActive(actor)).toBe(false);

    world.despawn(actor);
    expect(() => world.actions.start(actor, "evade", world.clock.tick)).toThrow(RangeError);
    expect(() =>
      makeWorld({
        tags: ["evading"],
        actions: [defineAction("bad", 2, [{ key: "w", fromTick: 0, toTick: 1, grantTags: ["typo"] }])],
      }),
    ).toThrow(RangeError);
  });
});

describe("kairos/sim/intents, declarative plugins, full StateHash & Room", () => {
  test("drains intents in strict global (tick, controller, seq) order, exposes analog intents, and hashes all primitives", async () => {
    const seq = compileSequenceGraph(["a", "b"], [["a", "b"]]);
    expect(seq.has("a")).toBe(true);
    expect(seq.canFollow("a", "b")).toBe(true);
    expect(seq.nextOf("a")).toEqual(["b"]);

    const sched = makeIntentScheduler(seq, 16);
    const seen: number[] = [];
    sched.push({ tick: simTick(2), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actionId: "a", pressed: true } });
    sched.push({ tick: simTick(1), controller: controllerId(2), seq: seqNo(0), intent: { kind: "discrete", actionId: "a", pressed: true } });
    sched.drainDue(simTick(2), (env) => seen.push(env.tick));
    expect(seen).toEqual([1, 2]);

    // Full StateHash reacts to spatial, tags, actions, possession, and clock changes!
    const wA = makeWorld({
      tags: ["marked"],
      actions: [defineAction("pulse", 4, [{ key: "p", fromTick: 0, toTick: 2 }])],
    });
    const wB = makeWorld({
      tags: ["marked"],
      actions: [defineAction("pulse", 4, [{ key: "p", fromTick: 0, toTick: 2 }])],
    });
    const ea = wA.spawn();
    const eb = wB.spawn();
    expect(wA.snapshot().stateHash).toBe(wB.snapshot().stateHash);

    wB.spatial.setLocal(eb, 5, 0, 0, 0);
    expect(wA.snapshot().stateHash).not.toBe(wB.snapshot().stateHash);
    wA.spatial.setLocal(ea, 5, 0, 0, 0);
    expect(wA.snapshot().stateHash).toBe(wB.snapshot().stateHash);

    wB.addTag(eb, "marked");
    expect(wA.snapshot().stateHash).not.toBe(wB.snapshot().stateHash);
    wA.addTag(ea, "marked");
    expect(wA.snapshot().stateHash).toBe(wB.snapshot().stateHash);

    // Canonical wake heap & action start order produce identical stateHash!
    const ea2 = wA.spawn();
    const eb2 = wB.spawn();
    wA.clock.wakes.schedule(10, simTick(5));
    wA.clock.wakes.schedule(20, simTick(6));
    wA.clock.wakes.schedule(30, simTick(7));
    wB.clock.wakes.schedule(10, simTick(5));
    wB.clock.wakes.schedule(30, simTick(7));
    wB.clock.wakes.schedule(20, simTick(6));
    wA.actions.start(ea, "pulse", simTick(0));
    wA.actions.start(ea2, "pulse", simTick(0));
    wB.actions.start(eb2, "pulse", simTick(0));
    wB.actions.start(eb, "pulse", simTick(0));
    expect(wA.snapshot().stateHash).toBe(wB.snapshot().stateHash);

    // setSystems rejects phase inversion and spoofed SystemDef objects
    const s1 = System.define({ id: "p1", phase: 1, owns: lit([]), reads: lit([]), run: () => {} });
    const s2 = System.define({ id: "p2", phase: 2, owns: lit([]), reads: lit([]), run: () => {} });
    const wSys = makeWorld({ systems: [s1, s2] });
    expect(() => wSys.setSystems([s2, s1])).toThrow(RangeError);
    expect(() =>
      wSys.setSystems([System.define({ id: "p1", phase: 1, owns: lit([]), reads: lit([]), run: () => {} }), s2]),
    ).toThrow(RangeError);

    // Declarative Plugin passed directly to makeWorld({ plugins }) + Room Layer.sync + Defect cause
    const motion = Component.define("motion", [Col.f64("x"), Col.f64("vx")]);
    const motionPlugin = Plugin.make({
      id: "core.motion",
      version: "0.1.0",
      components: [motion],
      systems: [
        System.define({
          id: "apply_analog",
          phase: 1,
          owns: lit(["motion.vx"]),
          reads: lit([]),
          run(w): void {
            const vxCol = w.column("motion", "vx");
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
          owns: lit(["motion.x"]),
          reads: lit(["motion.vx"]),
          run(w): void {
            const xCol = w.column("motion", "x");
            const vxCol = w.column("motion", "vx");
            for (let i = 0; i < w.entityCount; i += 1) {
              const slot = denseSlot(i);
              xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * w.clock.fixedDt);
            }
          },
        }),
      ],
    });

    const snap = await Effect.runPromise(
      Effect.gen(function* () {
        const room = yield* Room;
        const e = yield* room.spawn;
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
    expect(snap.columns["motion.x"]?.get(0)).toBeCloseTo(1, 6);

    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const room = yield* Room;
        room.world.addSystem(
          System.define({
            id: "boom",
            phase: 1,
            owns: lit([]),
            reads: lit([]),
            run: () => {
              throw new Error("boom");
            },
          }),
        );
        return yield* room.step.pipe(Effect.flip);
      }).pipe(Effect.provide(Room.layer)),
    );
    expect(err).toBeInstanceOf(RoomStepError);
    expect(err.message).toBe("boom");
    expect(new RoomSpawnError({ message: "cap", cause: new Error("cap") })._tag).toBe("RoomSpawnError");
  });
});

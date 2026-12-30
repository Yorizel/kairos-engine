import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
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
  compileActionGraph,
  defineAction,
  definePatch,
  makeActionRuntime,
} from "kairos/sim/actions";
import { makeSimClock } from "kairos/sim/clock";
import { Col, Component, denseSlot } from "kairos/sim/columns";
import {
  compileSequenceGraph,
  makeIntentBuffer,
  makeLaneScheduler,
  makePossession,
} from "kairos/sim/intents";
import { makePluginRegistry, Plugin } from "kairos/sim/plugin";
import { Room, RoomSpawnError, RoomStepError } from "kairos/sim/room";
import {
  makeContactBuffer,
  makeSpatialFrame,
  materializeContacts,
  normalizeSector,
  REWIND_BYTES_PER_ENTITY,
  SECTOR_SIZE,
} from "kairos/sim/spatial";
import { compileStatGraph, makeStatStore } from "kairos/sim/stats";
import { canAddTag, compileTagGraph, makeRefTagSet } from "kairos/sim/tags";
import { makeWorld, System, type ValidateDisjoint } from "kairos/sim/world";

describe("kairos/sim/columns & ValidateDisjoint", () => {
  test("defines per-column lazy jsonSchema/arbitrary and enforces strict typed-array bounds", () => {
    const body = Component.define("body", [Col.f64("x"), Col.vec3("vel"), Col.u8("flags"), Col.entity("target")]);
    const other = Component.define("marker", [Col.u16("code")]);

    const bodyProps = body.jsonSchema.schema.properties;
    const otherProps = other.jsonSchema.schema.properties;
    expect(bodyProps).toBeDefined();
    expect(otherProps).toBeDefined();
    expect(Object.keys(bodyProps ?? {}).sort()).toEqual(["flags", "target", "vel", "x"]);
    expect(Object.keys(otherProps ?? {})).toEqual(["code"]);
    expect(body.arbitrary).toBeDefined();

    // Compile-time ValidateDisjoint checks: disjoint passes, overlapping is rejected by tsrs
    const ok: ValidateDisjoint<"a", "b"> = true;
    expect(ok).toBe(true);
    const validSys = System.define({
      id: "move",
      phase: 1,
      owns: lit(["body.x"]),
      reads: lit(["body.vel"]),
      run: () => {},
    });
    expect(validSys.id).toBe("move");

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

    const world = makeWorld({ capacity: 2 });
    world.addComponent(body);
    const e1 = world.spawn();
    const e2 = world.spawn();
    const xCol = world.column("body", "x");
    const flagsCol = world.column("body", "flags");

    // Rejects fractional / negative / out-of-range integer column writes
    expect(() => flagsCol.set(denseSlot(0), 256)).toThrow(RangeError);
    expect(() => flagsCol.set(denseSlot(0), -1)).toThrow(RangeError);
    expect(() => flagsCol.set(denseSlot(0), 1.5)).toThrow(RangeError);
    flagsCol.set(denseSlot(0), 7);
    expect(flagsCol.get(denseSlot(0))).toBe(7);

    // Cached column stays live across growIfNeeded AND despawn!
    xCol.set(denseSlot(0), 10);
    xCol.set(denseSlot(1), 20);
    const e3 = world.spawn(); // triggers capacity 2 -> 4 growth!
    xCol.set(denseSlot(2), 30);
    expect(xCol.length).toBe(3);
    expect(xCol.get(denseSlot(0))).toBe(10);
    expect(xCol.get(denseSlot(2))).toBe(30);

    world.despawn(e1);
    expect(xCol.length).toBe(2);
    expect(xCol.get(denseSlot(0))).toBe(30); // swapped from slot 2
    expect(world.entityAt(denseSlot(0))).toBe(e3);
    expect(world.entityAt(denseSlot(1))).toBe(e2);
    expect(() => xCol.get(denseSlot(2))).toThrow(RangeError);
  });
});

describe("kairos/sim/clock", () => {
  test("validates fixedDt/seed/timeScale and drains u32 WakeHeap in deterministic tie-break order", () => {
    const clock = makeSimClock({ fixedDt: 1 / 60, seed: 42 });
    expect(clock.effectiveDt).toBeCloseTo(1 / 60, 10);
    clock.timeScale = 0.5;
    expect(clock.effectiveDt).toBeCloseTo(1 / 120, 10);
    expect(() => {
      clock.timeScale = 0;
    }).toThrow(RangeError);
    expect(() => makeSimClock({ fixedDt: 1 / 60, seed: 1.5 })).toThrow(RangeError);

    const s1 = clock.stream("rng_a");
    const s2 = makeSimClock({ fixedDt: 1 / 60, seed: 42 }).stream("rng_a");
    expect(s1.nextU32()).toBe(s2.nextU32());
    expect(s1.nextFloat()).toBe(s2.nextFloat());

    // Supports u32 IDs >= 2^31 without signed wrapping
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

describe("kairos/sim/spatial", () => {
  test("handles 512m O(1) sectors, right-handed 3-level hierarchy, overflow PhaseMask, parent detach, and 32B RewindLog", () => {
    const far = normalizeSector(0, 0, 1e12 + 3.5, 1, -513);
    expect(far.x).toBeGreaterThanOrEqual(0);
    expect(far.x).toBeLessThan(SECTOR_SIZE);
    expect(far.sz).toBe(-2);
    expect(far.z).toBe(511);

    const spatial = makeSpatialFrame({ rewindTicks: 2, maxEntities: 4 });
    const grand = entityId(1);
    const parent = entityId(2);
    const child = entityId(3);
    spatial.ensure(grand);
    spatial.ensure(parent);
    spatial.ensure(child);

    // Right-handed Y-up convention matching volume.ts: yaw = +pi/2 maps local +Z (0,0,1) -> (+1,0,0)
    spatial.hierarchy.setLocal(grand, 10, 0, 0, Math.PI / 2);
    spatial.hierarchy.setParent(parent, grand);
    spatial.hierarchy.setLocal(parent, 0, 0, 2, Math.PI / 2); // now world yaw = pi -> local +Z maps to (0,0,-1)
    spatial.hierarchy.setParent(child, parent);
    spatial.hierarchy.setLocal(child, 0, 0, 3, 0);

    const pos = new Float64Array(3);
    spatial.hierarchy.worldPosition(parent, pos);
    expect(pos[0]).toBeCloseTo(12, 6);
    expect(pos[2]).toBeCloseTo(0, 6);

    spatial.hierarchy.worldPosition(child, pos);
    expect(pos[0]).toBeCloseTo(12, 6);
    expect(pos[2]).toBeCloseTo(-3, 6);

    // setLocal is idempotent (no sector drift on repeated negative coordinates)
    const driftEntity = entityId(4);
    spatial.ensure(driftEntity);
    spatial.hierarchy.setLocal(driftEntity, -10, 0, 0, 0);
    spatial.hierarchy.setLocal(driftEntity, -10, 0, 0, 0);
    spatial.hierarchy.worldPosition(driftEntity, pos);
    expect(pos[0]).toBeCloseTo(-10, 6);

    // Socket uses accumulated worldYaw
    spatial.hierarchy.setSocket(parent, socketId("tip"), 0, 0, 1);
    spatial.hierarchy.socketPosition(parent, socketId("tip"), pos);
    expect(pos[0]).toBeCloseTo(12, 6);
    expect(pos[2]).toBeCloseTo(-1, 6);

    // Rejects indirect cycles and nonexistent parents
    expect(() => spatial.hierarchy.setParent(grand, child)).toThrow(RangeError);
    expect(() => spatial.hierarchy.setParent(grand, entityId(999))).toThrow(RangeError);

    // Overflow PhaseMask bits (>= 64) preserved and matched in queryVolume
    const p70 = phaseMask(70);
    const p71 = phaseMask(71);
    spatial.setPhase(child, p70);
    spatial.setPhase(parent, p71);
    spatial.setPhase(grand, p71);
    spatial.setPhase(driftEntity, p71);
    expect(spatial.phaseOf(child)).toEqual(p70);

    const hits = new Uint32Array(8);
    const anchor = lit({ kind: "world", x: 12, y: 0, z: -3 });
    const count = spatial.queryVolume({ shape: "sphere", anchor, radius: 1 }, p70, hits);
    expect(count).toBe(1);
    expect(hits[0]).toBe(child);

    // Removing a parent cleanly detaches children so worldPosition never crashes
    spatial.remove(parent);
    expect(spatial.hierarchy.parentOf(child)).toBe(0);
    spatial.hierarchy.worldPosition(child, pos);
    expect(pos[2]).toBeCloseTo(3, 6);

    // RewindLog: sector-relative 32B layout keeps precision at large sectors & rejects overwritten ticks
    spatial.setSector(grand, { sx: 10000, sz: -500, x: 12.25, y: 1.5, z: 4.75 });
    spatial.recordRewind(0);
    spatial.recordRewind(1);
    expect(spatial.rewind?.bytesPerEntity).toBe(REWIND_BYTES_PER_ENTITY);
    expect(spatial.rewind?.recordedBytes(0)).toBe(3 * REWIND_BYTES_PER_ENTITY);

    const sample = new DataView(new ArrayBuffer(32));
    spatial.rewind?.readEntity(0, 0, sample);
    expect(sample.getUint32(0, true)).toBe(grand);
    expect(sample.getInt16(4, true)).toBe(10000);
    expect(sample.getFloat32(8, true)).toBeCloseTo(12.25, 5);
    expect(sample.getUint32(28, true)).toBe(0);

    // Overwrite ring slot 0 with tick 2; reading tick 0 must throw!
    spatial.recordRewind(2);
    expect(() => spatial.rewind?.readEntity(0, 0, sample)).toThrow(RangeError);
  });

  test("confirms unified contacts across actors and lightweight entities with CueEmission payloads and zero duplicates", () => {
    const world = makeWorld({ tags: ["solid", "light", "blocked"] });
    const source = world.spawn();
    const actor = world.spawn();
    const lightPiece = world.spawn();
    const filteredOut = world.spawn();

    const p0 = phaseMask(0);
    world.spatial.setPhase(source, p0);
    world.spatial.setPhase(actor, p0);
    world.spatial.setPhase(lightPiece, p0);
    world.spatial.setPhase(filteredOut, p0);

    world.spatial.hierarchy.setLocal(source, 0, 0, 0, 0);
    world.spatial.hierarchy.setLocal(actor, 3, 0, 4, 0); // dist 5, normal (0.6, 0, 0.8)
    world.spatial.hierarchy.setLocal(lightPiece, 0, 0, 0, 0); // coincident -> fallback normal (0, 1, 0)
    world.spatial.hierarchy.setLocal(filteredOut, 1, 0, 0, 0);

    world.addTag(actor, "solid");
    world.addTag(lightPiece, "light");
    world.addTag(filteredOut, "blocked");

    const contacts = makeContactBuffer(16);
    const vol = lit({
      shape: "sphere",
      anchor: { kind: "entity", entity: source, offsetX: 0, offsetY: 0, offsetZ: 0 },
      radius: 6,
    });
    const count = world.queryContacts(vol, p0, contacts, {
      excludeSource: source,
      requiredTags: { all: [], any: ["solid", "light"], none: ["blocked"] },
    });

    expect(count).toBe(2);
    const materialized = materializeContacts(source, "arc_contact", world.clock.tick, contacts);
    expect(materialized.length).toBe(2);
    expect(materialized[0]?.target).toBe(actor);
    expect(materialized[0]?.normal.x).toBeCloseTo(0.6, 6);
    expect(materialized[0]?.normal.z).toBeCloseTo(0.8, 6);
    expect(materialized[1]?.target).toBe(lightPiece);
    expect(materialized[1]?.normal).toEqual({ x: 0, y: 1, z: 0 });
    expect(materialized[0]?.targets).toEqual([actor, lightPiece]);

    const binding = cueBinding("on_event", "arc_contact", "vfx.contact");
    const emitted = world.cues.emitFromContacts(binding, source, world.clock.tick, contacts);
    expect(emitted).toBe(2);
    expect(world.cues.count).toBe(2);
    const e0 = world.cues.read(0);
    expect(e0.cueId).toBe("vfx.contact");
    expect(e0.payload.target).toBe(actor);
    expect(e0.payload.targets).toEqual([actor, lightPiece]);

    // Interleaved direct emit() + second batch + grow past initial capacity (16)
    world.cues.emit(binding, source, 0, 1, 2, 3, 0, 1, 0, world.clock.tick);
    expect(world.cues.read(2).payload.target).toBeUndefined();
    for (let i = 0; i < 10; i += 1) {
      world.cues.emitFromContacts(binding, source, world.clock.tick, contacts);
    }
    expect(world.cues.count).toBe(23);
    expect(world.cues.read(22).payload.targets).toEqual([actor, lightPiece]);

    // Filter include predicate + buffer reuse resets count with zero duplicates
    const onlyActor = world.queryContacts(vol, p0, contacts, {
      excludeSource: source,
      include: (t) => t === actor,
    });
    expect(onlyActor).toBe(1);
    expect(contacts.count).toBe(1);
    expect(contacts.targets[0]).toBe(actor);

    // Edge cases: missing RefTagSet upfront (even on empty spatial), overflow, invalid count, non-finite cue, OOB read
    const emptySpatial = makeSpatialFrame();
    expect(() =>
      emptySpatial.queryContacts(
        { shape: "sphere", anchor: { kind: "world", x: 0, y: 0, z: 0 }, radius: 5 },
        p0,
        contacts,
        { requiredTags: { all: ["solid"], any: [], none: [] } },
      ),
    ).toThrow(RangeError);
    expect(() => makeContactBuffer(0)).toThrow(RangeError);
    const tinyBuf = makeContactBuffer(1);
    expect(() => world.queryContacts(vol, p0, tinyBuf, { excludeSource: source })).toThrow(RangeError);

    tinyBuf.count = 5;
    expect(() => materializeContacts(source, "k", world.clock.tick, tinyBuf)).toThrow(RangeError);
    expect(() => world.cues.emitFromContacts(binding, source, world.clock.tick, tinyBuf)).toThrow(RangeError);
    tinyBuf.count = 0;

    expect(() => world.cues.emit(binding, source, 0, Number.NaN, 0, 0, 0, 1, 0, world.clock.tick)).toThrow(RangeError);
    expect(() => world.cues.emit(binding, source, 0, 0, 0, 0, 0, 1, 0, world.clock.tick, "  ")).toThrow(RangeError);
    expect(() => world.cues.read(-1)).toThrow(RangeError);
    expect(() => world.cues.read(world.cues.count)).toThrow(RangeError);
    expect(() => world.cues.read(0.5)).toThrow(RangeError);

    // Custom sequences without sequenceEdges works cleanly
    const customSeqWorld = makeWorld({ sequences: ["custom_only"] });
    expect(customSeqWorld.intents.sequences.nodes).toEqual(["custom_only"]);

    // Cleared deterministically at tick boundary
    world.step();
    expect(world.cues.count).toBe(0);
  });
});

describe("kairos/sim/tags", () => {
  test("compiles DAG via Graph.dfs, enforces implied rules, and guards stale TagLeases with generations", () => {
    const graph = compileTagGraph(["active", "bound", "muted"], [["bound", "active"]]);
    const tags = makeRefTagSet(graph);
    const e = entityId(1);

    const rules = lit([
      { when: "muted", target: "active", kind: "cancels" },
      { when: "muted", target: "active", kind: "blocks" },
    ]);

    const l1 = tags.add(e, "bound");
    expect(tags.has(e, "active")).toBe(true);
    expect(tags.matches(e, { all: ["active"], any: ["bound"], none: ["muted"] })).toBe(true);

    // Muted cancels `active` -> MUST cancel `bound` which implies `active`!
    const mutedLease = tags.add(e, "muted");
    tags.applyRules(e, rules);
    expect(tags.has(e, "active")).toBe(false);
    expect(tags.count(e, "bound")).toBe(0);
    expect(l1.revoked).toBe(true);

    // Blocks rule respects implied tag (`bound` implies `active`)
    expect(canAddTag(tags, graph, e, "bound", rules)).toBe(false);

    mutedLease.revoke();
    expect(canAddTag(tags, graph, e, "bound", rules)).toBe(true);

    // Stale l1.revoke() MUST NOT decrement new lease l2!
    const l2 = tags.add(e, "bound");
    l1.revoke();
    expect(tags.count(e, "bound")).toBe(1);
    expect(l2.revoked).toBe(false);
    l2.revoke();
    expect(tags.count(e, "bound")).toBe(0);
  });
});

describe("kairos/sim/stats", () => {
  test("separates convert oversubscription from gain, chains A->B->C, rejects reverse edges, and explains accurately", () => {
    const defs = lit([
      { name: "a", base: 10 },
      { name: "b", base: 0 },
      { name: "c", base: 0 },
    ]);
    const graph = compileStatGraph(defs, [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ]);
    const store = makeStatStore(graph, defs);
    const e = entityId(1);
    store.ensure(e);

    // Reverse conversion violates DAG topological order -> must throw
    expect(() => store.addConversion({ from: "b", to: "a", ratio: 0.5 })).toThrow(RangeError);

    // 100% convert a->b + 50% gain a->c: gain must NOT throttle convert!
    store.addModifier(e, { source: "conv_ab", stat: "a", kind: "convert", value: 1.0, convertTo: "b" });
    store.addModifier(e, { source: "gain_ac", stat: "a", kind: "gain", value: 0.5, convertTo: "c" });
    // Chain 50% convert b->c on converted b (10 -> 5 stays in b, 5 flows to c)
    store.addModifier(e, { source: "conv_bc", stat: "b", kind: "convert", value: 0.5, convertTo: "c" });
    store.addModifier(e, { source: "inc_c", stat: "c", kind: "inc", value: 0.2 });
    store.addModifier(e, { source: "more_c", stat: "c", kind: "more", value: 0.5 });

    expect(store.get(e, "a")).toBeCloseTo(0, 6);
    expect(store.get(e, "b")).toBeCloseTo(5, 6);
    // c receives 5 (convert from b) + 5 (gain from a) = 10 -> * 1.2 * 1.5 = 18
    expect(store.get(e, "c")).toBeCloseTo(18, 6);

    const top = store.explain(e, "c", 3);
    expect(top.length).toBe(3);
    expect(top[0]?.source).toBe("more_c");
    expect(top[0]?.delta).toBeCloseTo(6, 6);

    // Oversubscription on convert only: 80% a->b + 80% a->c scales convert to 50%/50%
    const e2 = entityId(2);
    store.ensure(e2);
    store.addModifier(e2, { source: "c1", stat: "a", kind: "convert", value: 0.8, convertTo: "b" });
    store.addModifier(e2, { source: "c2", stat: "a", kind: "convert", value: 0.8, convertTo: "c" });
    expect(store.get(e2, "a")).toBeCloseTo(0, 6);
    expect(store.get(e2, "b")).toBeCloseTo(5, 6);
    expect(store.get(e2, "c")).toBeCloseTo(5, 6);

    // removeModifier cleanly restores base stat
    expect(store.removeModifier(e2, "c1")).toBe(1);
    expect(store.removeModifier(e2, "c2")).toBe(1);
    expect(store.get(e2, "a")).toBeCloseTo(10, 6);
  });
});

describe("kairos/sim/actions", () => {
  test("patches actions and handles re-entrant cancel() / start() inside hooks without recursion or corruption", () => {
    const base = defineAction("dash", 4, [{ key: "dash_win", fromTick: 0, toTick: 2 }]);
    const follow = defineAction("recover", 3, [{ key: "rec_win", fromTick: 0, toTick: 1 }]);
    const patched = applyActionPatches(base, [definePatch("haste", "dash", -1)]);
    expect(patched.duration).toBe(3);

    const graph = compileActionGraph([patched, follow], [["dash", "recover"]]);
    const trace: string[] = [];
    const e1 = entityId(1);
    const e2 = entityId(2);

    const rt = makeActionRuntime(graph, {
      onEnter(entity, actionId, key, tick): void {
        trace.push(`enter:${String(entity)}:${actionId}:${key}`);
        if (entity === e1 && actionId === "dash") {
          // Re-entrant cancel inside onEnter -> must exit cleanly ONCE without infinite recursion!
          rt.cancel(entity, tick);
        }
        if (entity === e2 && actionId === "dash") {
          // Re-entrant replacement inside onEnter -> replacement must survive!
          rt.start(entity, "recover", tick);
        }
      },
      onExit(entity, actionId, exitKey): void {
        trace.push(`exit:${String(entity)}:${actionId}:${exitKey}`);
      },
    });

    rt.start(e1, "dash", simTick(0));
    rt.start(e2, "dash", simTick(0));
    rt.advance(simTick(0));

    expect(rt.isActive(e1)).toBe(false);
    expect(rt.activeAction(e2)).toBe("recover");
    expect(trace).toEqual([
      "enter:1:dash:dash_win",
      "exit:1:dash:dash_win:exit",
      "enter:2:dash:dash_win",
      "exit:2:dash:dash_win:exit",
    ]);
  });
});

describe("kairos/sim/intents, plugin, world & room", () => {
  test("gates future intents by tick, drains >300 intents without lane leak, and wires SequenceGraph + Possession", () => {
    const seq = compileSequenceGraph(["a", "b"], [["a", "b"]]);
    expect(seq.canFollow("a", "b")).toBe(true);
    expect(seq.canFollow("b", "a")).toBe(false);

    const buf = makeIntentBuffer(8);
    const visited: number[] = [];
    buf.push({
      tick: simTick(5),
      controller: controllerId(1),
      seq: seqNo(1),
      intent: { kind: "discrete", actionId: "a", pressed: true },
    });
    buf.push({
      tick: simTick(1),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "a", pressed: true },
    });
    expect(buf.drainDue(simTick(1), (env) => visited.push(env.tick))).toBe(1);
    expect(visited).toEqual([1]);
    expect(buf.size).toBe(1); // tick 5 stays buffered!
    expect(buf.drainDue(simTick(5), (env) => visited.push(env.tick))).toBe(1);
    expect(visited).toEqual([1, 5]);

    const lanes = makeLaneScheduler(2, 4);
    expect(lanes.assign(controllerId(3))).toBe(1);
    const possession = makePossession();
    possession.possess(controllerId(1), entityId(10));
    expect(possession.entityOf(controllerId(1))).toBe(entityId(10));
    expect(possession.controllerOf(entityId(10))).toBe(controllerId(1));

    // Stress >300 intents through World without LaneScheduler capacity leak
    const world = makeWorld({
      actions: [defineAction("pulse", 2, [{ key: "pulse_win", fromTick: 0, toTick: 1 }])],
    });
    const actor = world.spawn();
    const ctrl = controllerId(1);
    world.possess(ctrl, actor);
    for (let t = 0; t < 300; t += 1) {
      world.pushIntent({
        tick: simTick(t),
        controller: ctrl,
        seq: seqNo(t),
        intent: { kind: "discrete", actionId: "pulse", pressed: true },
      });
      world.step();
    }
    expect(world.clock.tick).toBe(simTick(300));
  });

  test("applies plugins atomically and steps Room Effect v4 service with typed errors", async () => {
    const motion = Component.define("motion", [Col.f64("x"), Col.f64("vx")]);
    const integrate = System.define({
      id: "integrate",
      phase: 1,
      owns: lit(["motion.x"]),
      reads: lit(["motion.vx"]),
      run(world): void {
        const xCol = world.column("motion", "x");
        const vxCol = world.column("motion", "vx");
        for (let i = 0; i < world.entityCount; i += 1) {
          const slot = denseSlot(i);
          xCol.set(slot, xCol.get(slot) + vxCol.get(slot) * world.clock.fixedDt);
        }
      },
    });
    const p1 = Plugin.make({ id: "core.motion", version: "0.1.0", components: [motion], systems: [integrate] });
    const pConflict = Plugin.make({ id: "z.conflict", version: "0.1.0", components: [motion], systems: [] });

    const badReg = makePluginRegistry();
    badReg.register(p1);
    badReg.register(pConflict);
    const untouched = makeWorld();
    expect(() => badReg.apply(untouched)).toThrow(RangeError);
    // Atomic rollback: p1 must NOT have been partially applied!
    expect(untouched.hasComponent("motion")).toBe(false);
    expect(untouched.hasSystem("integrate")).toBe(false);

    const goodReg = makePluginRegistry();
    goodReg.register(p1);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const room = yield* Room;
        goodReg.apply(room.world);
        const e = yield* room.spawn;
        const slot = room.world.slotOf(e);
        if (slot !== undefined) {
          room.world.column("motion", "vx").set(slot, 60);
        }
        yield* room.step;
        return yield* room.snapshot;
      }).pipe(Effect.provide(Room.layerOf({ fixedDt: 1 / 60, seed: 7 }))),
    );
    expect(result.entityCount).toBe(1);
    expect(result.columns["motion.x"]?.get(0)).toBeCloseTo(1, 6);

    // RoomStepError genuinely catches throwing systems inside Room.step
    const stepFailure = await Effect.runPromise(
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
    expect(stepFailure).toBeInstanceOf(RoomStepError);
    expect(stepFailure.message).toBe("boom");
    expect(new RoomSpawnError({ message: "cap" })._tag).toBe("RoomSpawnError");
  });
});

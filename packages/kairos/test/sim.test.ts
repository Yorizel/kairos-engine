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
  compileLoadout,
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
import { Col, Component, denseSlot } from "kairos/sim/columns";
import { compileSequenceGraph, makeIntentScheduler } from "kairos/sim/intents";
import { Plugin } from "kairos/sim/plugin";
import { Room, RoomSpawnError, RoomStepError } from "kairos/sim/room";
import { makeSpatialFrame, normalizeSector, SECTOR_SIZE } from "kairos/sim/spatial";
import { compileStatGraph, makeStatStore } from "kairos/sim/stats";
import { canAddTag, compileTagGraph, makeRefTagSet } from "kairos/sim/tags";
import { makeWorld, System, type ValidateDisjoint } from "kairos/sim/world";

function proveOverlapRejected(): void {
  // @ts-expect-error overlapping owns and reads must fail ValidateDisjoint in tsrs
  System.define({
    id: "bad_overlap",
    phase: 1,
    owns: lit(["body.x"]),
    reads: lit(["body.x"]),
    run: () => {},
  });
}

describe("kairos/sim/columns & ValidateDisjoint", () => {
  test("generates bounded per-column Arbitrary/JsonSchema and keeps live column views across grow/despawn", async () => {
    const body = Component.define("body", [Col.f32("f"), Col.f64("x"), Col.vec3("vel"), Col.u8("flags"), Col.i32("delta")]);
    const bodyProps = body.jsonSchema.schema.properties;
    expect(Object.keys(bodyProps ?? {}).toSorted()).toEqual(["delta", "f", "flags", "vel", "x"]);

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
    expect(typeof proveOverlapRejected).toBe("function");

    const world = makeWorld({ capacity: 2, components: [body] });
    const e1 = world.spawn();
    const e2 = world.spawn();
    const xCol = world.column("body", "x");
    const flagsCol = world.column("body", "flags");

    expect(() => { flagsCol.set(denseSlot(0), 256); }).toThrow(RangeError);
    expect(() => { flagsCol.set(denseSlot(0), -1); }).toThrow(RangeError);
    expect(() => { flagsCol.set(denseSlot(0), 1.5); }).toThrow(RangeError);
    expect(() => { world.column("body", "f").set(denseSlot(0), 1e39); }).toThrow(RangeError);
    flagsCol.set(denseSlot(0), 7);
    expect(flagsCol.get(denseSlot(0))).toBe(7);

    xCol.set(denseSlot(0), 10);
    xCol.set(denseSlot(1), 20);
    const e3 = world.spawn();
    xCol.set(denseSlot(2), 30);
    expect(xCol.length).toBe(3);
    expect(xCol.get(denseSlot(2))).toBe(30);

    world.despawn(e1);
    expect(xCol.length).toBe(2);
    expect(xCol.get(denseSlot(0))).toBe(30);
    expect(world.entityAt(denseSlot(0))).toBe(e3);
    expect(world.entityAt(denseSlot(1))).toBe(e2);
    expect(() => xCol.get(denseSlot(2))).toThrow(RangeError);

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

    // Full-period Mulberry32: 100,000 steps NEVER return to initial state (kills 8,398-step cycle bug!)
    const rng = clock.stream("period_check");
    const initialState = rng.state();
    for (let i = 0; i < 100_000; i += 1) {
      rng.nextU32();
      expect(rng.state()).not.toBe(initialState);
    }

    // WakeHeap grows dynamically past initial capacity (e.g. 16 -> 500)
    const smallClock = makeSimClock({ fixedDt: 1 / 60, seed: 1, wakeCapacity: 16 });
    for (let i = 1; i <= 500; i += 1) smallClock.wakes.schedule(i, simTick(i));
    expect(smallClock.wakes.size).toBe(500);
    const bigOut = new Uint32Array(500);
    expect(smallClock.wakes.drainDue(simTick(500), bigOut)).toBe(500);
    expect(bigOut[0]).toBe(1);
    expect(bigOut[499]).toBe(500);
  });
});

describe("kairos/sim/spatial & unified contacts + emitContactAt", () => {
  test("handles flattened hierarchy, 512m sectors, overflow PhaseMask, Shape contacts, and zero-alloc CueQueue accessors", () => {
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

    expect(() => { spatial.setParent(grand, child); }).toThrow(RangeError);
    expect(() => { spatial.setParent(grand, entityId(999)); }).toThrow(RangeError);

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

    spatial.remove(parent);
    expect(spatial.parentOf(child)).toBe(0);

    // 1 single spatial scan routing different cues per target via emitContactAt + zero-alloc cueIdAt/sourceAt/targetAt
    const world = makeWorld({ tags: ["solid", "evading"] });
    const src = world.spawn();
    const t1 = world.spawn();
    const t2 = world.spawn();
    const p0 = phaseMask(0);
    for (const id of [src, t1, t2]) world.spatial.setPhase(id, p0);
    world.spatial.setLocal(src, 0, 0, 0, 0);
    world.spatial.setLocal(t1, 3, 0, 4, 0);
    world.spatial.setLocal(t2, 0, 0, 2, 0);
    world.addTag(t1, "solid");
    world.addTag(t2, "evading");

    const contacts = world.queryShapeContacts({ shape: "sphere", radius: 6 }, src, 0, p0, { excludeSource: src });
    expect(contacts.count).toBe(2);

    const contactCue = cueBinding("on_event", "contact", "vfx.contact");
    const evadeCue = cueBinding("on_event", "evade", "vfx.evade");
    for (let i = 0; i < contacts.count; i += 1) {
      const target = contacts.targetAt(i);
      const binding = world.tags.has(target, "evading") ? evadeCue : contactCue;
      world.cues.emitContactAt(binding, src, contacts, i);
    }
    expect(world.cues.count).toBe(2);
    expect(world.cues.cueIdAt(0)).toBe("vfx.contact");
    expect(world.cues.sourceAt(0)).toBe(src);
    expect(world.cues.targetAt(0)).toBe(t1);
    expect(world.cues.cueIdAt(1)).toBe("vfx.evade");
    expect(world.cues.targetAt(1)).toBe(t2);
  });
});

describe("kairos/sim/tags & stats", () => {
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
    l1.revoke();
    expect(tags.count(e, "bound")).toBe(1);
    expect(l2.revoked).toBe(false);

    const w = makeWorld({ tags: ["active"] });
    const dead = w.spawn();
    w.despawn(dead);
    expect(() => w.addTag(dead, "active")).toThrow(RangeError);
  });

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

    expect(() => { store.addConversion({ from: "a", to: "isolated", ratio: 0.5 }); }).toThrow(RangeError);
    expect(() => { store.addConversion({ from: "b", to: "a", ratio: 0.5 }); }).toThrow(RangeError);

    store.addModifier(e, { source: "conv_ab", stat: "a", kind: "convert", value: 1.0, convertTo: "b" });
    store.addModifier(e, { source: "gain_ac", stat: "a", kind: "gain", value: 0.5, convertTo: "c" });
    store.addModifier(e, { source: "conv_bc", stat: "b", kind: "convert", value: 0.5, convertTo: "c" });

    expect(store.get(e, "a")).toBeCloseTo(0, 6);
    expect(store.get(e, "b")).toBeCloseTo(5, 6);
    expect(store.get(e, "c")).toBeCloseTo(10, 6);

    const explainA = store.explain(e, "a", 4);
    expect(explainA.some((entry) => entry.kind === "convertOut" && entry.source === "conv_ab" && entry.delta === -10)).toBe(true);
    const explainC = store.explain(e, "c", 4);
    expect(explainC.some((entry) => entry.source === "conv_bc" && entry.kind === "convertIn")).toBe(true);
    expect(explainC.some((entry) => entry.source === "gain_ac" && entry.kind === "gainIn")).toBe(true);

    const eNeg = entityId(2);
    store.ensure(eNeg);
    store.setBase(eNeg, "a", -10);
    store.addModifier(eNeg, { source: "conv_ab", stat: "a", kind: "convert", value: 0.5, convertTo: "b" });
    expect(store.get(eNeg, "a")).toBe(-10);
    expect(store.get(eNeg, "b")).toBe(0);
  });
});

describe("kairos/sim/actions (I02 phased ActionPatch + per-window dedup #12 + grantTags auto-cancel)", () => {
  test("compiles ActionPatch deterministically in phase order 0->10->20->30->40 and swaps loadouts in O(1)", () => {
    const base = defineAction({
      id: "strike",
      duration: 16,
      cooldownTicks: 10,
      volume: { shape: "cone", radius: 3, halfAngleRad: Math.PI / 4, halfHeight: 1.5 },
      windows: [{ key: "active", fromTick: 4, toTick: 8, maxHitsPerTarget: 1 }],
    });

    // Pass patches intentionally OUT OF ORDER — compiler must sort 0 -> 10 -> 20 -> 30 -> 40!
    const loadout = compileLoadout([base], [
      definePatch({ id: "p40", actionId: "strike", phase: PATCH_PHASE_EFFECTS, powerScaleMul: 1.5, addGrantTags: ["acting"] }),
      definePatch({ id: "p20_scale", actionId: "strike", phase: PATCH_PHASE_VOLUME, volumeScale: 2, maxHitsPerTarget: 2 }),
      definePatch({ id: "p0_base", actionId: "strike", phase: PATCH_PHASE_BASE, durationDelta: -2, setVolume: { shape: "corridor", length: 5, halfWidth: 1, halfHeight: 1.5 } }),
      definePatch({ id: "p30_hook", actionId: "strike", phase: PATCH_PHASE_CONTACT, addContactHooks: [{ id: "h1", key: "pulse", magnitude: 10 }] }),
      definePatch({ id: "p10_proxy", actionId: "strike", phase: PATCH_PHASE_DELIVERY, setDelivery: { kind: "spawn_proxy", proxyId: "orb", count: 3, lifetimeTicks: 30 } }),
    ]);

    const compiled = loadout.action("strike");
    expect(compiled.duration).toBe(14);
    expect(compiled.delivery).toEqual({ kind: "spawn_proxy", proxyId: "orb", count: 3, lifetimeTicks: 30 });
    // Phase 0 set corridor length=5, then Phase 20 scaled x2 -> length=10!
    expect(compiled.volume).toEqual({ shape: "corridor", length: 10, halfWidth: 2, halfHeight: 1.5 });
    expect(compiled.windows[0]?.maxHitsPerTarget).toBe(2);
    expect(compiled.contactHooks.length).toBe(1);
    expect(compiled.powerScale).toBeCloseTo(1.5, 6);
    expect(compiled.grantTags).toEqual(["acting"]);
    expect(loadout.appliedPatchIds).toEqual(["p0_base", "p10_proxy", "p20_scale", "p30_hook", "p40"]);
  });

  test("enforces per-window target hit deduplication (#12), cooldowns, action grantTags auto-cancel, and grow() mid-advance", () => {
    const base = defineAction({
      id: "sweep",
      duration: 6,
      cooldownTicks: 8,
      grantTags: ["acting"],
      blockedByTags: ["staggered"],
      windows: [{ key: "arc", fromTick: 1, toTick: 5, maxHitsPerTarget: 1 }],
    });

    const world = makeWorld({
      tags: ["acting", "staggered"],
      interactionRules: [
        { when: "staggered", target: "acting", kind: "cancels" },
        { when: "staggered", target: "acting", kind: "blocks" },
      ],
      actions: [base],
    });
    const actor = world.spawn();
    const target = world.spawn();
    world.possess(controllerId(1), actor);

    world.intents.push({
      tick: simTick(0),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "sweep", pressed: true },
    });
    world.step(); // tick 0: action starts, grants `acting`, sets per-action cooldown = 8
    expect(world.tickIntents.startedAt(0)).toBe(true);
    expect(world.tags.has(actor, "acting")).toBe(true);
    expect(world.cooldownRemaining(actor, "sweep")).toBe(7);

    world.step(); // tick 1: enters `arc` window (emits both "enter" and "active")
    expect(world.windowEvents.count).toBe(2);
    expect(world.windowEvents.phaseAt(0)).toBe("enter");
    expect(world.windowEvents.phaseAt(1)).toBe("active");
    expect(world.actions.recordWindowHit(actor, 0, target)).toBe(true);
    expect(world.actions.recordWindowHit(actor, 0, target)).toBe(false);

    world.step(); // tick 2: still inside [1, 5) -> emits "active" without re-entering!
    expect(world.windowEvents.count).toBe(1);
    expect(world.windowEvents.phaseAt(0)).toBe("active");

    // Zero-length window (fromTick === toTick) stays open during tick === toTick so recordWindowHit succeeds!
    const wZero = makeWorld({
      actions: [defineAction({ id: "snap", duration: 3, windows: [{ key: "instant", fromTick: 1, toTick: 1 }] })],
    });
    const zActor = wZero.spawn();
    const zTarget = wZero.spawn();
    wZero.actions.start(zActor, "snap", simTick(0));
    wZero.step(); // tick 0
    wZero.step(); // tick 1 === fromTick === toTick
    expect(wZero.actions.recordWindowHit(zActor, 0, zTarget)).toBe(true);
    expect(wZero.actions.recordWindowHit(zActor, 0, zTarget)).toBe(false);
    wZero.step(); // tick 2: window exited -> hits rejected
    expect(wZero.actions.recordWindowHit(zActor, 0, zTarget)).toBe(false);

    // Per-entity setLoadout swaps compiled actions in O(1) and updates StateHash!
    const hBefore = world.snapshot().stateHash;
    const altLoadout = compileLoadout([base], [
      definePatch({ id: "multi", actionId: "sweep", phase: PATCH_PHASE_VOLUME, maxHitsPerTarget: 2 }),
    ]);
    world.actions.setLoadout(actor, altLoadout);
    expect(world.actions.loadoutOf(actor)).toBe(altLoadout);
    expect(world.actions.compiledAction(actor, "sweep")?.windows[0]?.maxHitsPerTarget).toBe(2);
    expect(world.snapshot().stateHash).not.toBe(hBefore);

    // InteractionRule `staggered cancels acting` AUTOMATICALLY cancels the active action!
    world.addTag(actor, "staggered");
    expect(world.actions.isActive(actor)).toBe(false);
    expect(world.tags.has(actor, "acting")).toBe(false);

    // Despawn cleans loadout and rejects setting loadout on dead entity
    world.despawn(actor);
    expect(() => { world.actions.setLoadout(actor, altLoadout); }).toThrow(RangeError);

    // Mid-advance grow() preserves iteration of all entities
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

describe("kairos/sim/intents, declarative plugins, full StateHash & Room", () => {
  test("drains intents in strict global order, canonicalizes full StateHash, and runs Room Layer.sync", async () => {
    const seq = compileSequenceGraph(["a", "b"], [["a", "b"]]);
    expect(seq.has("a")).toBe(true);
    expect(seq.canFollow("a", "b")).toBe(true);
    expect(seq.nextOf("a")).toEqual(["b"]);

    const sched = makeIntentScheduler(seq, 16);
    const seen: number[] = [];
    for (const env of [
      { tick: simTick(2), controller: controllerId(1), seq: seqNo(0), intent: lit({ kind: "discrete", actionId: "a", pressed: true }) },
      { tick: simTick(1), controller: controllerId(2), seq: seqNo(0), intent: lit({ kind: "discrete", actionId: "a", pressed: true }) },
    ]) {
      sched.push(env);
    }
    sched.drainDue(simTick(2), (env) => {
      seen.push(env.tick);
    });
    expect(seen).toEqual([1, 2]);

    const wA = makeWorld({ tags: ["marked"], actions: [defineAction({ id: "pulse", duration: 4, windows: [{ key: "p", fromTick: 0, toTick: 2 }] })] });
    const wB = makeWorld({ tags: ["marked"], actions: [defineAction({ id: "pulse", duration: 4, windows: [{ key: "p", fromTick: 0, toTick: 2 }] })] });
    const ea = wA.spawn();
    const eb = wB.spawn();
    const ea2 = wA.spawn();
    const eb2 = wB.spawn();
    wA.clock.wakes.schedule(10, simTick(5));
    wA.clock.wakes.schedule(20, simTick(6));
    wB.clock.wakes.schedule(20, simTick(6));
    wB.clock.wakes.schedule(10, simTick(5));
    wA.actions.start(ea, "pulse", simTick(0));
    wA.actions.start(ea2, "pulse", simTick(0));
    wB.actions.start(eb2, "pulse", simTick(0));
    wB.actions.start(eb, "pulse", simTick(0));
    expect(wA.snapshot().stateHash).toBe(wB.snapshot().stateHash);

    const s1 = System.define({ id: "p1", phase: 1, owns: lit([]), reads: lit([]), run: () => {} });
    const s2 = System.define({ id: "p2", phase: 2, owns: lit([]), reads: lit([]), run: () => {} });
    const wSys = makeWorld({ systems: [s1, s2] });
    expect(() => { wSys.setSystems([s2, s1]); }).toThrow(RangeError);
    expect(() => { wSys.setSystems([System.define({ id: "p1", phase: 1, owns: lit([]), reads: lit([]), run: () => {} }), s2]); }).toThrow(RangeError);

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
        room.world.addSystem(System.define({ id: "boom", phase: 1, owns: lit([]), reads: lit([]), run: () => { throw new Error("boom"); } }));
        return yield* room.step.pipe(Effect.flip);
      }).pipe(Effect.provide(Room.layer)),
    );
    expect(err).toBeInstanceOf(RoomStepError);
    expect(err.message).toBe("boom");
    expect(new RoomSpawnError({ message: "cap", cause: new Error("cap") })._tag).toBe("RoomSpawnError");
  });
});

import { describe, expect, test } from "bun:test";
import { cueBinding } from "kairos/protocol/cue";
import { controllerId, entityId, lit, seqNo, simTick } from "kairos/protocol/ids";
import { phaseMask } from "kairos/protocol/phase";
import { compileProfile, defineAction, definePatch, makeActionRuntime } from "kairos/sim/actions";
import { makeSimClock } from "kairos/sim/clock";
import { Col, Component, denseSlot, Transform } from "kairos/sim/columns";
import { Event } from "kairos/sim/events";
import { StateMachine } from "kairos/sim/fsm";
import { makeIntentScheduler } from "../src/sim/intents.ts";
import { Plugin, Table } from "kairos/sim/plugin";
import { definePrefab, part } from "kairos/sim/prefab";
import { compileStatGraph, makeStatStore } from "kairos/sim/stats";
import { System, type ValidateDisjoint, type ViewOf } from "kairos/sim/system";
import { canAddTag, compileTagGraph, makeRefTagSet } from "kairos/sim/tags";
import { makeWorld } from "kairos/sim/world";
import { runSharedWorldHashes } from "./_determinism_fixture.ts";

const Body = Component.define("body", { f: Col.f64, x: Col.f64, flags: Col.u8, delta: Col.i32 });
const Marker = Component.define("marker", { weight: Col.f64 });
const Motion = Component.define("motion", { vx: Col.f64 });
const Meter = Component.define("meter", { value: Col.f64, peak: Col.f64, owner: Col.entity });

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

describe("kairos/sim unified ECS (32nd component bit 31, nested arena queries, identity, strict scoped SystemView)", () => {
  test("matches bit 31, supports nested arena queries, enforces component identity, and guards spatial reads", () => {
    const ok: ValidateDisjoint<"a", "b"> = true;
    expect(ok).toBe(true);
    expect(typeof proveOverlapRejected).toBe("function");

    // 64 components total (Transform = bit 0, c1..c63 = bits 1..63) — both bit 31 AND bit 63 MUST match query()!
    const extraComps = Array.from({ length: 63 }, (_, i) => Component.define(`c_${String(i + 1)}`, { v: Col.u8 }));
    const c31 = extraComps[30];
    const c63 = extraComps[62];
    expect(c31).toBeDefined();
    expect(c63).toBeDefined();
    const w64 = makeWorld({ plugins: [Plugin.make({ id: "p64", components: extraComps })] });
    const e64 = w64.spawn();
    const eOther = w64.spawn();
    if (c31 !== undefined && c63 !== undefined) {
      w64.attach(e64, c31);
      w64.attach(e64, c63);
      expect(w64.has(e64, c31)).toBe(true);
      expect(w64.has(e64, c63)).toBe(true);
      const q63 = w64.query({ all: [c31, c63] });
      expect(q63.count).toBe(1);
      expect(q63.entityAt(0)).toBe(e64);
      const qNone63 = w64.query({ all: [Transform], none: [c63] });
      expect(qNone63.count).toBe(1);
      expect(qNone63.entityAt(0)).toBe(eOther);
    }
    const c65 = Component.define("c_overflow", { v: Col.u8 });
    expect(() => makeWorld({ plugins: [Plugin.make({ id: "p65", components: [...extraComps, c65] })] })).toThrow(RangeError);

    expect(() => Component.define("stat.foo", { v: Col.f64 })).toThrow(RangeError);
    const FakeTransform = Component.define("transform", { extra: Col.f64 });
    expect(() => makeWorld({ plugins: [Plugin.make({ id: "fake_tx", components: [FakeTransform] })] })).toThrow(RangeError);

    const world = makeWorld({ capacity: 2, plugins: [Plugin.make({ id: "ecs", components: [Body, Marker] })] });
    const e1 = world.spawn();
    const e2 = world.spawn();
    const e3 = world.spawn();
    const e4 = world.spawn();
    for (const id of [e1, e2, e3, e4]) world.attach(id, Body);
    world.attach(e2, Marker);

    const outer = world.query({ all: [Body] });
    const visited = { value: 0 };
    for (let i = 0; i < outer.count; i += 1) {
      const inner = world.query({ all: [Body, Marker] });
      expect(inner.count).toBe(1);
      expect(outer.entityAt(i)).toBeGreaterThanOrEqual(1);
      visited.value += 1;
    }
    expect(visited.value).toBe(4);
    world.step();
    expect(() => outer.count).toThrow(RangeError);

    const xCol = world.write(Body.fields.x);
    expect(() => { world.write(Body.fields.flags).set(denseSlot(0), 256); }).toThrow(RangeError);
    xCol.set(denseSlot(0), 10);
    xCol.set(denseSlot(3), 40);
    world.despawn(e1);
    expect(xCol.length).toBe(3);
    expect(xCol.get(denseSlot(0))).toBe(40);
    expect(world.entityAt(denseSlot(0))).toBe(e4);
    // Detaching Transform turns an entity into a pure data entity excluded from queryEntityContacts!
    world.detach(e2, Transform);
    expect(world.has(e2, Transform)).toBe(false);
    const hitsAtOrigin = world.queryEntityContacts(e3, { shape: "sphere", radius: 1 }, phaseMask(0));
    const hitIds = Array.from({ length: hitsAtOrigin.count }, (_, i) => hitsAtOrigin.targetAt(i));
    expect(hitIds.includes(e2)).toBe(false);
    expect(() => { world.spatial.worldPosition(e2, new Float64Array(3)); }).toThrow(RangeError);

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
                v.queryEntityContacts(v.entityAt(denseSlot(0)), { shape: "sphere", radius: 5 }, phaseMask(0));
              },
            }),
          ],
        }),
      ],
    });
    wSpatialGuard.spawn();
    expect(() => { wSpatialGuard.step(); }).toThrow(RangeError);
  });
});

describe("kairos/sim/clock (full-period Mulberry32)", () => {
  test("maintains immutable seed and 100k-step full-period Mulberry32 without cycling", () => {
    const clock = makeSimClock({ fixedDt: 1 / 60, seed: 42 });
    const rng = clock.stream("period_check");
    const initialState = rng.state();
    for (let i = 0; i < 100_000; i += 1) {
      rng.nextU32();
      expect(rng.state()).not.toBe(initialState);
    }
  });
});

describe("kairos/sim/spatial (flat f64 Transform, defensive sockets, nested contact arena)", () => {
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

    const outerContacts = world.queryEntityContacts(src, { shape: "cone", radius: 5, halfAngleRad: Math.PI / 4, halfHeight: 1 }, p0, { excludeSource: src });
    expect(outerContacts.count).toBe(2);
    expect(outerContacts.nearest()).toBe(1); // t2 at z=2 is nearer than t1 at z=3!
    expect(outerContacts.distance(1)).toBeCloseTo(2, 6);
    expect(outerContacts.distance(0)).toBeCloseTo(3, 6);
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

describe("kairos/sim v0.4.0 — Timed Tags, Generic Path ActionPatch, Auto-Reverting setProfile, 5-op Effects, Prefab, CommandQueue, Cues & bufferTicks", () => {
  test("expires timed tags deterministically, buffers intents across lockouts, and clears buffer on interruption", () => {
    const sweep = defineAction({
      id: "sweep",
      duration: 4,
      gate: { none: ["locked", "halted"] },
      grantTags: ["acting"],
      effects: [{ op: "tag", target: "source", tag: "locked", ticks: 3 }],
      windows: [{ key: "arc", fromTick: 1, toTick: 3 }],
    });
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "timed_buf",
          tags: ["acting", "locked", "halted"],
          interactionRules: [{ when: "halted", target: "acting", kind: "cancels" }],
          actions: [sweep],
        }),
      ],
    });
    const actor = world.spawn();
    world.possess(controllerId(1), actor);

    // Put a 2-tick timed lock on actor at tick 0 -> expires at tick 2!
    const lease = world.addTag(actor, "locked", { ticks: 2 });
    expect(lease?.revoked).toBe(false);
    expect(world.tags.has(actor, "locked")).toBe(true);

    // Push discrete intent at tick 0 with bufferTicks: 4 -> cannot start at tick 0 or 1, MUST auto-start at tick 2!
    world.intents.push({
      tick: simTick(0),
      controller: controllerId(1),
      seq: seqNo(0),
      bufferTicks: 4,
      intent: { kind: "discrete", actions: ["sweep"], pressed: true },
    });
    world.step(); // tick 0: locked -> buffered
    expect(world.actions.isActive(actor)).toBe(false);
    expect(world.intents.bufferedSize).toBe(1);
    world.step(); // tick 1: still locked -> still buffered
    expect(world.actions.isActive(actor)).toBe(false);
    world.step(); // tick 2: timed tag expired -> buffered intent fires automatically!
    expect(world.actions.isActive(actor)).toBe(true);
    expect(world.intents.bufferedSize).toBe(0);
    expect(lease?.revoked).toBe(true);

    // Buffer another press during active action, then interrupt with "halted" -> cancels action AND clears buffer!
    world.intents.push({
      tick: simTick(3),
      controller: controllerId(1),
      seq: seqNo(1),
      bufferTicks: 5,
      intent: { kind: "discrete", actions: ["sweep"], pressed: true },
    });
    world.step(); // tick 3: buffered
    expect(world.intents.bufferedSize).toBe(1);
    world.addTag(actor, "halted", { ticks: 2 });
    expect(world.actions.isActive(actor)).toBe(false);
    expect(world.intents.bufferedSize).toBe(0);
  });

  test("compiles generic path ActionPatch, validates tags upfront, and auto-applies/reverts passive modifiers & tags in setProfile", () => {
    const base = defineAction({
      id: "strike",
      duration: 12,
      params: { scale: 1.0 },
      windows: [
        {
          key: "arc",
          fromTick: 2,
          toTick: 6,
          volume: { shape: "cone", radius: 3, halfAngleRad: Math.PI / 4, halfHeight: 1.5 },
          limitPerTarget: 1,
        },
      ],
    });
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "prof",
          tags: ["acting", "empowered", "marked"],
          stats: [{ name: "rate", base: 10 }],
          actions: [base],
        }),
      ],
    });
    const actor = world.spawn();

    // Upfront tag validation rejects unknown tags at compileProfile time (4-arg fixed signature: passives, tagGraph)!
    expect(() =>
      compileProfile(
        [base],
        [definePatch({ id: "bad_tag", target: "strike", phase: 1, patch: (a) => ({ ...a, grantTags: [...a.grantTags, "nonexistent"] }) })],
        undefined,
        world.tagGraph,
      ),
    ).toThrow(RangeError);

    // Arbitrary integer phases sorted deterministically: 5 -> 25 + typed passives!
    const profA = compileProfile(
      [base],
      [
        definePatch({
          id: "p25",
          target: "strike",
          phase: 25,
          patch: (a) => ({
            ...a,
            windows: a.windows.map((win) =>
              win.key === "arc" && win.volume?.shape === "cone"
                ? { ...win, volume: { ...win.volume, radius: win.volume.radius * 2 }, limitPerTarget: 3 }
                : win,
            ),
          }),
        }),
        definePatch({
          id: "p5",
          target: "strike",
          phase: 5,
          patch: (a) => ({
            ...a,
            duration: a.duration + 4,
            params: { ...a.params, scale: 2.5 },
            grantTags: [...a.grantTags, "acting"],
          }),
        }),
      ],
      {
        tags: ["empowered"],
        modifiers: [{ source: "profA", stat: "rate", kind: "flat", value: 5 }],
      },
      world.tagGraph,
    );
    const compiled = profA.action("strike");
    expect(compiled.duration).toBe(16);
    expect(compiled.params["scale"]).toBe(2.5);
    expect(compiled.windows[0]?.volume).toEqual({ shape: "cone", radius: 6, halfAngleRad: Math.PI / 4, halfHeight: 1.5 });
    expect(compiled.windows[0]?.limitPerTarget).toBe(3);
    expect(profA.appliedPatchIds).toEqual(["p5", "p25"]);

    // setProfile automatically applies AND reverts passive modifiers & tags!
    world.setProfile(actor, profA);
    expect(world.tags.has(actor, "empowered")).toBe(true);
    expect(world.stats.get(actor, "rate")).toBe(15);

    world.setProfile(actor, undefined);
    expect(world.tags.has(actor, "empowered")).toBe(false);
    expect(world.stats.get(actor, "rate")).toBe(10);

    // Content hash distinguishes same patch ID with different values
    const prof1 = compileProfile([base], [definePatch({ id: "same", target: "strike", phase: 1, patch: (a) => ({ ...a, duration: a.duration + 1 }) })]);
    const prof2 = compileProfile([base], [definePatch({ id: "same", target: "strike", phase: 1, patch: (a) => ({ ...a, duration: a.duration + 20 }) })]);
    expect(prof1.contentHash).not.toBe(prof2.contentHash);
  });

  test("executes all 5 EffectOps (add, max, tag, spawn, cue), Prefab, inter-phase CommandQueue, and declarative cues (on_window, on_tag_enter, on_contact)", () => {
    const sparkPrefab = definePrefab({
      id: "spark",
      components: [{ component: Meter, values: { value: 7, peak: 7 } }],
      tags: ["sparked"],
      phase: phaseMask(0),
      ownerField: Meter.fields.owner,
    });

    const waveAction = defineAction({
      id: "wave",
      duration: 5,
      windows: [
        {
          key: "pulse_win",
          fromTick: 0,
          toTick: 2,
          volume: { shape: "sphere", radius: 5 },
          limitPerTarget: 1,
          effects: [
            { op: "add", target: "target", field: Meter.fields.value, value: { base: 10, terms: [{ of: "source", stat: "rate", mul: 2 }] }, when: { all: ["vulnerable"] } },
            { op: "max", target: "target", field: Meter.fields.peak, value: 42 },
            { op: "tag", target: "target", tag: "marked", ticks: 3 },
            { op: "spawn", prefabId: "spark", count: 1, offset: { x: 1, y: 0, z: 0 } },
            { op: "cue", cueId: "vfx.effect_cue" },
          ],
        },
      ],
    });

    const phase2SawSpawnedSpark = { value: false };
    const plugin = Plugin.make({
      id: "full_data",
      tags: ["vulnerable", "marked", "sparked"],
      stats: [{ name: "rate", base: 5 }],
      actions: [waveAction],
      prefabs: [sparkPrefab],
      cues: [
        { on: "on_window", key: "pulse_win", cueId: "vfx.win_enter" },
        { on: "on_tag_enter", key: "marked", cueId: "vfx.tag_marked" },
        { on: "on_contact", key: "wave", cueId: "vfx.contact_wave" },
      ],
      components: [Meter],
      systems: [
        System.define({
          id: "emit_contacts_p1",
          phase: 1,
          owns: [Meter.fields.value, Meter.fields.peak],
          reads: [Transform.fields.x, Transform.fields.y, Transform.fields.z, Transform.fields.yaw],
          run(w): void {
            for (let i = 0; i < w.windowEvents.count; i += 1) {
              if (w.windowEvents.phaseAt(i) === "active") {
                w.emitWindowContacts(w.windowEvents.entityAt(i), w.windowEvents.windowIndexAt(i), phaseMask(0));
              }
            }
          },
        }),
        System.define({
          id: "observe_spark_p2",
          phase: 2,
          owns: [],
          reads: [Meter.fields.owner],
          run(w): void {
            const ownerCol = w.read(Meter.fields.owner);
            const q = w.query({ all: [Meter] });
            for (let i = 0; i < q.count; i += 1) {
              if (ownerCol.get(q.slotAt(i)) !== 0) phase2SawSpawnedSpark.value = true;
            }
          },
        }),
      ],
    });

    const world = makeWorld({ plugins: [plugin] });
    const src = world.spawn();
    const tgt = world.spawn();
    world.attach(tgt, Meter);
    world.spatial.setPhase(src, phaseMask(0));
    world.spatial.setPhase(tgt, phaseMask(0));
    world.addTag(tgt, "vulnerable");
    const tSlot = world.slotOf(tgt);
    if (tSlot !== undefined) world.write(Transform.fields.z).set(tSlot, 2);

    world.actions.start(src, "wave", simTick(0));
    world.step(); // tick 0: window enters -> phase 1 emits contacts (add 10+5*2=20, max 42, tag marked, spawn spark via CommandQueue) -> flushed before phase 2!

    expect(tSlot !== undefined && world.read(Meter.fields.value).get(tSlot)).toBe(20);
    expect(tSlot !== undefined && world.read(Meter.fields.peak).get(tSlot)).toBe(42);
    expect(world.tags.has(tgt, "marked")).toBe(true);
    expect(phase2SawSpawnedSpark.value).toBe(true);
    expect(world.entityCount).toBe(3);

    // All 4 cues fired cleanly: on_window, on_tag_enter, cue EffectOp, and on_contact!
    const cueIds: string[] = [];
    for (let i = 0; i < world.cues.count; i += 1) cueIds.push(world.cues.cueIdAt(i));
    expect(cueIds).toContain("vfx.win_enter");
    expect(cueIds).toContain("vfx.tag_marked");
    expect(cueIds).toContain("vfx.effect_cue");
    expect(cueIds).toContain("vfx.contact_wave");
  });

  test("regression proofs for all 13 sim MUST-FIX findings from Claude Opus 5.6 audit", () => {
    const Bag = Component.define("bag", { count: Col.u16 });

    // #1 + #2: owns & Transform read guards cannot be bypassed via view.actions.start or spawn/cue effects!
    const writeAct = defineAction({
      id: "w_act",
      duration: 3,
      effects: [{ op: "add", target: "source", field: Bag.fields.count, value: 5 }],
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const wGuard1 = makeWorld({
      plugins: [
        Plugin.make({
          id: "g1",
          components: [Bag],
          actions: [writeAct],
          systems: [
            System.define({
              id: "bypass_act",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                v.actions.start(v.entityAt(denseSlot(0)), "w_act", v.clock.tick);
              },
            }),
          ],
        }),
      ],
    });
    wGuard1.attach(wGuard1.spawn(), Bag);
    expect(() => { wGuard1.step(); }).toThrow(RangeError);

    const pDummy = definePrefab({ id: "dummy" });
    const wGuard2 = makeWorld({
      plugins: [
        Plugin.make({
          id: "g2",
          prefabs: [pDummy],
          systems: [
            System.define({
              id: "bypass_tx",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                const e0 = v.entityAt(denseSlot(0));
                v.applyEffects(e0, e0, [{ op: "spawn", prefabId: "dummy" }]);
              },
            }),
          ],
        }),
      ],
    });
    wGuard2.spawn();
    expect(() => { wGuard2.step(); }).toThrow(RangeError);

    // #3 + #4: mid-action setProfile keeps running ActionDef AND StateHash distinguishes in-flight window content!
    const a1 = defineAction({
      id: "hit_act",
      duration: 8,
      windows: [{ key: "w", fromTick: 0, toTick: 4, volume: { shape: "sphere", radius: 5 }, effects: [{ op: "add", target: "target", field: Bag.fields.count, value: 1 }] }],
    });
    const a100 = defineAction({
      id: "hit_act",
      duration: 8,
      windows: [{ key: "w", fromTick: 0, toTick: 7, volume: { shape: "sphere", radius: 5 }, effects: [{ op: "add", target: "target", field: Bag.fields.count, value: 100 }] }],
    });
    const wSwapA = makeWorld({ plugins: [Plugin.make({ id: "sw", components: [Bag], actions: [a1] })] });
    const wSwapB = makeWorld({ plugins: [Plugin.make({ id: "sw", components: [Bag], actions: [a100] })] });
    const sa = wSwapA.spawn();
    const ta = wSwapA.spawn();
    const sb = wSwapB.spawn();
    wSwapA.attach(ta, Bag);
    wSwapA.actions.start(sa, "hit_act", simTick(0));
    wSwapB.actions.start(sb, "hit_act", simTick(0));
    wSwapA.step();
    wSwapB.step();
    expect(wSwapA.snapshot().stateHash).not.toBe(wSwapB.snapshot().stateHash); // #4: in-flight window toTick differs!
    wSwapA.setProfile(sa, compileProfile([a100], []));
    expect(wSwapA.emitWindowContacts(sa, 0, phaseMask(0)).count).toBe(1);
    expect(wSwapA.read(Bag.fields.count).get(denseSlot(1))).toBe(1); // #3: ran original add 1, NOT swapped add 100!

    // #5: bufferTicks undefined vs 0 hash differently!
    const wBufU = makeWorld({ defaultBufferTicks: 5 });
    const wBuf0 = makeWorld({ defaultBufferTicks: 5 });
    wBufU.intents.push({ tick: simTick(2), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["x"], pressed: true } });
    wBuf0.intents.push({ tick: simTick(2), controller: controllerId(1), seq: seqNo(0), bufferTicks: 0, intent: { kind: "discrete", actions: ["x"], pressed: true } });
    expect(wBufU.snapshot().stateHash).not.toBe(wBuf0.snapshot().stateHash);

    // #6 + #7 + #8: profile passive cancel rules fire, cancelling passive buff does NOT kill unrelated action, cancel bumps generation so old timer cannot kill new tag!
    const actFree = defineAction({ id: "free", duration: 6, windows: [{ key: "w", fromTick: 0, toTick: 4 }] });
    const actTagged = defineAction({ id: "tagged", duration: 6, grantTags: ["acting"], windows: [{ key: "w", fromTick: 0, toTick: 4 }] });
    const wTags = makeWorld({
      plugins: [
        Plugin.make({
          id: "tg",
          tags: ["acting", "halted", "buff", "dispel", "x"],
          interactionRules: [
            { when: "halted", target: "acting", kind: "cancels" },
            { when: "dispel", target: "buff", kind: "cancels" },
          ],
          actions: [actFree, actTagged],
        }),
      ],
    });
    const et = wTags.spawn();
    const buffProf = compileProfile([actFree, actTagged], [], { tags: ["buff"] }, wTags.tagGraph);
    const haltProf = compileProfile([actFree, actTagged], [], { tags: ["halted"] }, wTags.tagGraph);
    wTags.setProfile(et, buffProf);
    wTags.actions.start(et, "free", simTick(0));
    const firstDispel = wTags.addTag(et, "dispel");
    expect(wTags.actions.isActive(et)).toBe(true); // #7: cancelling passive buff did NOT cancel unrelated action!
    firstDispel?.revoke();

    wTags.actions.start(et, "tagged", simTick(0));
    wTags.setProfile(et, haltProf);
    expect(wTags.actions.isActive(et)).toBe(false); // #6: profile passive halted cancelled acting action!

    const timedBuff = wTags.addTag(et, "buff", { ticks: 2 });
    const cancelBuff = wTags.addTag(et, "dispel"); // cancels buff -> bumps generation without cancelling timer
    expect(timedBuff?.revoked).toBe(true);
    cancelBuff?.revoke();
    wTags.addTag(et, "buff"); // permanent tag after cancel
    wTags.step();
    wTags.step();
    wTags.step();
    expect(wTags.tags.has(et, "buff")).toBe(true); // #8: old timer did NOT release permanent tag!

    // #9 + #10 + #11: modifier revert by ID (no over-removal, no leak on bad stat), SpawnOptions pose overrides Prefab Transform, upfront validation & u16 saturation!
    const prefTx = definePrefab({
      id: "unit",
      components: [{ component: Transform, values: { y: 2 } }, { component: Bag, values: { count: 3 } }],
      modifiers: [{ source: "gear", stat: "atk", kind: "flat", value: 5 }],
    });
    const actMod = defineAction({
      id: "swing",
      duration: 4,
      statModifiers: [{ source: "gear", stat: "atk", kind: "flat", value: 3 }],
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const wMod = makeWorld({
      plugins: [Plugin.make({ id: "m", stats: [{ name: "atk", base: 10 }], components: [Bag], prefabs: [prefTx], actions: [actMod] })],
    });
    const eu = wMod.spawnPrefab("unit", { y: 50 });
    expect(wMod.read(Transform.fields.y).get(denseSlot(0))).toBe(50); // #10: SpawnOptions y=50 overrides prefab y=2!
    wMod.actions.start(eu, "swing", simTick(0));
    expect(wMod.stats.get(eu, "atk")).toBe(18);
    wMod.actions.cancel(eu, simTick(0));
    expect(wMod.stats.get(eu, "atk")).toBe(15); // #9: prefab "gear" (+5) preserved when action "gear" (+3) reverted!

    // Bad profile modifier throws upfront without leaking first modifier!
    const badProf = compileProfile([actMod], [], {
      modifiers: [{ source: "ok", stat: "atk", kind: "flat", value: 9 }, { source: "bad", stat: "missing_stat", kind: "flat", value: 1 }],
    });
    expect(() => { wMod.setProfile(eu, badProf); }).toThrow(RangeError);
    expect(wMod.stats.get(eu, "atk")).toBe(15); // zero leak!

    // #11: u16 saturation on negative add does NOT crash tick!
    wMod.applyEffects(eu, eu, [{ op: "add", target: "target", field: Bag.fields.count, value: -5 }]);
    expect(wMod.read(Bag.fields.count).get(denseSlot(0))).toBe(0);

    // #11: upfront validation rejects unknown prefabId in makeWorld!
    expect(() =>
      makeWorld({
        plugins: [
          Plugin.make({
            id: "bad_ref",
            actions: [defineAction({ id: "a", duration: 2, effects: [{ op: "spawn", prefabId: "nope" }], windows: [] })],
          }),
        ],
      }),
    ).toThrow(RangeError);

    // #12: on_contact cue with "*" emits ONCE with actual target contact point!
    const wCue = makeWorld({
      plugins: [
        Plugin.make({
          id: "c",
          cues: [{ on: "on_contact", key: "*", cueId: "vfx.any" }],
          actions: [defineAction({ id: "jab", duration: 4, windows: [{ key: "w", fromTick: 0, toTick: 2, volume: { shape: "sphere", radius: 5 } }] })],
        }),
      ],
    });
    const cs = wCue.spawn();
    const ct = wCue.spawn();
    wCue.write(Transform.fields.x).set(denseSlot(1), 3);
    wCue.actions.start(cs, "jab", simTick(0));
    wCue.step();
    const emittedCueContacts = wCue.emitWindowContacts(cs, 0, phaseMask(0));
    expect(emittedCueContacts.count).toBe(1);
    expect(emittedCueContacts.targetAt(0)).toBe(ct);
    expect(emittedCueContacts.distance(0)).toBeCloseTo(3, 6);
    expect(wCue.cues.count).toBe(1); // emitted ONCE (not twice!)
    expect(wCue.cues.read(0).payload.target).toBe(ct);
    expect(wCue.cues.read(0).payload.point.x).toBeCloseTo(3, 6); // target contact point, NOT source x=0!

    // #13: unknown press does NOT evict buffered valid action; successful start clears old buffer; possess clears buffer!
    const actA = defineAction({ id: "a", duration: 3, gate: { none: ["lock"] }, windows: [{ key: "w", fromTick: 0, toTick: 2 }] });
    const actB = defineAction({ id: "b", duration: 5, windows: [{ key: "w", fromTick: 0, toTick: 3 }] });
    const wB = makeWorld({ plugins: [Plugin.make({ id: "buf", tags: ["lock"], actions: [actA, actB] })] });
    const b1 = wB.spawn();
    const b2 = wB.spawn();
    wB.possess(controllerId(1), b1);
    wB.addTag(b1, "lock", { ticks: 2 });
    wB.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), bufferTicks: 5, intent: { kind: "discrete", actions: ["a"], pressed: true } });
    wB.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(1), bufferTicks: 5, intent: { kind: "discrete", actions: ["unknown_id"], pressed: true } });
    wB.step(); // tick 0: a buffered, unknown_id ignored (does NOT evict a!)
    expect(wB.intents.bufferedSize).toBe(1);
    wB.intents.push({ tick: simTick(1), controller: controllerId(1), seq: seqNo(2), intent: { kind: "discrete", actions: ["b"], pressed: true } });
    wB.step(); // tick 1: b starts -> clears old buffered a!
    expect(wB.actions.activeAction(b1)).toBe("b");
    expect(wB.intents.bufferedSize).toBe(0);
    wB.addTag(b1, "lock", { ticks: 3 });
    wB.intents.push({ tick: simTick(2), controller: controllerId(1), seq: seqNo(3), bufferTicks: 5, intent: { kind: "discrete", actions: ["a"], pressed: true } });
    wB.step();
    expect(wB.intents.bufferedSize).toBe(1);
    wB.possess(controllerId(1), b2); // possession change clears old buffer!
    expect(wB.intents.bufferedSize).toBe(0);

    // Final re-check regression proofs (#1..#7):
    // 1. Two controllers buffered behind same lock BOTH fire when lock expires!
    const wTwo = makeWorld({ plugins: [Plugin.make({ id: "two", tags: ["lock"], actions: [actA] })] });
    const p1 = wTwo.spawn();
    const p2 = wTwo.spawn();
    wTwo.possess(controllerId(1), p1);
    wTwo.possess(controllerId(2), p2);
    wTwo.addTag(p1, "lock", { ticks: 2 });
    wTwo.addTag(p2, "lock", { ticks: 2 });
    wTwo.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), bufferTicks: 5, intent: { kind: "discrete", actions: ["a"], pressed: true } });
    wTwo.intents.push({ tick: simTick(0), controller: controllerId(2), seq: seqNo(0), bufferTicks: 5, intent: { kind: "discrete", actions: ["a"], pressed: true } });
    wTwo.step(); // tick 0: both buffered
    wTwo.step(); // tick 1: both still buffered
    expect(wTwo.intents.bufferedSize).toBe(2);
    wTwo.step(); // tick 2: lock expires -> BOTH c1 AND c2 start!
    expect(wTwo.actions.isActive(p1)).toBe(true);
    expect(wTwo.actions.isActive(p2)).toBe(true);
    expect(wTwo.intents.bufferedSize).toBe(0);

    // 2. Self-cancelling grantTags (action & window) leak ZERO tags and ZERO modifiers!
    const selfCancelAct = defineAction({
      id: "self_cancel",
      duration: 5,
      grantTags: ["charging", "release"],
      statModifiers: [{ source: "sc", stat: "atk", kind: "flat", value: 5 }],
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const selfCancelWin = defineAction({
      id: "win_cancel",
      duration: 5,
      grantTags: ["charging"],
      windows: [{ key: "w", fromTick: 0, toTick: 2, grantTags: ["release"] }],
    });
    const wSC = makeWorld({
      plugins: [
        Plugin.make({
          id: "sc",
          tags: ["charging", "release"],
          interactionRules: [{ when: "release", target: "charging", kind: "cancels" }],
          stats: [{ name: "atk", base: 10 }],
          actions: [selfCancelAct, selfCancelWin],
        }),
      ],
    });
    const esc = wSC.spawn();
    for (let k = 0; k < 3; k += 1) wSC.actions.start(esc, "self_cancel", simTick(k));
    expect(wSC.actions.isActive(esc)).toBe(false);
    expect(wSC.stats.get(esc, "atk")).toBe(10); // zero leaked modifier!
    expect(wSC.tags.has(esc, "release")).toBe(false); // zero leaked tag!

    wSC.actions.start(esc, "win_cancel", simTick(0));
    wSC.step(); // window 0 grants release -> cancels charging -> action ends cleanly without leaking release!
    expect(wSC.actions.isActive(esc)).toBe(false);
    expect(wSC.tags.has(esc, "release")).toBe(false);

    // 3. windowEvents stays frozen during system phase (cancelling in one system does not mutate count for peer)!
    const observedWinCount = { value: -1 };
    const wFreeze = makeWorld({
      plugins: [
        Plugin.make({
          id: "frz",
          actions: [defineAction({ id: "a", duration: 6, windows: [{ key: "w", fromTick: 0, toTick: 4 }] })],
          systems: [
            System.define({ id: "canceller", phase: 1, owns: [], reads: [], run(v): void { v.actions.cancel(v.entityAt(denseSlot(0)), v.clock.tick); } }),
            System.define({ id: "observer", phase: 1, owns: [], reads: [], run(v): void { observedWinCount.value = v.windowEvents.count; } }),
          ],
        }),
      ],
    });
    const ef = wFreeze.spawn();
    wFreeze.actions.start(ef, "a", simTick(0));
    wFreeze.step(); // enter + active = 2; cancel during phase 1 pushes exit which MUST be ignored while frozen!
    expect(observedWinCount.value).toBe(2);

    // 4. SpawnOptions { y: 1 } vs { x: 0, y: 1 } hash differently!
    const wSO1 = makeWorld({ plugins: [Plugin.make({ id: "so", prefabs: [definePrefab({ id: "u", components: [{ component: Transform, values: { x: 5 } }] })] })] });
    const wSO2 = makeWorld({ plugins: [Plugin.make({ id: "so", prefabs: [definePrefab({ id: "u", components: [{ component: Transform, values: { x: 5 } }] })] })] });
    wSO1.commands.spawn("u", { y: 1 });
    wSO2.commands.spawn("u", { x: 0, y: 1 });
    expect(wSO1.snapshot().stateHash).not.toBe(wSO2.snapshot().stateHash);

    // 5. SystemView.cues exposes no point data (no .read), while tag cues carry the entity's real position!
    const hasReadOnViewCues = { value: true };
    const wLeak = makeWorld({
      plugins: [
        Plugin.make({
          id: "lk",
          tags: ["t"],
          cues: [{ on: "on_tag_enter", key: "t", cueId: "vfx.t" }],
          actions: [defineAction({ id: "a", duration: 3, grantTags: ["t"], windows: [] })],
          systems: [
            System.define({
              id: "start_no_tx",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                v.actions.start(v.entityAt(denseSlot(0)), "a", v.clock.tick);
                hasReadOnViewCues.value = "read" in v.cues;
              },
            }),
          ],
        }),
      ],
    });
    wLeak.spawn();
    wLeak.write(Transform.fields.x).set(denseSlot(0), 77);
    wLeak.step();
    expect(hasReadOnViewCues.value).toBe(false);
    expect(wLeak.cues.count).toBe(1);
    expect(wLeak.cues.read(0).payload.point.x).toBe(77);

    // 6. view.intents.possession.possess automatically clears buffered input!
    const wPoss = makeWorld({ plugins: [Plugin.make({ id: "ps", tags: ["lock"], actions: [actA] })] });
    const q1 = wPoss.spawn();
    const q2 = wPoss.spawn();
    wPoss.intents.possession.possess(controllerId(1), q1);
    wPoss.addTag(q1, "lock", { ticks: 5 });
    wPoss.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), bufferTicks: 5, intent: { kind: "discrete", actions: ["a"], pressed: true } });
    wPoss.step();
    expect(wPoss.intents.bufferedSize).toBe(1);
    wPoss.intents.possession.possess(controllerId(1), q2);
    expect(wPoss.intents.bufferedSize).toBe(0);

    // 7. Prefab upfront validation rejects ticks: 0 and out-of-range u8: -1!
    const ByteComp = Component.define("byte_c", { b: Col.u8 });
    expect(() =>
      makeWorld({ plugins: [Plugin.make({ id: "bad_t", tags: ["t"], prefabs: [definePrefab({ id: "p", tags: [{ tag: "t", ticks: 0 }] })] })] }),
    ).toThrow(RangeError);
    expect(() =>
      makeWorld({ plugins: [Plugin.make({ id: "bad_u8", components: [ByteComp], prefabs: [definePrefab({ id: "p", components: [{ component: ByteComp, values: { b: -1 } }] })] })] }),
    ).toThrow(RangeError);
  });
});

describe("kairos/sim/tags, stats, Room Layer.sync & per-tick Bun === Node Determinism", () => {
  test("validates TagGraph, StatGraph, ActionRuntime grow, Room.layerOf, and per-tick Bun (JSC) === Node (V8) StateHash", async () => {
    const graph = compileTagGraph(["active", "bound", "muted"], [["bound", "active"]]);
    const tags = makeRefTagSet(graph);
    const e = entityId(1);
    const rules = lit([
      { when: "muted", target: "active", kind: "cancels" },
      { when: "muted", target: "active", kind: "blocks" },
    ]);
    const boundBit = graph.bitOf("bound");
    const mutedBit = graph.bitOf("muted");
    const gBound = tags.acquireBit(e, boundBit);
    expect(tags.has(e, "active")).toBe(true);
    const gMuted = tags.acquireBit(e, mutedBit);
    tags.applyRules(e, rules);
    expect(tags.isGenerationCurrent(e, boundBit, gBound)).toBe(false);
    expect(canAddTag(tags, graph, e, "bound", rules)).toBe(false);
    tags.releaseBit(e, mutedBit, gMuted);
    expect(tags.has(e, "muted")).toBe(false);

    const defs = lit([{ name: "a", base: 10 }, { name: "b", base: 0 }]);
    const stStore = makeStatStore(compileStatGraph(defs, [{ from: "a", to: "b" }]), defs);
    stStore.addModifier(e, { source: "conv", stat: "a", kind: "convert", value: 0.5, convertTo: "b" });
    expect(stStore.get(e, "b")).toBeCloseTo(5, 6);

    const sched = makeIntentScheduler(16);
    const seen: number[] = [];
    for (const env of [
      { tick: simTick(2), controller: controllerId(1), seq: seqNo(0), intent: lit({ kind: "discrete", actions: ["a"], pressed: true }) },
      { tick: simTick(1), controller: controllerId(2), seq: seqNo(0), intent: lit({ kind: "discrete", actions: ["a"], pressed: true }) },
    ]) {
      sched.push(env);
    }
    sched.drainDue(simTick(2), (env) => { seen.push(env.tick); });
    expect(seen).toEqual([1, 2]);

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

    const wMotion = makeWorld({ fixedDt: 1 / 60, plugins: [motionPlugin] });
    const ent = wMotion.spawn();
    wMotion.attach(ent, Motion);
    wMotion.possess(controllerId(1), ent);
    wMotion.intents.push({
      tick: simTick(0),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 },
    });
    wMotion.step();
    expect(wMotion.snapshot().columns["transform.x"]?.get(0)).toBeCloseTo(1, 6);

    // Run the EXACT SAME shared fixture in Bun (JSC) AND Node (V8) — assert EVERY TICK matches!
    const bunHashes = runSharedWorldHashes(600);
    const nodeCmd = `import { runSharedWorldHashes } from "${import.meta.dir}/_determinism_fixture.ts"; console.log(JSON.stringify(runSharedWorldHashes(600)));`;
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", nodeCmd], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    const nodeHashes: unknown = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(nodeHashes).toEqual(bunHashes);
  });

  test("v0.7.0 cross-genre primitives: numeric ActionGate.fields (all-or-nothing), non-spatial data Prefabs, typed part(), and static Plugin Tables", () => {
    const Resources = Component.define("res", { herbs: Col.u16, potions: Col.u16 });
    const RecipeTable = Table.define<ReadonlyArray<{ readonly id: string; readonly herbCost: number }>>("recipes");
    const MissingTable = Table.define<number>("missing");

    const brew = defineAction({
      id: "brew",
      duration: 2,
      gate: { fields: [{ field: Resources.fields.herbs, min: 2 }] },
      effects: [
        { op: "add", target: "source", field: Resources.fields.herbs, value: -2 },
        { op: "add", target: "source", field: Resources.fields.potions, value: 1 },
      ],
      windows: [],
    });

    const dataRecipePrefab = definePrefab({
      id: "recipe_row",
      spatial: false,
      components: [part(Resources, { herbs: 2, potions: 1 })],
    });

    const observedCost = { value: -1 };
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "cross_genre",
          components: [Resources],
          actions: [brew],
          prefabs: [dataRecipePrefab],
          tables: [Table.entry(RecipeTable, [{ id: "elixir", herbCost: 2 }])],
          systems: [
            System.define({
              id: "read_table",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                observedCost.value = v.table(RecipeTable)[0]?.herbCost ?? -1;
              },
            }),
          ],
        }),
      ],
    });

    for (let i = 0; i < 25; i += 1) world.spawnPrefab("recipe_row");
    for (let i = 0; i < 20; i += 1) world.spawn({ transform: false });
    const spatialActor = world.spawn();
    world.attach(spatialActor, Resources);
    const s = world.slotOf(spatialActor);
    if (s !== undefined) world.write(Resources.fields.herbs).set(s, 1);

    const contactsAtZero = world.queryEntityContacts(spatialActor, { shape: "sphere", radius: 5 }, phaseMask(0));
    expect(contactsAtZero.count).toBe(1);
    expect(contactsAtZero.targetAt(0)).toBe(spatialActor);

    world.possess(controllerId(1), spatialActor);
    world.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["brew"], pressed: true } });
    world.step();
    expect(world.actions.isActive(spatialActor)).toBe(false);
    expect(s !== undefined && world.read(Resources.fields.potions).get(s)).toBe(0);
    expect(observedCost.value).toBe(2);
    expect(world.table(RecipeTable)[0]?.id).toBe("elixir");
    expect(() => world.table(MissingTable)).toThrow(RangeError);

    if (s !== undefined) world.write(Resources.fields.herbs).set(s, 3);
    world.intents.push({ tick: simTick(1), controller: controllerId(1), seq: seqNo(1), intent: { kind: "discrete", actions: ["brew"], pressed: true } });
    world.step();
    expect(world.actions.isActive(spatialActor)).toBe(true);
    expect(s !== undefined && world.read(Resources.fields.herbs).get(s)).toBe(1);
    expect(s !== undefined && world.read(Resources.fields.potions).get(s)).toBe(1);

    const cheapBrew = compileProfile([brew], [definePatch({ id: "cheap", target: "brew", phase: 1, patch: (a) => ({ ...a, gate: { ...a.gate, fields: [{ field: Resources.fields.herbs, min: 1 }] } }) })]);
    expect(cheapBrew.action("brew").gate?.fields?.[0]?.min).toBe(1);

    // Spawn effect from non-Transform source & emitWindowContacts after detach(Transform) do NOT brick World!
    const FloatComp = Component.define("fc", { ratio: Col.f64 });
    const nonSpatialAct = defineAction({
      id: "data_spawn",
      duration: 4,
      gate: { fields: [{ field: FloatComp.fields.ratio, min: 0.7, max: 0.7 }] },
      effects: [{ op: "spawn", prefabId: "recipe_row" }],
      windows: [{ key: "w", fromTick: 0, toTick: 2, volume: { shape: "sphere", radius: 3 } }],
    });
    const wSafe = makeWorld({
      plugins: [Plugin.make({ id: "safe_ns", components: [Resources, FloatComp], prefabs: [dataRecipePrefab], actions: [nonSpatialAct] })],
    });
    const ns = wSafe.spawn({ transform: false });
    wSafe.attach(ns, FloatComp);
    const nsSlot = wSafe.slotOf(ns);
    if (nsSlot !== undefined) wSafe.write(FloatComp.fields.ratio).set(nsSlot, 0.7);
    wSafe.possess(controllerId(1), ns);
    wSafe.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["data_spawn"], pressed: true } });
    wSafe.step();
    expect(wSafe.actions.isActive(ns)).toBe(true);
    expect(wSafe.entityCount).toBe(2);
    expect(wSafe.emitWindowContacts(ns, 0, phaseMask(0)).count).toBe(0); // returns empty ContactView cleanly!
    wSafe.step(); // World still healthy!
  });

  test("v0.9.0 primitives: whole-component owns/reads + ViewOf, Event.define 1-tick lifetime, inputs.holds/axes 0-tick latency, canStart/tryStart, idempotent tags, extraTargetTags, ref/single/get, StateMachine FSM", () => {
    const Motor = Component.define("motor", { ix: Col.f64, iz: Col.f64, link: Col.entity });
    const Config = Component.define("cfg_single", { mult: Col.f64 });
    const HitEvent = Event.define("impact", { source: Col.entity, target: Col.entity, amount: Col.f64 });

    const ai = StateMachine.define({
      id: "guard",
      states: ["idle", "alert", "engage"] as const,
      phase: 30,
      transitions: [
        { from: "idle", to: "alert", minTicks: 2, when: { all: ["spotted"] }, onEnter: [{ op: "tag", target: "source", tag: "warned" }] },
        { from: "alert", to: "engage", minTicks: 1, when: { all: ["spotted"] } },
      ],
    });

    const emitSys = System.define({
      id: "v9.emit",
      phase: 10,
      owns: [Transform, HitEvent],
      reads: [Motor, Config],
      run(w): void {
        stepMoveHelper(w);
      },
    });
    function stepMoveHelper(w: ViewOf<typeof emitSys>): void {
      const cfgSlot = w.single(Config);
      const mult = w.read(Config.fields.mult).get(cfgSlot);
      const q = w.query({ all: [Transform, Motor] });
      const tx = w.write(Transform.fields.x);
      const ix = w.read(Motor.fields.ix);
      for (let i = 0; i < q.count; i += 1) {
        const s = q.slotAt(i);
        const ent = q.entityAt(i);
        const dx = ix.get(s) * mult;
        tx.set(s, tx.get(s) + dx);
        const linked = w.ref(Motor.fields.link, s);
        if (dx !== 0) w.emit(HitEvent, { source: ent, target: linked, amount: dx });
      }
    }

    const seenByEarly: number[] = [];
    const seenByLate: number[] = [];
    const earlyReader = System.define({
      id: "v9.early",
      phase: 5,
      owns: [],
      reads: [HitEvent],
      run(w): void {
        seenByEarly.push(w.events(HitEvent).count);
      },
    });
    const lateReader = System.define({
      id: "v9.late",
      phase: 20,
      owns: [],
      reads: [HitEvent],
      run(w): void {
        const ev = w.events(HitEvent);
        seenByLate.push(ev.count);
      },
    });

    const holdDash = defineAction({
      id: "hold_dash",
      duration: 3,
      gate: { all: ["charging"] },
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });

    const p1 = Plugin.make({
      id: "v9.p1",
      tags: ["charging", "spotted", "warned", "shared_tag", "crit"],
      components: [Motor, Config],
      events: [HitEvent],
      actions: [holdDash],
      inputs: {
        holds: [{ action: "charge", tag: "charging" }],
        axes: [{ axisId: "move", x: Motor.fields.ix, y: Motor.fields.iz }],
      },
      systems: [earlyReader, emitSys, lateReader],
    });
    // Second plugin redeclaring "shared_tag" MUST be idempotent (no duplicate throw)!
    const p2 = Plugin.make({
      id: "v9.p2",
      tags: ["shared_tag", "bonus_hit"],
      tagEdges: [["crit", "bonus_hit"]],
      fsms: [ai],
      prefabs: [definePrefab({ id: "unit", components: [part(Motor, { ix: 0, iz: 0, link: 0 }), part(ai.component, { state: ai.state.idle, ticks: 0 })] })],
    });

    const w = makeWorld({ plugins: [p1, p2] });
    const cfgEnt = w.spawn({ transform: false });
    w.attach(cfgEnt, Config);
    const cfgS = w.slotOf(cfgEnt);
    if (cfgS !== undefined) w.write(Config.fields.mult).set(cfgS, 2);

    const ally = w.spawn();
    const u = w.spawnPrefab("unit", { x: 1, parts: [part(Motor, { link: ally })] });
    expect(w.get(u, Transform.fields.x)).toBe(1);
    expect(w.ref(Motor.fields.link, w.slotOf(u) ?? denseSlot(0))).toBe(ally);
    w.despawn(ally);
    expect(w.ref(Motor.fields.link, w.slotOf(u) ?? denseSlot(0))).toBe(0); // dead ref returns 0!

    // Extra contact tags on applyEffects (including implied parent tags in tagGraph)!
    w.applyEffects(u, u, [{ op: "add", target: "target", field: Motor.fields.iz, value: 9, when: { all: ["bonus_hit"] } }], ["crit"]);
    expect(w.get(u, Motor.fields.iz)).toBe(9);
    expect(w.tags.has(u, "crit")).toBe(false); // transient only — zero mutation!

    // Hold + axis applied BEFORE action gates on the EXACT SAME TICK (0-tick latency)!
    w.possess(controllerId(1), u);
    expect(w.canStart(u, "hold_dash")).toBe(false);
    w.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["charge"], pressed: true } });
    w.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(1), intent: { kind: "discrete", actions: ["hold_dash"], pressed: true } });
    w.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(2), intent: { kind: "analog", axisId: "move", x: 3, y: 0, magnitude: 1 } });
    w.step(); // tick 0: hold adds "charging" -> hold_dash starts same tick! axis sets ix=3 -> x += 6 -> 7, emits 1 HitEvent at phase 10!
    expect(w.tags.has(u, "charging")).toBe(true);
    expect(w.actions.activeAction(u)).toBe("hold_dash");
    expect(w.get(u, Transform.fields.x)).toBeCloseTo(7, 6);
    expect(seenByEarly).toEqual([0]); // phase 5 ran before phase 10 on tick 0
    expect(seenByLate).toEqual([1]); // phase 20 saw tick 0's event

    // Tick 1 with axis=0 -> earlyReader (phase 5) STILL sees tick 0's event (1 full tick!), then phase 10 clears it!
    w.intents.push({ tick: simTick(1), controller: controllerId(1), seq: seqNo(3), intent: { kind: "discrete", actions: ["charge"], pressed: false } });
    w.intents.push({ tick: simTick(1), controller: controllerId(1), seq: seqNo(4), intent: { kind: "analog", axisId: "move", x: 0, y: 0, magnitude: 0 } });
    w.addTag(u, "spotted");
    w.step(); // tick 1: hold released -> "charging" gone; earlyReader sees 1 event, phase 10 clears & emits 0, lateReader sees 0; FSM ticks=2 -> idle->alert!
    expect(w.tags.has(u, "charging")).toBe(false);
    expect(seenByEarly).toEqual([0, 1]);
    expect(seenByLate).toEqual([1, 0]);
    expect(w.get(u, ai.component.fields.state)).toBe(ai.state.alert);
    expect(w.tags.has(u, "warned")).toBe(true);

    // Tick 2: FSM alert -> engage (minTicks=1) + tryStart when gate met!
    w.step();
    expect(w.get(u, ai.component.fields.state)).toBe(ai.state.engage);
    expect(w.tryStart(u, "hold_dash")).toBe(false); // charging released
    w.addTag(u, "charging");
    expect(w.tryStart(u, "hold_dash")).toBe(true);
  });

  test("v0.9.0 adversarial regressions (#1..#7): multi-hold same action, possession swap/release clears holds+axes, hold StateHash soundness, f64-only axes, FSM wildcard no self-reentry, 4-arg compileProfile, upfront extraTargetTags", () => {
    const AxisInt = Component.define("ax_int", { x: Col.i32 });
    const AxisF64 = Component.define("ax_f64", { x: Col.f64, hp: Col.f64 });

    // #4: non-f64 axis field rejected upfront in makeWorld!
    expect(() =>
      makeWorld({
        plugins: [Plugin.make({ id: "bad_ax", components: [AxisInt], inputs: { axes: [{ axisId: "move", x: AxisInt.fields.x }] } })],
      }),
    ).toThrow(RangeError);

    // #6: FSM wildcard `from: "*"` does NOT re-enter its own target every tick!
    const fleeFsm = StateMachine.define({
      id: "flee_test",
      states: lit(["calm", "flee", "rest"]),
      phase: 10,
      transitions: [
        { from: "*", to: "flee", when: { all: ["scared"] }, onEnter: [{ op: "add", target: "source", field: AxisF64.fields.hp, value: 1 }] },
        { from: "flee", to: "rest", minTicks: 2, when: { all: ["scared"] } },
      ],
    });
    expect(() =>
      StateMachine.define({ id: "bad_p", states: lit(["a"]), phase: 1.5, transitions: [] }),
    ).toThrow(RangeError);
    expect(() =>
      StateMachine.define({ id: "bad_m", states: lit(["a"]), phase: 1, transitions: [{ from: "a", to: "a", minTicks: 70000 }] }),
    ).toThrow(RangeError);

    const makeHoldWorld = () =>
      makeWorld({
        plugins: [
          Plugin.make({
            id: "r1",
            tags: ["charging", "aiming", "dispel", "scared"],
            interactionRules: [{ when: "dispel", target: "charging", kind: "cancels" }],
            components: [AxisF64],
            fsms: [fleeFsm],
            inputs: {
              holds: [{ action: "rmb", tag: "charging" }, { action: "rmb", tag: "aiming" }],
              axes: [{ axisId: "move", x: AxisF64.fields.x }],
            },
          }),
        ],
      });

    // #1: two holds on the same action BOTH apply and BOTH release!
    const w1 = makeHoldWorld();
    const e1 = w1.spawn();
    const e2 = w1.spawn();
    w1.attach(e1, AxisF64);
    w1.attach(e2, AxisF64);
    w1.attach(e1, fleeFsm.component);
    w1.possess(controllerId(1), e1);
    w1.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["rmb"], pressed: true } });
    w1.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(1), intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 } });
    w1.addTag(e1, "scared");
    w1.step();
    expect([w1.tags.has(e1, "charging"), w1.tags.has(e1, "aiming")]).toEqual([true, true]);
    expect(w1.get(e1, AxisF64.fields.x)).toBe(1);
    expect(w1.get(e1, fleeFsm.component.fields.state)).toBe(fleeFsm.state.flee);
    expect(w1.get(e1, AxisF64.fields.hp)).toBe(1);

    // #6 continued: ticking in flee stays in flee without re-entering onEnter, then advances flee -> rest at minTicks=2!
    w1.step(); // ticks=1 in flee, hp still 1!
    expect(w1.get(e1, AxisF64.fields.hp)).toBe(1);
    w1.step(); // ticks=2 in flee -> transitions to rest, hp still 1!
    expect(w1.get(e1, fleeFsm.component.fields.state)).toBe(fleeFsm.state.rest);
    expect(w1.get(e1, AxisF64.fields.hp)).toBe(1);

    // #2 & #5: controller 2 stealing e1 from controller 1 releases controller 1's holds AND zeros e1's axis fields!
    w1.possess(controllerId(2), e1);
    expect([w1.tags.has(e1, "charging"), w1.tags.has(e1, "aiming")]).toEqual([false, false]);
    expect(w1.get(e1, AxisF64.fields.x)).toBe(0);
    // And possessing a dead entity throws BEFORE dropping controller 2's holds!
    w1.intents.push({ tick: simTick(3), controller: controllerId(2), seq: seqNo(2), intent: { kind: "discrete", actions: ["rmb"], pressed: true } });
    w1.step();
    expect(w1.tags.has(e1, "charging")).toBe(true);
    expect(() => { w1.possess(controllerId(2), entityId(999)); }).toThrow(RangeError);
    expect(w1.tags.has(e1, "charging")).toBe(true);
    // Public possession.release also drops holds!
    w1.intents.possession.release(controllerId(2));
    expect(w1.tags.has(e1, "charging")).toBe(false);

    // #3: Hold StateHash soundness — cancelled hold lets next press re-acquire, and old tag generation doesn't alter hash!
    const wA = makeHoldWorld();
    const wB = makeHoldWorld();
    const a1 = wA.spawn();
    const b1 = wB.spawn();
    wA.possess(controllerId(1), a1);
    wB.possess(controllerId(1), b1);
    // Bump generation on b1 via add+revoke before pressing hold
    const tmpLease = wB.addTag(b1, "charging");
    tmpLease?.revoke();
    wA.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["rmb"], pressed: true } });
    wB.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actions: ["rmb"], pressed: true } });
    wA.step();
    wB.step();
    expect(wA.snapshot().stateHash).toBe(wB.snapshot().stateHash); // same observable hold state -> identical StateHash!

    // Cancel charging on wA -> re-pressing rmb MUST re-acquire charging!
    const disp = wA.addTag(a1, "dispel");
    disp?.revoke();
    expect(wA.tags.has(a1, "charging")).toBe(false);
    wA.intents.push({ tick: simTick(1), controller: controllerId(1), seq: seqNo(1), intent: { kind: "discrete", actions: ["rmb"], pressed: true } });
    wA.step();
    expect(wA.tags.has(a1, "charging")).toBe(true);

    // #7: compileProfile(actions, patches, undefined, tagGraph) validates tags against tagGraph!
    const baseAct = defineAction({ id: "t", duration: 2, grantTags: ["ghost_tag"], windows: [] });
    expect(() => compileProfile([baseAct], [], undefined, wA.tagGraph)).toThrow(RangeError);

    // Upfront extraTargetTags validation rejects unknown tag BEFORE applying earlier effects!
    const hpBefore = w1.get(e1, AxisF64.fields.hp);
    expect(() => {
      w1.applyEffects(e1, e1, [{ op: "add", target: "target", field: AxisF64.fields.hp, value: 99 }], ["no_such_tag"]);
    }).toThrow(RangeError);
    expect(w1.get(e1, AxisF64.fields.hp)).toBe(hpBefore);
  });
});

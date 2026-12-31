// Adversarial-review regressions: equal hashes must mean equal futures, and caller data must never corrupt the World.
import { describe, expect, test } from "bun:test";
import { controllerId, entityId, lit, seqNo, simTick } from "kairos/protocol/ids";
import type { IntentEnvelope } from "kairos/protocol/intent";
import { PHASE_ALL } from "kairos/protocol/phase";
import { isValidVolumeShape, volumeContainsPoint, type VolumeShape } from "kairos/protocol/volume";
import { compileProfile, defineAction, definePatch, makeActionRuntime, type ActionDef, type WindowHooks } from "kairos/sim/actions";
import { Col, Component, denseSlot, Transform, type FieldHandle } from "kairos/sim/columns";
import type { EffectOp } from "kairos/sim/effects";
import { Plugin } from "kairos/sim/plugin";
import { definePrefab } from "kairos/sim/prefab";
import type { StatModifier } from "kairos/sim/stats";
import { System } from "kairos/sim/system";
import { makeWorld, type World } from "kairos/sim/world";

const Body = Component.define("body", { hp: Col.f64, heat: Col.f32, owner: Col.entity, vel: Col.vec3 });
const GUARD: StatModifier = { source: "act", stat: "atk", kind: "flat", value: 10 };

const press = (actionId: string, extra: Partial<IntentEnvelope> = {}): IntentEnvelope => ({
  tick: simTick(0),
  controller: controllerId(1),
  seq: seqNo(0),
  intent: { kind: "discrete", actionId, pressed: true },
  ...extra,
});

const act = (id: string, extra: Partial<ActionDef> = {}): ActionDef => defineAction({ id, duration: 50, windows: [], ...extra });

const rulesWorld = (): World =>
  makeWorld({
    plugins: [
      Plugin.make({
        id: "soundness",
        tags: ["buff", "debuff", "block"],
        interactionRules: [
          { when: "debuff", target: "buff", kind: "cancels" },
          { when: "block", target: "buff", kind: "blocks" },
        ],
        stats: [{ name: "atk", base: 5 }],
        components: [Body],
        actions: [act("act", { grantTags: ["buff"] }), act("power", { duration: 3, statModifiers: [GUARD] })],
      }),
    ],
  });

const forge = (field: string, kind: "u32" | "f64"): FieldHandle => ({ key: `body.${field}`, component: "body", field, kind, stride: 1 });

const fourEntities = (): World => {
  const w = rulesWorld();
  for (let i = 0; i < 4; i += 1) w.spawn();
  return w;
};

const ownerPrefabWorld = (attached: boolean): (() => World) => () =>
  makeWorld({
    plugins: [
      Plugin.make({
        id: "own",
        components: [Body],
        prefabs: [definePrefab({ id: "p", ownerField: Body.fields.owner, ...(attached ? { components: [{ component: Body }] } : {}) })],
      }),
    ],
  });

const at = (shape: VolumeShape, x: number, z = 0): boolean =>
  volumeContainsPoint({ shape, anchor: { kind: "world", x: 0, y: 0, z: 0 }, yaw: 0 }, { x: 0, y: 0, z: 0 }, { x, y: 0, z });

describe("StateHash soundness", () => {
  test("a tag cancelled while it is granted leaves no lease behind, so equal hashes keep equal futures", () => {
    const run = (blocked: boolean): { readonly before: number; readonly after: number; readonly active: boolean } => {
      const w = rulesWorld();
      const e = w.spawn();
      w.addTag(e, "debuff", { ticks: 2 });
      if (blocked) w.addTag(e, "block", { ticks: 1 });
      w.actions.start(e, "act", simTick(0));
      for (let i = 0; i < 3; i += 1) w.step();
      const before = w.snapshot().stateHash;
      w.addTag(e, "buff");
      w.addTag(e, "debuff");
      return { before, after: w.snapshot().stateHash, active: w.actions.isActive(e) };
    };
    expect(run(true)).toEqual(run(false));
    expect(run(false).active).toBe(true);

    const w = rulesWorld();
    const e = w.spawn();
    w.addTag(e, "debuff");
    expect(w.addTag(e, "buff", { ticks: 5 })).toBeUndefined();
  });

  test("cancelling a granted tag still cancels the action that holds it", () => {
    const w = rulesWorld();
    const e = w.spawn();
    w.actions.start(e, "act", simTick(0));
    w.step();
    expect(w.actions.isActive(e)).toBe(true);
    w.addTag(e, "debuff");
    expect(w.actions.isActive(e)).toBe(false);
  });

  test("an entry whose own hash is zero still changes StateHash", () => {
    // fnv(fnv(basis, 1789081569), 4) === 0, the fixed point of the unordered mixer.
    const possessed = fourEntities();
    possessed.possess(controllerId(1789081569), entityId(4));
    expect(possessed.snapshot().stateHash).not.toBe(fourEntities().snapshot().stateHash);
  });

  test("who owns a stat modifier is part of StateHash", () => {
    const owned = rulesWorld();
    const loose = rulesWorld();
    const a = owned.spawn();
    const b = loose.spawn();
    owned.actions.start(a, "power", simTick(0));
    loose.actions.start(b, "power", simTick(0));
    expect(owned.snapshot().stateHash).toBe(loose.snapshot().stateHash);
    loose.stats.removeModifiers(b, -1);
    loose.stats.addModifier(b, GUARD);
    expect(loose.stats.get(b, "atk")).toBe(owned.stats.get(a, "atk"));
    expect(loose.snapshot().stateHash).not.toBe(owned.snapshot().stateHash);
    for (let i = 0; i < 5; i += 1) {
      owned.step();
      loose.step();
    }
    expect([owned.stats.get(a, "atk"), loose.stats.get(b, "atk")]).toEqual([5, 15]);
  });

  test("history without a future does not change StateHash", () => {
    const plain = rulesWorld();
    const touched = rulesWorld();
    plain.spawn();
    const e = touched.spawn();
    touched.setProfile(e, touched.actions.defaultProfile);
    touched.clock.stream("loot");
    expect(touched.snapshot().stateHash).toBe(plain.snapshot().stateHash);
    touched.clock.stream("loot").nextU32();
    expect(touched.snapshot().stateHash).not.toBe(plain.snapshot().stateHash);
  });

  test("a buffered intent is gone right after its last retry", () => {
    const w = makeWorld({
      plugins: [Plugin.make({ id: "buf", tags: ["never"], actions: [act("locked", { gate: { all: ["never"] } })] })],
    });
    w.possess(controllerId(1), w.spawn());
    w.intents.push(press("locked", { bufferTicks: 2 }));
    w.step();
    w.step();
    expect(w.intents.bufferedSize).toBe(1);
    w.step();
    expect(w.intents.bufferedSize).toBe(0);
  });

  test("a lazy stateHash refuses to mix two worlds after a spawn", () => {
    const w = makeWorld({ capacity: 2 });
    w.spawn();
    const early = w.snapshot();
    const read = w.snapshot();
    const known = read.stateHash;
    w.spawn();
    w.spawn();
    expect(() => early.stateHash).toThrow(RangeError);
    expect(read.stateHash).toBe(known);
  });
});

describe("Caller data cannot corrupt the World", () => {
  test("an include filter that despawns is rejected instead of returning dead targets", () => {
    const w = rulesWorld();
    const [first, second] = [w.spawn(), w.spawn()];
    const volume = lit({ shape: lit({ shape: "sphere", radius: 5 }), anchor: lit({ kind: "world", x: 0, y: 0, z: 0 }), yaw: 0 });
    expect(() =>
      w.queryContacts(volume, PHASE_ALL, {
        include(target): boolean {
          if (target === first) w.despawn(second);
          return true;
        },
      }),
    ).toThrow(RangeError);
    expect(w.queryContacts(volume, PHASE_ALL).count).toBe(1);
  });

  test("a forged field handle cannot do arithmetic on entity or vec3 columns", () => {
    const w = rulesWorld();
    const e = w.spawn();
    w.attach(e, Body);
    for (const field of [forge("owner", "u32"), forge("vel", "f64")]) {
      const effects: EffectOp[] = [{ op: "add", target: "target", field, value: 7 }];
      expect(() => { w.applyEffects(e, e, effects); }).toThrow(RangeError);
      expect(() => { w.setProfile(e, compileProfile([act("forged", { effects })], [])); }).toThrow(RangeError);
    }
  });

  test("float overflow in an effect saturates and the World keeps stepping", () => {
    const boost: EffectOp[] = [
      { op: "add", target: "target", field: Body.fields.heat, value: 3e38 },
      { op: "add", target: "target", field: Body.fields.hp, value: Number.MAX_VALUE },
    ];
    const w = makeWorld({ plugins: [Plugin.make({ id: "sat", components: [Body], actions: [act("boost", { duration: 1, effects: boost })] })] });
    const e = w.spawn();
    w.attach(e, Body);
    w.possess(controllerId(1), e);
    for (let i = 0; i < 3; i += 1) {
      w.intents.push(press("boost", { tick: simTick(i), seq: seqNo(i) }));
      w.step();
    }
    expect(w.read(Body.fields.heat).get(denseSlot(0))).toBe(3.4028234663852886e38);
    expect(w.read(Body.fields.hp).get(denseSlot(0))).toBe(Number.MAX_VALUE);
  });

  test("raw and patched ActionDefs meet the same limits as defineAction", () => {
    const base = act("base", { params: { scale: 1 } });
    const patched = (path: string, op: "set" | "add", value: number): (() => unknown) => () =>
      compileProfile([base], [definePatch({ id: "p", target: "base", phase: 1, ops: [{ path, op, value }] })]);
    expect(() => act("huge", { duration: 0x1_0000_0000 })).toThrow(RangeError);
    expect(patched("duration", "set", 0x1_0000_0000)).toThrow(RangeError);
    expect(patched("duration", "set", 0)).toThrow(RangeError);
    expect(patched("params.toString", "add", 1)).toThrow(RangeError);
    expect(patched("params.__proto__", "set", 1)).toThrow(RangeError);
    expect(patched("params.scale", "add", 1)).not.toThrow();

    const windows = Array.from({ length: 33 }, (_, i) => ({ key: `w${String(i)}`, fromTick: 0, toTick: 1, grantTags: [], limitPerTarget: 1, effects: [] }));
    expect(() => compileProfile([{ ...base, windows }], [])).toThrow(RangeError);
  });

  test("a prefab ownerField must belong to a component of the prefab", () => {
    expect(ownerPrefabWorld(true)).not.toThrow();
    expect(ownerPrefabWorld(false)).toThrow(RangeError);
  });

  test("possession refuses entities that do not exist yet", () => {
    const w = rulesWorld();
    w.spawn();
    expect(() => { w.intents.possession.possess(controllerId(1), entityId(2)); }).toThrow(RangeError);
    expect(w.intents.possession.controllerOf(w.spawn())).toBe(0);
  });

  test("applyEffects from a system changes nothing when one effect is out of scope", () => {
    const seen = { rejected: false };
    const sys = System.define({
      id: "partial",
      phase: 0,
      owns: [Body.fields.hp],
      reads: [],
      run(view) {
        const e = view.entityAt(denseSlot(0));
        const effects: EffectOp[] = [
          { op: "add", target: "target", field: Body.fields.hp, value: 50 },
          { op: "add", target: "target", field: Body.fields.heat, value: 1 },
        ];
        try {
          view.applyEffects(e, e, effects);
        } catch {
          seen.rejected = true;
        }
      },
    });
    const w = makeWorld({ plugins: [Plugin.make({ id: "scope", components: [Body], systems: [sys] })] });
    w.attach(w.spawn(), Body);
    w.step();
    expect(seen.rejected).toBe(true);
    expect(w.read(Body.fields.hp).get(denseSlot(0))).toBe(0);
  });

  test("an action always ends before the next one starts", () => {
    const log: string[] = [];
    const e = entityId(1);
    const ref: { restart: () => void } = { restart: () => {} };
    const hooks: WindowHooks = {
      onActionStart: (_e, a) => log.push(`start ${a.id}`),
      onActionEnd: (_e, a) => log.push(`end ${a.id}`),
      onEnter: () => {},
      onActive: () => {},
      onExit: (_e, _a, w) => { log.push(`exit ${w.key}`); ref.restart(); },
    };
    const rt = makeActionRuntime([act("a", { windows: [{ key: "w", fromTick: 0, toTick: 5, grantTags: [], limitPerTarget: 1, effects: [] }] }), act("b")], hooks);
    ref.restart = (): void => { expect(() => { rt.start(e, "b", simTick(1)); }).toThrow(RangeError); };
    rt.start(e, "a", simTick(0));
    rt.advance(simTick(0));
    rt.cancel(e, simTick(1));
    rt.start(e, "b", simTick(1));
    expect(log).toEqual(["start a", "exit w", "end a", "start b"]);
  });
});

describe("Volume extremes", () => {
  test("extents whose squares overflow are invalid; the largest valid ones still answer correctly", () => {
    expect(isValidVolumeShape({ shape: "sphere", radius: 1e200 })).toBe(false);
    expect(isValidVolumeShape({ shape: "obb", halfX: 1.5e308, halfY: 1, halfZ: 1 })).toBe(false);
    expect(at({ shape: "sphere", radius: 1e150 }, 9e149)).toBe(true);
    expect(at({ shape: "sphere", radius: 1e150 }, 1e250)).toBe(false);
    expect(at({ shape: "sphere", radius: 1e150 }, Number.POSITIVE_INFINITY)).toBe(false);
    expect(at({ shape: "annulus", innerRadius: 1e149, outerRadius: 1e150, halfHeight: 1 }, 1e148)).toBe(false);
    expect(at({ shape: "cone", radius: 1e150, halfAngleRad: 0.5, halfHeight: 1 }, 0, 9e149)).toBe(true);
    expect(at({ shape: "cone", radius: 1e150, halfAngleRad: 2, halfHeight: 1 }, 0, -1e250)).toBe(false);
  });

  test("the World rejects a non-finite Transform before any volume sees it", () => {
    const w = makeWorld();
    w.spawn();
    expect(() => { w.write(Transform.fields.x).set(denseSlot(0), Number.POSITIVE_INFINITY); }).toThrow(RangeError);
  });
});

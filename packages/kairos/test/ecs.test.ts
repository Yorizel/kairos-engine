import { describe, expect, test } from "bun:test";
import {
  Col,
  Transform,
  bindCatalog,
  bindTable,
  defineCatalog,
  defineComponent,
  defineEvent,
  definePlugin,
  defineRoutine,
  defineStateMachine,
  defineSystem,
  defineTable,
  denseSlot,
  lit,
  makeWorld,
  type EntityId,
  type SystemView,
  type ViewFor,
} from "kairos/sim";

const Pos = defineComponent("pos", { x: Col.f64, y: Col.f64 });
const Vel = defineComponent("vel", { vx: Col.f64, vy: Col.f64 });
const HitEv = defineEvent("hit_ev", { who: Col.entity, amt: Col.f64 });

const integratePos = defineRoutine(
  { writes: [Pos.fields.x], reads: [Vel.fields.vx] },
  (view, entity: EntityId): number => {
    const slot = view.slotOf(entity);
    if (slot === undefined) return 0;
    const xs = view.write(Pos.fields.x);
    const next = xs.get(slot) + view.read(Vel.fields.vx).get(slot);
    xs.set(slot, next);
    return next;
  },
);

const nestedRoutine = defineRoutine(
  { writes: [HitEv], uses: [integratePos] },
  (view, entity: EntityId): number => {
    const next = integratePos(view, entity);
    view.emit(HitEv, { who: entity, amt: next });
    return next;
  },
);

const moveHelper = (view: ViewFor<typeof integratePos>, e: EntityId): number => integratePos(view, e);

const SYS_MOVE = defineSystem({
  id: "sys.move",
  writes: [Pos.fields.y],
  uses: [nestedRoutine],
  run(view): void {
    const q = view.query(lit({ all: [Pos, Vel] }));
    for (let i = 0; i < q.count; i += 1) {
      const e = q.entityAt(i);
      const y = moveHelper(view, e);
      nestedRoutine(view, e);
      view.write(Pos.fields.y).set(q.slotAt(i), y);
    }
  },
});

// Compile-time contravariant [Grants] checks (verified by `effect-tsgo tsrs`!):
export const badMissingGrant = defineSystem({
  id: "bad.missing",
  writes: [Pos.fields.y],
  run(view): void {
    // @ts-expect-error missing writes: Pos.fields.x & reads: Vel.fields.vx
    integratePos(view, view.entityAt(denseSlot(0)));
  },
});
export const badReadOnly = defineSystem({
  id: "bad.readonly",
  reads: [Pos, Vel],
  run(view): void {
    // @ts-expect-error routine writes Pos.fields.x, system only reads Pos
    integratePos(view, view.entityAt(denseSlot(0)));
  },
});
export const narrowNotFull = (v: ViewFor<typeof SYS_MOVE>): SystemView => {
  // @ts-expect-error narrower view cannot widen to full SystemView
  const full: SystemView = v;
  return full;
};
// System that writes Vel CAN call routine that reads Vel (writes automatically grant reads!)
export const writeGrantsRead = defineSystem({
  id: "ok.write_grants_read",
  writes: [Pos, Vel],
  run(view): void {
    const q = view.query(lit({ all: [Pos, Vel] }));
    if (q.count > 0) integratePos(view, q.entityAt(0));
  },
});

describe("Full-ECS: defineRoutine + uses + [Grants], declarative schedule, composite plugins & catalogs", () => {
  test("defineRoutine + uses merges grants in type & runtime (no self-conflict when system writes a routine-read field)", () => {
    const p = definePlugin({ id: "core", components: [Pos, Vel], events: [HitEv], systems: [SYS_MOVE] });
    const w = makeWorld({ plugins: [p], schedule: [SYS_MOVE] });
    const e = w.spawn();
    w.attach(e, Pos);
    w.attach(e, Vel);
    const s = w.slotOf(e);
    if (s !== undefined) {
      w.write(Pos.fields.x).set(s, 1);
      w.write(Vel.fields.vx).set(s, 3);
    }
    w.step();
    expect(w.get(e, Pos.fields.x)).toBe(7); // moveHelper (+3) + nestedRoutine (+3)
    expect(w.get(e, Pos.fields.y)).toBe(4);
    expect(w.events(HitEv).count).toBe(1);
    // MUST-FIX #6 regression: passing the same helper function to two defineRoutine calls MUST NOT mutate or clobber grants!
    const rA = defineRoutine({ writes: [Pos.fields.x], reads: [Vel.fields.vx] }, moveHelper);
    const rB = defineRoutine({ writes: [Pos.fields.x, Pos.fields.y], reads: [Vel.fields.vx] }, moveHelper);
    expect(rA).not.toBe(rB);
    expect(rA.writes.map((f) => f.key)).toEqual(["pos.x"]);
    expect(rB.writes.map((f) => f.key)).toEqual(["pos.x", "pos.y"]);
  });

  test("declarative schedule validates parallel-group conflicts, missing plugin/FSM systems, empty groups & duplicates", () => {
    const sysA = defineSystem({ id: "a", writes: [Pos.fields.x], run() {} });
    const sysB = defineSystem({ id: "b", reads: [Pos.fields.x], run() {} });
    const sysC = defineSystem({ id: "c", writes: [Pos.fields.y], run() {} });
    const fsm = defineStateMachine({ id: "m", states: lit(["s0", "s1"]), transitions: [] });
    const p = definePlugin({ id: "p", components: [Pos], fsms: [fsm], systems: [sysA, sysB, sysC] });

    // Sequential steps CAN read/write the same field; parallel disjoint [sysA, sysC] succeeds!
    const ok = makeWorld({ plugins: [p], schedule: [[sysA, sysC], sysB, fsm.system] });
    expect(ok.systems().map((g) => g.map((s) => s.id))).toEqual([["a", "c"], ["b"], ["fsm.m"]]);

    // Conflicting reader + writer inside same parallel group throws!
    expect(() => makeWorld({ plugins: [p], schedule: [[sysA, sysB], sysC, fsm.system] })).toThrow(/conflict/u);
    // Missing registered system throws!
    expect(() => makeWorld({ plugins: [p], schedule: [sysA, sysB, fsm.system] })).toThrow(/missing from schedule/u);
    // Missing FSM system throws!
    expect(() => makeWorld({ plugins: [p], schedule: [sysA, sysB, sysC] })).toThrow(/missing from schedule/u);
    // Empty group throws!
    expect(() => makeWorld({ plugins: [p], schedule: [[], sysA, sysB, sysC, fsm.system] })).toThrow(/must not be empty/u);
    // Duplicate system throws!
    expect(() => makeWorld({ plugins: [p], schedule: [sysA, sysA, sysB, sysC, fsm.system] })).toThrow(/Duplicate system/u);
  });

  test("composite plugins (`plugins` + diamond dedup + `requires`), mergeable `defineCatalog` & `onRestore`", () => {
    const ITEMS = defineCatalog<{ readonly weight: number }>("items");
    const CFG = defineTable<{ readonly cap: number }>("cfg");
    const restoredHits: string[] = [];

    const sharedBase = definePlugin({
      id: "base",
      components: [Pos],
      tables: [bindTable(CFG, { cap: 99 })],
      catalogs: [bindCatalog(ITEMS, { stone: { weight: 3 } })],
      onRestore: () => { restoredHits.push("base"); },
    });
    const craftA = definePlugin({
      id: "craft_a",
      requires: ["base"],
      plugins: [sharedBase],
      catalogs: [bindCatalog(ITEMS, { herb: { weight: 1 } })],
      onRestore: () => { restoredHits.push("craft_a"); },
    });
    const craftB = definePlugin({
      id: "craft_b",
      requires: ["base"],
      plugins: [sharedBase], // shared diamond ref deduplicated cleanly!
      catalogs: [bindCatalog(ITEMS, { ore: { weight: 5 } })],
      onRestore: () => { restoredHits.push("craft_b"); },
    });
    const bundle = definePlugin({ id: "bundle", plugins: [craftA, craftB] });

    const w = makeWorld({ plugins: [bundle] });
    expect(w.table(CFG).cap).toBe(99);
    // Merged catalog has sorted deterministic keys & frozen object!
    expect(Object.keys(w.catalog(ITEMS))).toEqual(["herb", "ore", "stone"]);
    expect(w.catalog(ITEMS).ore?.weight).toBe(5);
    expect(Object.isFrozen(w.catalog(ITEMS))).toBe(true);

    // Missing `requires` throws descriptive error!
    const orphan = definePlugin({ id: "orphan", requires: ["missing_dep"] });
    expect(() => makeWorld({ plugins: [orphan] })).toThrow(/requires missing plugin "missing_dep"/u);

    // Duplicate catalog key across plugins throws!
    const dupCat = definePlugin({ id: "dup_cat", catalogs: [bindCatalog(ITEMS, { stone: { weight: 9 } })] });
    expect(() => makeWorld({ plugins: [sharedBase, dupCat] })).toThrow(/Duplicate catalog key "stone"/u);

    // `onRestore` runs deterministically in plugin order after `world.restore()`!
    const saved = w.save();
    w.restore(saved);
    expect(restoredHits).toEqual(["base", "craft_a", "craft_b"]);

    // Transform is always registered by default
    expect(w.isRegistered(Transform)).toBe(true);
  });
});

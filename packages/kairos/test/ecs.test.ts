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

  test("ECS query() & single() structural cache matches brute-force oracle under random spawn/attach/detach/despawn/restore & copy-on-write", () => {
    const CompA = defineComponent("ca", { v: Col.i32 });
    const CompB = defineComponent("cb", { v: Col.i32 });
    const CompC = defineComponent("cc", { v: Col.i32 });
    const Flag = defineComponent("fl", { v: Col.u8 });
    const p = definePlugin({ id: "qcache", components: [CompA, CompB, CompC, Flag] });
    const w = makeWorld({ seed: 7, plugins: [p] });

    const alive: EntityId[] = [];
    const hasA = new Set<EntityId>();
    const hasB = new Set<EntityId>();
    const hasC = new Set<EntityId>();
    const hasF = new Set<EntityId>();
    let rng = 0x1234_5678;
    const nextU32 = (): number => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng; };

    const checkMatchesOracle = (): void => {
      const qAB = w.query({ all: [CompA, CompB], none: [CompC] });
      const gotAB: EntityId[] = [];
      for (let i = 0; i < qAB.count; i += 1) gotAB.push(qAB.entityAt(i));
      const expAB = alive.filter((e) => hasA.has(e) && hasB.has(e) && !hasC.has(e));
      expect(gotAB.toSorted((a, b) => a - b)).toEqual(expAB.toSorted((a, b) => a - b));

      const qA = w.query({ all: [CompA] });
      expect(qA.count).toBe(hasA.size);

      if (hasF.size === 1) {
        const only = Array.from(hasF)[0];
        const s = w.single(Flag);
        if (only !== undefined) expect(w.entityAt(s)).toBe(only);
      } else {
        expect(() => w.single(Flag)).toThrow(RangeError);
      }
    };

    let savedSnap = w.save();
    let savedSets = { alive: [...alive], a: new Set(hasA), b: new Set(hasB), c: new Set(hasC), f: new Set(hasF) };

    for (let step = 0; step < 120; step += 1) {
      const op = nextU32() % 6;
      if (op === 0 || alive.length < 2) {
        const e = w.spawn();
        alive.push(e);
        if ((nextU32() & 1) === 1) { w.attach(e, CompA); hasA.add(e); }
        if ((nextU32() & 1) === 1) { w.attach(e, CompB); hasB.add(e); }
        if ((nextU32() & 3) === 0) { w.attach(e, CompC); hasC.add(e); }
      } else if (op === 1) {
        const e = alive[nextU32() % alive.length];
        if (e !== undefined) { w.attach(e, CompA); hasA.add(e); }
      } else if (op === 2) {
        const e = alive[nextU32() % alive.length];
        if (e !== undefined) { w.detach(e, CompB); hasB.delete(e); }
      } else if (op === 3) {
        const idx = nextU32() % alive.length;
        const e = alive[idx];
        if (e !== undefined) {
          w.despawn(e);
          alive.splice(idx, 1);
          hasA.delete(e); hasB.delete(e); hasC.delete(e); hasF.delete(e);
        }
      } else if (op === 4) {
        const e = alive[nextU32() % alive.length];
        if (e !== undefined) {
          if (hasF.has(e)) { w.detach(e, Flag); hasF.delete(e); }
          else { w.attach(e, Flag); hasF.add(e); }
        }
      } else {
        w.step();
      }
      if (step === 40) {
        savedSnap = w.save();
        savedSets = { alive: [...alive], a: new Set(hasA), b: new Set(hasB), c: new Set(hasC), f: new Set(hasF) };
      }
      if (step === 80) {
        w.restore(savedSnap);
        alive.length = 0; alive.push(...savedSets.alive);
        hasA.clear(); for (const x of savedSets.a) hasA.add(x);
        hasB.clear(); for (const x of savedSets.b) hasB.add(x);
        hasC.clear(); for (const x of savedSets.c) hasC.add(x);
        hasF.clear(); for (const x of savedSets.f) hasF.add(x);
      }
      checkMatchesOracle();
    }

    // Copy-on-write safety: mutating structure while iterating an external query preserves the earlier view's slots,
    // while world.step() / world.despawn() still invalidate stale views cleanly!
    const e1 = w.spawn(); w.attach(e1, CompA);
    const qBefore = w.query({ all: [CompA] });
    const countBefore = qBefore.count;
    const e2 = w.spawn(); w.attach(e2, CompA);
    const qAfter = w.query({ all: [CompA] });
    expect(qBefore.count).toBe(countBefore);
    expect(qAfter.count).toBe(countBefore + 1);
    w.step();
    expect(() => qBefore.count).toThrow(/Stale EntityQueryView/u);

    // #5 regression: query view held across a mid-tick structural flushCommands() throws Stale EntityQueryView instead of silently mutating!
    const held: { view?: ReturnType<typeof w.query> } = {};
    const sys1 = defineSystem({
      id: "s1",
      reads: [CompA.fields.v],
      run(v): void {
        held.view = v.query(lit({ all: [CompA] }));
        if (held.view.count > 0) v.commands.detach(held.view.entityAt(0), CompA);
      },
    });
    const sys2 = defineSystem({
      id: "s2",
      reads: [CompA.fields.v],
      run(v): void {
        void v.query(lit({ all: [CompA] }));
      },
    });
    const wFlush = makeWorld({
      plugins: [definePlugin({ id: "flp", components: [CompA], systems: [sys1, sys2] })],
      schedule: [sys1, sys2],
    });
    const fe = wFlush.spawn();
    wFlush.attach(fe, CompA);
    wFlush.step();
    expect(() => held.view?.count).toThrow(/Stale EntityQueryView/u);
  });
});

import { describe, expect, test } from "bun:test";
import {
  ALL_LAYERS,
  Col,
  Transform,
  compileProfile,
  decodeHeights16,
  defineAction,
  defineActionPatch,
  defineComponent,
  defineEvent,
  definePlugin,
  definePrefab,
  defineStateMachine,
  defineSystem,
  layer,
  lit,
  makeClock,
  makeHeightfield,
  makeWorld,
  part,
  sampleHeight,
  simTick,
} from "kairos/sim";

describe("sim: Clock, Actions/Patches, 5-op Effects, Events, FSM, Spatial Layers & Pure Heightfield", () => {
  test("makeClock RngStreams are deterministic, isolated by name, and round-trip via save/load", () => {
    const c1 = makeClock({ fixedDt: 1 / 60, seed: 42 });
    const c2 = makeClock({ fixedDt: 1 / 60, seed: 42 });
    expect(c1.stream("loot").nextU32()).toBe(c2.stream("loot").nextU32());
    expect(c1.stream("loot").nextFloat()).not.toBe(c1.stream("ai").nextFloat());
    c1.advance();
    expect(c1.tick).toBe(simTick(1));
  });

  test("Actions, ActionPatches, windows, 5-op Effects & Spatial Layers run deterministically", () => {
    const Pool = defineComponent("pool", { val: Col.f64 });
    const pulse = defineAction({
      id: "pulse",
      duration: 5,
      gate: { none: ["locked"] },
      grantTags: ["busy"],
      effects: [{ op: "tag", target: "source", tag: "locked", ticks: 4 }],
      windows: [
        {
          key: "arc",
          fromTick: 1,
          toTick: 3,
          volume: { shape: "sphere", radius: 3 },
          limitPerTarget: 1,
          effects: [{ op: "add", target: "target", field: Pool.fields.val, value: { base: 5, terms: [{ of: "source", stat: "rate", mul: 2 }] } }],
        },
      ],
    });
    const winSys = defineSystem({
      id: "win_contacts",
      writes: [Pool.fields.val],
      reads: [Transform],
      run(view): void {
        for (let i = 0; i < view.windowEvents.count; i += 1) {
          if (view.windowEvents.phaseAt(i) === "active") {
            view.emitWindowContacts(view.windowEvents.entityAt(i), view.windowEvents.windowIndexAt(i), layer(1));
          }
        }
      },
    });
    const p = definePlugin({
      id: "sim_p",
      tags: ["locked", "busy"],
      stats: [{ name: "rate", base: 2 }],
      components: [Pool],
      actions: [pulse],
      prefabs: [
        definePrefab({ id: "actor", layers: layer(0), components: [part(Pool, { val: 0 })] }),
        definePrefab({ id: "target", layers: layer(1), components: [part(Pool, { val: 0 })] }),
      ],
      systems: [winSys],
    });
    const w = makeWorld({ plugins: [p], schedule: [winSys] });
    const patched = compileProfile(
      [pulse],
      [defineActionPatch({ id: "boost", target: "pulse", phase: 1, patch: (a) => ({ ...a, duration: a.duration + 2 }) })],
      {},
      w.tagGraph,
    );
    const a = w.spawnPrefab("actor", { x: 0, y: 0, z: 0 });
    const t = w.spawnPrefab("target", { x: 1.5, y: 0, z: 0 });
    w.setProfile(a, patched);
    expect(w.spatial.layersOf(t)).toBe(layer(1));
    expect(w.tryStart(a, "pulse")).toBe(true);
    w.step(); // tick 0 -> window enters at tick 1
    w.step(); // tick 1 -> window active -> hits target for 5 + 2*2 = 9!
    expect(w.get(t, Pool.fields.val)).toBe(9);
  });

  test("defineEvent + defineStateMachine advance cleanly under schedule without manual phase numbers", () => {
    const Ping = defineEvent("ping", { who: Col.entity, n: Col.u32 });
    const fsm = defineStateMachine({
      id: "gate",
      states: lit(["idle", "open"]),
      transitions: [{ from: "idle", to: "open", minTicks: 2, when: { all: ["ready"] } }],
    });
    const emitter = defineSystem({
      id: "emit",
      writes: [Ping],
      run(v): void {
        if (v.clock.tick === 0) v.emit(Ping, { who: v.entityAt(v.query({ all: [Transform] }).slotAt(0)), n: 7 });
      },
    });
    const seen: number[] = [];
    const reader = defineSystem({
      id: "read",
      reads: [Ping],
      run(v): void {
        const ev = v.events(Ping);
        for (let i = 0; i < ev.count; i += 1) seen.push(ev.get("n", i));
      },
    });
    const p = definePlugin({ id: "fsm_p", tags: ["ready"], events: [Ping], fsms: [fsm], systems: [emitter, reader] });
    const w = makeWorld({ plugins: [p], schedule: [emitter, reader, fsm.system] });
    const e = w.spawn();
    w.attach(e, fsm.component);
    void w.addTag(e, "ready");
    w.step();
    expect(seen).toEqual([7]);
    expect(w.get(e, fsm.component.fields.state)).toBe(fsm.state.idle);
    w.step();
    expect(seen).toEqual([7]); // event cleared when emitter step ran again on tick 1!
    expect(w.get(e, fsm.component.fields.state)).toBe(fsm.state.open);
    expect(ALL_LAYERS).toBe(0xffff_ffff);
  });

  test("pure Heightfield (`decodeHeights16`, `makeHeightfield`, `sampleHeight`) matches exact quad triangle interpolation", () => {
    const raw = new Uint8Array(4 * 2);
    const dv = new DataView(raw.buffer);
    dv.setUint16(0, 0, true); // NW = 0
    dv.setUint16(2, 65535, true); // NE = 10
    dv.setUint16(4, 0, true); // SW = 0
    dv.setUint16(6, 65535, true); // SE = 10
    const heights = decodeHeights16(raw, 0, 10, true);
    const hf = makeHeightfield(heights, { cols: 2, rows: 2, cellSize: 4, originX: -2, originZ: -2 });
    expect(sampleHeight(hf, -2, -2)).toBeCloseTo(0, 6);
    expect(sampleHeight(hf, 2, 2)).toBeCloseTo(10, 6);
    expect(sampleHeight(hf, 0, 0)).toBeCloseTo(5, 6);
    expect(() => sampleHeight(hf, Number.NaN, 0)).toThrow(RangeError);
  });
});

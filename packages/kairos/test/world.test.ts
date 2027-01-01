import { describe, expect, test } from "bun:test";
import {
  Col,
  Transform,
  controllerId,
  defineComponent,
  definePlugin,
  definePrefab,
  defineSystem,
  layer,
  makeWorld,
  seqNo,
  simTick,
} from "kairos/sim";
import { assertSaveRoundTrip } from "kairos/testing";
import { runSharedWorldHashes } from "./_determinism_fixture.ts";

describe("World: stateHash(), compact save()/restore(), setStatBase/setModifiers, view.cue() & Bun===Node determinism", () => {
  test("world.stateHash() matches snapshot.stateHash and compact save() omits all-zero columns", () => {
    const Sparse = defineComponent("sparse", { a: Col.f64, b: Col.f64, c: Col.u32, d: Col.u16 });
    const p = definePlugin({ id: "p", components: [Sparse] });
    const makeW = () => {
      const w = makeWorld({ seed: 11, plugins: [p] });
      const e = w.spawn();
      w.attach(e, Sparse);
      const s = w.slotOf(e);
      if (s !== undefined) w.write(Sparse.fields.a).set(s, 42);
      return w;
    };

    const w = makeW();
    expect(w.stateHash()).toBe(w.snapshot().stateHash);
    const saved = w.save();
    // Only non-zero columns (`sparse.a`) are serialized — all-zero columns (`sparse.b/c/d`, `transform.*`) are omitted!
    expect(Object.keys(saved.ecs.columns)).toEqual(["sparse.a"]);

    // Round-trip via assertSaveRoundTrip proves restored zero-filled columns preserve bit-exact StateHash!
    const report = assertSaveRoundTrip(makeW, 6);
    expect(report.ticks).toBe(6);

    // Throwing onRestore poisons the World so subsequent step() fails instead of continuing half-restored!
    const badPlugin = definePlugin({ id: "bad_restore", onRestore: () => { throw new Error("boom"); } });
    const bw = makeWorld({ plugins: [badPlugin] });
    const bSaved = bw.save();
    expect(() => bw.restore(bSaved)).toThrow("boom");
    expect(() => bw.step()).toThrow(RangeError);
  });

  test("stats.base, commands.setStatBase & commands.setModifiers (PREFAB_SCOPE = -3 never wiped by owner 0, owner-sorted hash invariant!)", () => {
    const sys = defineSystem({
      id: "buff_sys",
      run(view): void {
        if (view.clock.tick === 0) {
          const e = view.entityAt(view.query({ all: [Transform] }).slotAt(0));
          expect(view.stats.base(e, "spd")).toBe(10);
          view.commands.setStatBase(e, "spd", 20);
          view.commands.setModifiers(e, 0, [{ source: "boots", stat: "spd", kind: "flat", value: 5 }]);
          view.commands.setModifiers(e, 2, [{ source: "aura", stat: "spd", kind: "flat", value: 3 }]);
        } else if (view.clock.tick === 1) {
          const e = view.entityAt(view.query({ all: [Transform] }).slotAt(0));
          // Re-setting owner 0 must keep prefab modifier (owner -3) AND keep owner order identical!
          view.commands.setModifiers(e, 0, [{ source: "boots", stat: "spd", kind: "flat", value: 5 }]);
        }
      },
    });
    const p = definePlugin({
      id: "stats_p",
      stats: [{ name: "spd", base: 10 }],
      prefabs: [
        definePrefab({
          id: "hero",
          layers: layer(0),
          stats: { spd: 10 },
          modifiers: [{ source: "innate", stat: "spd", kind: "flat", value: 2 }],
        }),
      ],
      systems: [sys],
    });
    const w = makeWorld({ plugins: [p], schedule: [sys] });
    const hero = w.spawnPrefab("hero", { x: 0, y: 0, z: 0 });
    expect(w.stats.base(hero, "spd")).toBe(10);
    expect(w.stats.get(hero, "spd")).toBe(12); // 10 base + 2 prefab (owner -3)

    w.step(); // tick 0 flushes setStatBase(20) + owner 0 (+5) + owner 2 (+3) -> 20 + 2 + 5 + 3 = 30!
    expect(w.stats.base(hero, "spd")).toBe(20);
    expect(w.stats.get(hero, "spd")).toBe(30);

    // Negative user owner throws RangeError!
    expect(() => w.commands.setModifiers(hero, -1, [])).toThrow(RangeError);
    // Applying modifiers in reverse owner order (2 then 0) produces bit-exact same StateHash!
    const w1 = makeWorld({ plugins: [p], schedule: [sys] });
    const h1 = w1.spawnPrefab("hero");
    w1.commands.setModifiers(h1, 0, [{ source: "a", stat: "spd", kind: "flat", value: 1 }]);
    w1.commands.setModifiers(h1, 1, [{ source: "b", stat: "spd", kind: "flat", value: 2 }]);
    w1.step();

    const w2 = makeWorld({ plugins: [p], schedule: [sys] });
    const h2 = w2.spawnPrefab("hero");
    w2.commands.setModifiers(h2, 1, [{ source: "b", stat: "spd", kind: "flat", value: 2 }]);
    w2.commands.setModifiers(h2, 0, [{ source: "a", stat: "spd", kind: "flat", value: 1 }]);
    w2.step();
    expect(w1.stateHash()).toBe(w2.stateHash());
  });

  test("view.cue(id, at?) supports world-level source=0 cues and requires Transform read when defaulting point from source", () => {
    const noTxSys = defineSystem({
      id: "no_tx",
      run(view): void {
        view.cue("fx.global"); // source = 0, no Transform read required!
        if (view.clock.tick === 1) {
          const e = view.entityAt(view.query({ all: [Transform] }).slotAt(0));
          view.cue("fx.needs_tx", { source: e }); // must throw without Transform read!
        }
      },
    });
    const w = makeWorld({ plugins: [definePlugin({ id: "c", systems: [noTxSys] })], schedule: [noTxSys] });
    w.spawn();
    w.step();
    expect(w.cues.count).toBe(1);
    expect(w.cues.cueIdAt(0)).toBe("fx.global");
    expect(w.cues.sourceAt(0)).toBe(0);
    expect(() => w.step()).toThrow(/must declare "transform\./u);
  });

  test("held-key repeat intents (`repeat: true`) do NOT re-acquire hold tags cancelled by rules", () => {
    const p = definePlugin({
      id: "hold_p",
      tags: ["guarding", "broken"],
      interactionRules: [{ when: "broken", target: "guarding", kind: "cancels" }],
      inputs: { holds: [{ action: "guard", tag: "guarding" }] },
    });
    const w = makeWorld({ plugins: [p] });
    const e = w.spawn();
    const c = controllerId(1);
    w.possess(c, e);
    w.intents.push({ tick: simTick(0), controller: c, seq: seqNo(0), intent: { kind: "discrete", actions: ["guard"], pressed: true } });
    w.step();
    expect(w.tags.has(e, "guarding")).toBe(true);

    // Cancel guarding via rule, then receive a `repeat: true` discrete intent -> must NOT re-acquire guarding!
    void w.addTag(e, "broken", { ticks: 1 });
    expect(w.tags.has(e, "guarding")).toBe(false);
    w.step(); // tick 1 expires broken
    w.intents.push({ tick: simTick(2), controller: c, seq: seqNo(1), bufferTicks: 0, intent: { kind: "discrete", actions: ["guard"], pressed: true, repeat: true } });
    w.step();
    expect(w.tags.has(e, "guarding")).toBe(false);
  });

  test("full World simulation produces bit-identical StateHash across Bun (JSC) and Node (V8)", () => {
    const bunHashes = runSharedWorldHashes(25);
    const script = [
      `import { runSharedWorldHashes } from "${import.meta.dir}/_determinism_fixture.ts";`,
      "console.log(JSON.stringify(runSharedWorldHashes(25)));",
    ].join("\n");
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(proc.stdout))).toEqual(bunHashes);
  });
});

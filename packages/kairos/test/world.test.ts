import { describe, expect, test } from "bun:test";
import { cueBinding } from "kairos/protocol/cue";
import { controllerId, lit, seqNo, simTick, socketId } from "kairos/protocol/ids";
import { detCos, detSin } from "kairos/protocol/math";
import { compileProfile, defineAction, definePatch } from "kairos/sim/actions";
import { Col, Component, denseSlot, Transform } from "kairos/sim/columns";
import { makeIntentScheduler } from "kairos/sim/intents";
import { Plugin } from "kairos/sim/plugin";
import { definePrefab, makeCommandQueue } from "kairos/sim/prefab";
import { System } from "kairos/sim/system";
import { makeWorld } from "kairos/sim/world";

const StatsComp = Component.define("stats_c", { hpVal: Col.f64, vec: Col.vec3, ref: Col.entity });
const TagComp = Component.define("tag_c", { kindId: Col.u32 });

describe("kairos/sim/world v0.5.0 contracts & regressions", () => {
  test("#1 step order: bufferTicks: 1 pressed one tick before action expiry starts on the exact expiry tick", () => {
    const swing = defineAction({
      id: "swing",
      duration: 3,
      gate: { none: ["acting"] },
      grantTags: ["acting"],
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const world = makeWorld({
      plugins: [Plugin.make({ id: "step_order", tags: ["acting"], actions: [swing] })],
    });
    const actor = world.spawn();
    world.possess(controllerId(1), actor);

    // Tick 0: start swing (startTick = 0, expires at tick 3)
    world.intents.push({
      tick: simTick(0),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "swing", pressed: true },
    });
    world.step(); // tick 0 -> 1
    const firstGen = world.actions.activeGen(actor);
    expect(world.actions.isActive(actor)).toBe(true);

    world.step(); // tick 1 -> 2

    // Tick 2 (1 tick before expiry at tick 3): press with bufferTicks: 1
    world.intents.push({
      tick: simTick(2),
      controller: controllerId(1),
      seq: seqNo(1),
      bufferTicks: 1,
      intent: { kind: "discrete", actionId: "swing", pressed: true },
    });
    world.step(); // tick 2 -> 3: blocked by "acting", buffered until tick 3
    expect(world.intents.bufferedSize).toBe(1);
    expect(world.actions.activeGen(actor)).toBe(firstGen);

    // Tick 3 (exact expiry tick): actions.expire(3) clears "acting", drainBuffered(3) starts new swing!
    world.step(); // tick 3 -> 4
    expect(world.intents.bufferedSize).toBe(0);
    expect(world.actions.isActive(actor)).toBe(true);
    expect(world.actions.activeGen(actor)).toBeGreaterThan(firstGen);
    expect(world.windowEvents.count).toBeGreaterThanOrEqual(2);
    const phases: string[] = [];
    for (let i = 0; i < world.windowEvents.count; i += 1) phases.push(world.windowEvents.phaseAt(i));
    expect(phases).toContain("enter");
    expect(phases).toContain("active");
  });

  test("#3 window exit emitted while frozen is delivered next tick and included in StateHash", () => {
    const act = defineAction({
      id: "hold",
      duration: 10,
      windows: [{ key: "w", fromTick: 0, toTick: 8 }],
    });
    const makeCancelWorld = (doCancel: boolean) => {
      const seenByTick: string[][] = [];
      const world = makeWorld({
        plugins: [
          Plugin.make({
            id: "win_exit",
            actions: [act],
            systems: [
              System.define({
                id: "canceller",
                phase: 1,
                owns: [],
                reads: [],
                run(v): void {
                  if (doCancel && v.clock.tick === 0 && v.entityCount > 0) {
                    v.actions.cancel(v.entityAt(denseSlot(0)), v.clock.tick);
                  }
                },
              }),
              System.define({
                id: "observer",
                phase: 1,
                owns: [],
                reads: [],
                run(v): void {
                  const list: string[] = [];
                  for (let i = 0; i < v.windowEvents.count; i += 1) {
                    list.push(`${v.windowEvents.actionIdAt(i)}:${v.windowEvents.windowKeyAt(i)}:${v.windowEvents.phaseAt(i)}`);
                  }
                  seenByTick.push(list);
                },
              }),
            ],
          }),
        ],
      });
      const e = world.spawn();
      world.actions.start(e, "hold", simTick(0));
      return { world, e, seenByTick };
    };

    const a = makeCancelWorld(true);
    const b = makeCancelWorld(false);
    a.world.step(); // tick 0: enter + active seen; canceller cancels -> exit queued for tick 1
    b.world.step(); // tick 0: enter + active seen; still active
    expect(a.seenByTick[0]).toEqual(["hold:w:enter", "hold:w:active"]);

    // Cancel b's action outside step? Instead compare a (has pending exit) vs a world that never had an open window:
    const c = makeWorld({ plugins: [Plugin.make({ id: "win_exit_c", actions: [act] })] });
    c.spawn();
    c.step(); // tick 0: no action active, no pending exit
    expect(a.world.snapshot().stateHash).not.toBe(c.snapshot().stateHash);

    // Tick 1: carried-over exit event is delivered in a's windowEvents!
    a.world.step();
    expect(a.seenByTick[1]).toEqual(["hold:w:exit"]);
    // After tick 1, pending exit is consumed, so a and c now have identical state (both tick 2, 1 idle entity)
    c.step();
    expect(a.world.snapshot().stateHash).toBe(c.snapshot().stateHash);
  });

  test("#4 events/TickEvents deleted and #5 tag cues always carry entity real position", () => {
    const viewHasEvents = { value: true };
    const viewCuesHasRead = { value: true };
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "cue_pos",
          tags: ["marked"],
          cues: [{ on: "on_tag_enter", key: "marked", cueId: "vfx.marked" }],
          systems: [
            System.define({
              id: "tagger",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                viewHasEvents.value = "events" in v;
                viewCuesHasRead.value = "read" in v.cues;
                if (v.entityCount > 0) v.addTag(v.entityAt(denseSlot(0)), "marked");
              },
            }),
          ],
        }),
      ],
    });
    expect("events" in world).toBe(false);
    const e = world.spawn();
    const s = world.slotOf(e);
    if (s !== undefined) {
      world.write(Transform.fields.x).set(s, 12);
      world.write(Transform.fields.y).set(s, 3);
      world.write(Transform.fields.z).set(s, -4);
    }
    world.step();
    expect(viewHasEvents.value).toBe(false);
    expect(viewCuesHasRead.value).toBe(false);
    expect(world.cues.count).toBe(1);
    expect(world.cues.read(0).payload.point).toEqual({ x: 12, y: 3, z: -4 });
  });

  test("#6 add/max EffectOps reject vec3/entity at assembly & runtime and skip missing component", () => {
    expect(() =>
      defineAction({
        id: "bad_vec",
        duration: 2,
        effects: [{ op: "add", target: "source", field: StatsComp.fields.vec, value: 1 }],
        windows: [],
      }),
    ).toThrow(RangeError);

    expect(() =>
      defineAction({
        id: "bad_ent",
        duration: 2,
        effects: [{ op: "max", target: "source", field: StatsComp.fields.ref, value: 1 }],
        windows: [],
      }),
    ).toThrow(RangeError);

    const world = makeWorld({
      plugins: [Plugin.make({ id: "ef6", components: [StatsComp] })],
    });
    const withoutComp = world.spawn();
    const withComp = world.spawn();
    world.attach(withComp, StatsComp);

    expect(() => {
      world.applyEffects(withComp, withComp, [{ op: "add", target: "target", field: StatsComp.fields.vec, value: 1 }]);
    }).toThrow(RangeError);
    expect(() => {
      world.applyEffects(withComp, withComp, [{ op: "max", target: "target", field: StatsComp.fields.ref, value: 1 }]);
    }).toThrow(RangeError);

    // Skipping receiver without component leaves backing untouched (still 0) and does not throw
    world.applyEffects(withComp, withoutComp, [{ op: "add", target: "target", field: StatsComp.fields.hpVal, value: 25 }]);
    world.applyEffects(withComp, withComp, [{ op: "add", target: "target", field: StatsComp.fields.hpVal, value: 25 }]);
    const sWithout = world.slotOf(withoutComp);
    const sWith = world.slotOf(withComp);
    expect(sWithout !== undefined && world.read(StatsComp.fields.hpVal).get(sWithout)).toBe(0);
    expect(sWith !== undefined && world.read(StatsComp.fields.hpVal).get(sWith)).toBe(25);
  });

  test("#9 _action_patch strict validation: missing target, whole-volume op, trailing segments, non-finite result, full EffectOpSchema, wildcard op", () => {
    const base = defineAction({
      id: "strike",
      duration: 10,
      params: { scale: 1e308 },
      windows: [{ key: "w", fromTick: 1, toTick: 5, volume: { shape: "sphere", radius: 2 } }],
    });

    // Patch target matching no action throws
    expect(() =>
      compileProfile([base], [definePatch({ id: "p_miss", target: "ghost", phase: 1, ops: [{ path: "duration", op: "set", value: 5 }] })]),
    ).toThrow(RangeError);

    // Whole volume rejects mul/add/append, allows set/replace
    for (const badOp of lit(["mul", "add", "append"])) {
      expect(() =>
        compileProfile(
          [base],
          [definePatch({ id: `p_${badOp}`, target: "strike", phase: 1, ops: [{ path: "windows.w.volume", op: badOp, value: { shape: "sphere", radius: 4 } }] })],
        ),
      ).toThrow(RangeError);
    }
    const replacedVol = compileProfile(
      [base],
      [definePatch({ id: "p_rep", target: "strike", phase: 1, ops: [{ path: "windows.w.volume", op: "replace", value: { shape: "sphere", radius: 4 } }] })],
    );
    expect(replacedVol.action("strike").windows[0]?.volume).toEqual({ shape: "sphere", radius: 4 });

    // Trailing path segments rejected
    expect(() =>
      compileProfile([base], [definePatch({ id: "p_tr1", target: "strike", phase: 1, ops: [{ path: "windows.w.toTick.typo", op: "set", value: 4 }] })]),
    ).toThrow(RangeError);
    expect(() =>
      compileProfile([base], [definePatch({ id: "p_tr2", target: "strike", phase: 1, ops: [{ path: "windows.w.volume.radius.x", op: "set", value: 4 }] })]),
    ).toThrow(RangeError);

    // Non-finite numeric result rejected (including params)
    expect(() =>
      compileProfile([base], [definePatch({ id: "p_inf", target: "strike", phase: 1, ops: [{ path: "params.scale", op: "mul", value: 10 }] })]),
    ).toThrow(RangeError);
    expect(() =>
      compileProfile([base], [definePatch({ id: "p_vol_inf", target: "strike", phase: 1, ops: [{ path: "windows.w.volume.radius", op: "mul", value: 1e308 }] })]),
    ).toThrow(RangeError);

    // EffectOpSchema accepts full ops (ticks, when, count, offset, key, socket)
    const fullOps = compileProfile(
      [base],
      [
        definePatch({
          id: "p_full",
          target: "strike",
          phase: 1,
          ops: [
            {
              path: "effects",
              op: "append",
              value: [
                { op: "tag", target: "source", tag: "locked", ticks: 4, when: { all: ["ready"] } },
                { op: "spawn", prefabId: "spark", count: 2, offset: { x: 1, y: 0, z: 2 }, when: { none: ["muted"] } },
                { op: "cue", cueId: "vfx.x", key: "k", socket: socketId("tip"), when: { any: ["ready"] } },
                { op: "add", target: "target", field: StatsComp.fields.hpVal, value: 5, when: { all: ["ready"] } },
              ],
            },
          ],
        }),
      ],
    );
    expect(fullOps.action("strike").effects.length).toBe(4);

    // EffectOpSchema rejects typos and vec3/entity fields
    expect(() =>
      compileProfile(
        [base],
        [definePatch({ id: "p_typo1", target: "strike", phase: 1, ops: [{ path: "effects", op: "append", value: [{ op: "tag", target: "source", tag: "locked", tikcs: 4 }] }] })],
      ),
    ).toThrow(RangeError);
    expect(() =>
      compileProfile(
        [base],
        [definePatch({ id: "p_typo2", target: "strike", phase: 1, ops: [{ path: "effects", op: "append", value: [{ op: "spawn", prefabId: "spark", offest: { x: 1, y: 0, z: 0 } }] }] })],
      ),
    ).toThrow(RangeError);
    expect(() =>
      compileProfile(
        [base],
        [definePatch({ id: "p_vec", target: "strike", phase: 1, ops: [{ path: "effects", op: "append", value: [{ op: "add", target: "target", field: StatsComp.fields.vec, value: 1 }] }] })],
      ),
    ).toThrow(RangeError);

    // Wildcard patch op neither passive nor applicable is NOT ignored (empty & non-empty baseActions)
    expect(() =>
      compileProfile([], [definePatch({ id: "p_wild_empty", target: "*", phase: 1, ops: [{ path: "duration", op: "add", value: 1 }] })]),
    ).toThrow(RangeError);
    expect(() =>
      compileProfile([], [definePatch({ id: "p_wild_bogus", target: "*", phase: 1, ops: [{ path: "bogus.path", op: "set", value: 1 }] })]),
    ).toThrow(RangeError);
    expect(() =>
      compileProfile([base], [definePatch({ id: "p_wild_bad", target: "*", phase: 1, ops: [{ path: "bogus", op: "set", value: 1 }] })]),
    ).toThrow(RangeError);
  });

  test("#10 SystemView exposes real narrowed runtime facades (no clock.advance, stats.setBase, tags.acquireBit, spatial.setPhase, intents.clear, actions.setProfile, cues.read)", () => {
    const checks: Record<string, boolean> = {};
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "facades",
          systems: [
            System.define({
              id: "inspector",
              phase: 1,
              owns: [],
              reads: [],
              run(v): void {
                checks["clock.tick"] = "tick" in v.clock;
                checks["clock.fixedDt"] = "fixedDt" in v.clock;
                checks["clock.seed"] = "seed" in v.clock;
                checks["clock.stream"] = "stream" in v.clock;
                checks["clock.advance"] = "advance" in v.clock;
                checks["clock.hashState"] = "hashState" in v.clock;

                checks["tags.has"] = "has" in v.tags;
                checks["tags.matches"] = "matches" in v.tags;
                checks["tags.count"] = "count" in v.tags;
                checks["tags.acquireBit"] = "acquireBit" in v.tags;
                checks["tags.releaseBit"] = "releaseBit" in v.tags;
                checks["tags.applyRules"] = "applyRules" in v.tags;
                checks["tags.remove"] = "remove" in v.tags;

                checks["stats.get"] = "get" in v.stats;
                checks["stats.setBase"] = "setBase" in v.stats;
                checks["stats.addModifier"] = "addModifier" in v.stats;
                checks["stats.remove"] = "remove" in v.stats;

                checks["intents.push"] = "push" in v.intents;
                checks["intents.possession"] = "possession" in v.intents;
                checks["intents.clearBuffer"] = "clearBuffer" in v.intents;
                checks["intents.drainDue"] = "drainDue" in v.intents;
                checks["intents.possession.entityOf"] = "entityOf" in v.intents.possession;
                checks["intents.possession.controllerOf"] = "controllerOf" in v.intents.possession;
                checks["intents.possession.possess"] = "possess" in v.intents.possession;
                checks["intents.possession.release"] = "release" in v.intents.possession;

                checks["spatial.worldPosition"] = "worldPosition" in v.spatial;
                checks["spatial.socketPosition"] = "socketPosition" in v.spatial;
                checks["spatial.phaseOf"] = "phaseOf" in v.spatial;
                checks["spatial.setPhase"] = "setPhase" in v.spatial;
                checks["spatial.setSocket"] = "setSocket" in v.spatial;
                checks["spatial.remove"] = "remove" in v.spatial;
                checks["spatial.resetContacts"] = "resetContacts" in v.spatial;

                checks["actions.profileOf"] = "profileOf" in v.actions;
                checks["actions.compiledAction"] = "compiledAction" in v.actions;
                checks["actions.start"] = "start" in v.actions;
                checks["actions.cancel"] = "cancel" in v.actions;
                checks["actions.isActive"] = "isActive" in v.actions;
                checks["actions.activeAction"] = "activeAction" in v.actions;
                checks["actions.activeDef"] = "activeDef" in v.actions;
                checks["actions.activeGen"] = "activeGen" in v.actions;
                checks["actions.recordWindowTarget"] = "recordWindowTarget" in v.actions;
                checks["actions.setProfile"] = "setProfile" in v.actions;
                checks["actions.advance"] = "advance" in v.actions;
                checks["actions.expire"] = "expire" in v.actions;
                checks["actions.hashState"] = "hashState" in v.actions;

                checks["commands.spawn"] = "spawn" in v.commands;
                checks["commands.despawn"] = "despawn" in v.commands;
                checks["commands.attach"] = "attach" in v.commands;
                checks["commands.detach"] = "detach" in v.commands;
                checks["commands.addTag"] = "addTag" in v.commands;
                checks["commands.setProfile"] = "setProfile" in v.commands;
                checks["commands.drain"] = "drain" in v.commands;
                checks["commands.hashState"] = "hashState" in v.commands;

                checks["cues.count"] = "count" in v.cues;
                checks["cues.emit"] = "emit" in v.cues;
                checks["cues.emitContactAt"] = "emitContactAt" in v.cues;
                checks["cues.cueIdAt"] = "cueIdAt" in v.cues;
                checks["cues.sourceAt"] = "sourceAt" in v.cues;
                checks["cues.targetAt"] = "targetAt" in v.cues;
                checks["cues.read"] = "read" in v.cues;
                checks["cues.clear"] = "clear" in v.cues;

                // Spatial position read without declared Transform reads still throws
                const threwPos = { value: false };
                try {
                  v.spatial.worldPosition(v.entityAt(denseSlot(0)), new Float64Array(3));
                } catch {
                  threwPos.value = true;
                }
                checks["spatial.worldPosition.guarded"] = threwPos.value;
              },
            }),
          ],
        }),
      ],
    });
    world.spawn();
    world.step();

    // Allowed surface
    expect(checks["clock.tick"]).toBe(true);
    expect(checks["clock.fixedDt"]).toBe(true);
    expect(checks["clock.seed"]).toBe(true);
    expect(checks["clock.stream"]).toBe(true);
    expect(checks["tags.has"]).toBe(true);
    expect(checks["tags.matches"]).toBe(true);
    expect(checks["tags.count"]).toBe(true);
    expect(checks["stats.get"]).toBe(true);
    expect(checks["intents.push"]).toBe(true);
    expect(checks["intents.possession"]).toBe(true);
    expect(checks["intents.possession.entityOf"]).toBe(true);
    expect(checks["intents.possession.controllerOf"]).toBe(true);
    expect(checks["spatial.worldPosition"]).toBe(true);
    expect(checks["spatial.socketPosition"]).toBe(true);
    expect(checks["spatial.phaseOf"]).toBe(true);
    expect(checks["spatial.worldPosition.guarded"]).toBe(true);
    expect(checks["actions.profileOf"]).toBe(true);
    expect(checks["actions.compiledAction"]).toBe(true);
    expect(checks["actions.start"]).toBe(true);
    expect(checks["actions.cancel"]).toBe(true);
    expect(checks["actions.isActive"]).toBe(true);
    expect(checks["actions.activeAction"]).toBe(true);
    expect(checks["actions.activeDef"]).toBe(true);
    expect(checks["actions.activeGen"]).toBe(true);
    expect(checks["actions.recordWindowTarget"]).toBe(true);
    expect(checks["commands.spawn"]).toBe(true);
    expect(checks["commands.despawn"]).toBe(true);
    expect(checks["commands.attach"]).toBe(true);
    expect(checks["commands.detach"]).toBe(true);
    expect(checks["commands.addTag"]).toBe(true);
    expect(checks["commands.setProfile"]).toBe(true);
    expect(checks["cues.count"]).toBe(true);
    expect(checks["cues.emit"]).toBe(true);
    expect(checks["cues.emitContactAt"]).toBe(true);
    expect(checks["cues.cueIdAt"]).toBe(true);
    expect(checks["cues.sourceAt"]).toBe(true);
    expect(checks["cues.targetAt"]).toBe(true);

    // Forbidden surface must NOT exist on runtime objects
    expect(checks["clock.advance"]).toBe(false);
    expect(checks["clock.hashState"]).toBe(false);
    expect(checks["tags.acquireBit"]).toBe(false);
    expect(checks["tags.releaseBit"]).toBe(false);
    expect(checks["tags.applyRules"]).toBe(false);
    expect(checks["tags.remove"]).toBe(false);
    expect(checks["stats.setBase"]).toBe(false);
    expect(checks["stats.addModifier"]).toBe(false);
    expect(checks["stats.remove"]).toBe(false);
    expect(checks["intents.clearBuffer"]).toBe(false);
    expect(checks["intents.drainDue"]).toBe(false);
    expect(checks["intents.possession.possess"]).toBe(false);
    expect(checks["intents.possession.release"]).toBe(false);
    expect(checks["spatial.setPhase"]).toBe(false);
    expect(checks["spatial.setSocket"]).toBe(false);
    expect(checks["spatial.remove"]).toBe(false);
    expect(checks["spatial.resetContacts"]).toBe(false);
    expect(checks["actions.setProfile"]).toBe(false);
    expect(checks["actions.advance"]).toBe(false);
    expect(checks["actions.expire"]).toBe(false);
    expect(checks["actions.hashState"]).toBe(false);
    expect(checks["commands.drain"]).toBe(false);
    expect(checks["commands.hashState"]).toBe(false);
    expect(checks["cues.read"]).toBe(false);
    expect(checks["cues.clear"]).toBe(false);
  });

  test("#11 CommandQueue flushes in canonical system-id order and hashes pending commands canonically", () => {
    const prefabA = definePrefab({ id: "p_a", components: [{ component: TagComp, values: { kindId: 101 } }] });
    const prefabB = definePrefab({ id: "p_b", components: [{ component: TagComp, values: { kindId: 202 } }] });
    const sysA = System.define({
      id: "sys_a",
      phase: 1,
      owns: [],
      reads: [],
      run(v): void {
        if (v.clock.tick === 0) {
          v.commands.spawn("p_a", { x: 1 });
          v.commands.spawn("p_a", { x: 2 });
        }
      },
    });
    const sysB = System.define({
      id: "sys_b",
      phase: 1,
      owns: [],
      reads: [],
      run(v): void {
        if (v.clock.tick === 0) v.commands.spawn("p_b", { x: 9 });
      },
    });

    const runOrder = (ordered: ReadonlyArray<typeof sysA>) => {
      const w = makeWorld({
        plugins: [Plugin.make({ id: "cmd_ord", components: [TagComp], prefabs: [prefabA, prefabB], systems: ordered })],
      });
      w.step();
      const kinds: number[] = [];
      const xs: number[] = [];
      const kCol = w.read(TagComp.fields.kindId);
      const xCol = w.read(Transform.fields.x);
      for (let i = 0; i < w.entityCount; i += 1) {
        kinds.push(kCol.get(denseSlot(i)));
        xs.push(xCol.get(denseSlot(i)));
      }
      return { hash: w.snapshot().stateHash, kinds, xs };
    };

    const ab = runOrder([sysA, sysB]);
    const ba = runOrder([sysB, sysA]);
    expect(ab.kinds).toEqual([101, 101, 202]);
    expect(ab.xs).toEqual([1, 2, 9]);
    expect(ba.kinds).toEqual(ab.kinds);
    expect(ba.xs).toEqual(ab.xs);
    expect(ba.hash).toBe(ab.hash);

    // Canonical hash of pending commands independent of queueing order between two systems
    const curSrc = { value: "" };
    const q1 = makeCommandQueue(() => curSrc.value);
    curSrc.value = "sys_a";
    q1.spawn("p_a", { x: 1 });
    curSrc.value = "sys_b";
    q1.spawn("p_b", { x: 2 });

    const q2 = makeCommandQueue(() => curSrc.value);
    curSrc.value = "sys_b";
    q2.spawn("p_b", { x: 2 });
    curSrc.value = "sys_a";
    q2.spawn("p_a", { x: 1 });

    const sc = new DataView(new ArrayBuffer(8));
    expect(q1.hashState(0x811c9dc5, sc)).toBe(q2.hashState(0x811c9dc5, sc));

    // Commands queued outside a system keep insertion order
    curSrc.value = "";
    const qOut = makeCommandQueue(() => curSrc.value);
    qOut.spawn("p_b", { x: 9 });
    qOut.spawn("p_a", { x: 1 });
    const drained: string[] = [];
    qOut.drain((cmd) => {
      if (cmd.kind === "spawn") drained.push(cmd.prefabId);
    });
    expect(drained).toEqual(["p_b", "p_a"]);
  });

  test("v0.5.0 consumer ergonomics: param mul on missing, actions.localTick, CueQueue accessors, spawn spreadRad, SpawnOptions.values, commands.removeTag, actionIds combo resolution", () => {
    const StatComp = Component.define("st_c", { v: Col.f64 });
    const slash1 = defineAction({
      id: "slash_1",
      duration: 5,
      params: { mult: 2 },
      effects: [{ op: "tag", target: "source", tag: "chain_window", ticks: 4 }],
      windows: [{ key: "arc", fromTick: 0, toTick: 3 }],
    });
    const slash2 = defineAction({
      id: "slash_2",
      duration: 5,
      gate: { all: ["chain_window"] },
      windows: [{ key: "arc", fromTick: 0, toTick: 3 }],
    });
    const burst = defineAction({
      id: "burst",
      duration: 3,
      effects: [{ op: "spawn", prefabId: "bolt", count: 3, spreadRad: Math.PI / 2, offset: { x: 0, y: 0, z: 1 } }],
      windows: [],
    });

    expect(() =>
      compileProfile([slash1, slash2], [definePatch({ id: "bad", target: "slash_2", phase: 1, ops: [{ path: "params.mult", op: "mul", value: 1.5 }] })]),
    ).toThrow(RangeError);
    const wildProf = compileProfile(
      [slash1, slash2],
      [definePatch({ id: "ok_wild", target: "*", phase: 1, ops: [{ path: "params.mult", op: "mul", value: 1.5 }] })],
    );
    expect(wildProf.action("slash_1").params["mult"]).toBeCloseTo(3, 6);
    expect(Object.hasOwn(wildProf.action("slash_2").params, "mult")).toBe(false);

    const boltPrefab = definePrefab({ id: "bolt", components: [{ component: StatComp, values: { v: 1 } }] });
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "v050_ergo",
          tags: ["chain_window", "marked"],
          components: [StatComp],
          prefabs: [boltPrefab],
          actions: [slash1, slash2, burst],
          cues: [{ on: "on_window", key: "arc", cueId: "vfx.arc" }],
        }),
      ],
    });

    const actor = world.spawnPrefab("bolt", { x: 5, y: 1, z: 2, values: { st_c: { v: 42 } } });
    const slot = world.slotOf(actor);
    expect(slot !== undefined && world.read(StatComp.fields.v).get(slot)).toBe(42);
    world.possess(controllerId(1), actor);

    world.intents.push({
      tick: simTick(0),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "slash_1", actionIds: ["slash_2", "slash_1"], pressed: true },
    });
    world.step();
    expect(world.actions.activeAction(actor)).toBe("slash_1");
    expect(world.actions.localTick(actor)).toBe(1);
    expect(world.cues.count).toBe(1);
    expect(world.cues.triggerAt(0)).toBe("on_window");
    expect(world.cues.keyAt(0)).toBe("arc");
    expect(world.cues.pointXAt(0)).toBeCloseTo(5, 6);
    expect(world.cues.pointYAt(0)).toBeCloseTo(1, 6);
    expect(world.cues.pointZAt(0)).toBeCloseTo(2, 6);
    expect(world.cues.normalYAt(0)).toBeCloseTo(1, 6);

    world.intents.push({
      tick: simTick(1),
      controller: controllerId(1),
      seq: seqNo(1),
      intent: { kind: "discrete", actionId: "slash_1", actionIds: ["slash_2", "slash_1"], pressed: true },
    });
    world.step();
    expect(world.actions.activeAction(actor)).toBe("slash_2");

    void world.addTag(actor, "marked");
    expect(world.tags.has(actor, "marked")).toBe(true);
    world.commands.removeTag(actor, "marked");
    world.step();
    expect(world.tags.has(actor, "marked")).toBe(false);

    // MUST-FIX #1: ActionPatch accepting spawn EffectOp with spreadRad!
    const spreadProf = compileProfile(
      [burst],
      [definePatch({ id: "sp", target: "burst", phase: 1, ops: [{ path: "effects", op: "set", value: [{ op: "spawn", prefabId: "bolt", count: 3, spreadRad: Math.PI / 2 }] }] })],
    );
    expect(spreadProf.action("burst").effects[0]).toEqual({ op: "spawn", prefabId: "bolt", count: 3, spreadRad: Math.PI / 2 });

    // MUST-FIX #2: SpawnOptions.values validation is atomic (leaves entityCount unchanged & rejects at commands.spawn enqueue)!
    const ByteC = Component.define("bc", { b: Col.u8 });
    const wAtom = makeWorld({ plugins: [Plugin.make({ id: "atom", components: [ByteC], prefabs: [definePrefab({ id: "u" })] })] });
    expect(() => wAtom.spawnPrefab("u", { values: { bc: { b: 999 } } })).toThrow(RangeError);
    expect(() => wAtom.spawnPrefab("u", { values: { ghost: { x: 1 } } })).toThrow(RangeError);
    expect(wAtom.entityCount).toBe(0);
    expect(() => { wAtom.commands.spawn("u", { values: { bc: { b: 999 } } }); }).toThrow(RangeError);
    wAtom.step(); // World is NOT poisoned!
    expect(wAtom.entityCount).toBe(0);

    const beforeCount = world.entityCount;
    world.actions.start(actor, "burst", world.clock.tick);
    world.step();
    expect(world.entityCount).toBe(beforeCount + 3);
    const yaws = [0, 1, 2].map((k) => world.read(Transform.fields.yaw).get(denseSlot(beforeCount + k)));
    expect(yaws[0]).toBeCloseTo(-Math.PI / 4, 6);
    expect(yaws[1]).toBeCloseTo(0, 6);
    expect(yaws[2]).toBeCloseTo(Math.PI / 4, 6);
  });

  test("#13 mid-tick throw poisons World so retried step() throws and phase 1 does not run again", () => {
    const phase1Runs = { value: 0 };
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "poison",
          systems: [
            System.define({
              id: "p1",
              phase: 1,
              owns: [],
              reads: [],
              run(): void {
                phase1Runs.value += 1;
              },
            }),
            System.define({
              id: "p2_boom",
              phase: 2,
              owns: [],
              reads: [],
              run(): void {
                throw new Error("phase2_boom");
              },
            }),
          ],
        }),
      ],
    });
    expect(() => { world.step(); }).toThrow("phase2_boom");
    expect(phase1Runs.value).toBe(1);
    expect(() => { world.step(); }).toThrow(RangeError);
    expect(phase1Runs.value).toBe(1);

    // Re-entrant step() inside a system is also rejected
    const outerWorld: { value: ReturnType<typeof makeWorld> | undefined } = { value: undefined };
    const reentrant = makeWorld({
      plugins: [
        Plugin.make({
          id: "reentrant",
          systems: [
            System.define({
              id: "call_step",
              phase: 1,
              owns: [],
              reads: [],
              run(): void {
                outerWorld.value?.step();
              },
            }),
          ],
        }),
      ],
    });
    outerWorld.value = reentrant;
    expect(() => { reentrant.step(); }).toThrow(RangeError);
  });

  test("P2: ungated action restarts itself, spawn offset rotates by yaw, upfront spawn pose & analog intent validation", () => {
    // 1. canStartAction = gate only (ungated action restarts itself)
    const repeatAct = defineAction({
      id: "repeat",
      duration: 6,
      windows: [{ key: "w", fromTick: 0, toTick: 4 }],
    });
    const wRep = makeWorld({ plugins: [Plugin.make({ id: "rep", actions: [repeatAct] })] });
    const actor = wRep.spawn();
    wRep.possess(controllerId(1), actor);
    wRep.intents.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: { kind: "discrete", actionId: "repeat", pressed: true } });
    wRep.step();
    const g1 = wRep.actions.activeGen(actor);
    wRep.intents.push({ tick: simTick(1), controller: controllerId(1), seq: seqNo(1), intent: { kind: "discrete", actionId: "repeat", pressed: true } });
    wRep.step();
    expect(wRep.actions.activeGen(actor)).toBeGreaterThan(g1);

    // 2. Spawn EffectOp rotates offset by source yaw (x = ox*cos + oz*sin, z = -ox*sin + oz*cos)
    const spark = definePrefab({ id: "spark" });
    const wRot = makeWorld({ plugins: [Plugin.make({ id: "rot", prefabs: [spark] })] });
    const src = wRot.spawn();
    const srcSlot = wRot.slotOf(src);
    const yaw = Math.PI / 3;
    if (srcSlot !== undefined) {
      wRot.write(Transform.fields.x).set(srcSlot, 10);
      wRot.write(Transform.fields.y).set(srcSlot, 2);
      wRot.write(Transform.fields.z).set(srcSlot, -5);
      wRot.write(Transform.fields.yaw).set(srcSlot, yaw);
    }
    const ox = 1.5;
    const oy = 0.5;
    const oz = 3.0;
    wRot.applyEffects(src, src, [{ op: "spawn", prefabId: "spark", offset: { x: ox, y: oy, z: oz } }]);
    wRot.step();
    expect(wRot.entityCount).toBe(2);
    const spawnedSlot = denseSlot(1);
    expect(wRot.read(Transform.fields.x).get(spawnedSlot)).toBeCloseTo(10 + ox * detCos(yaw) + oz * detSin(yaw), 10);
    expect(wRot.read(Transform.fields.y).get(spawnedSlot)).toBeCloseTo(2 + oy, 10);
    expect(wRot.read(Transform.fields.z).get(spawnedSlot)).toBeCloseTo(-5 - ox * detSin(yaw) + oz * detCos(yaw), 10);
    expect(wRot.read(Transform.fields.yaw).get(spawnedSlot)).toBeCloseTo(yaw, 10);

    // 3. Upfront spawn pose validation in CommandQueue.spawn and world.spawnPrefab (no leaked entity!)
    const beforeCount = wRot.entityCount;
    expect(() => { wRot.spawnPrefab("spark", { x: Number.NaN }); }).toThrow(RangeError);
    expect(() => { wRot.spawnPrefab("spark", { y: Number.POSITIVE_INFINITY }); }).toThrow(RangeError);
    expect(() => { wRot.spawnPrefab("spark", { z: Number.NEGATIVE_INFINITY }); }).toThrow(RangeError);
    expect(() => { wRot.spawnPrefab("spark", { yaw: Number.NaN }); }).toThrow(RangeError);
    // Test invalid owner id shape (0) without `as` via JSON.parse
    const badOwnerOpts: { owner: typeof src } = JSON.parse('{"owner":0}');
    expect(() => { wRot.spawnPrefab("spark", badOwnerOpts); }).toThrow(RangeError);
    expect(wRot.entityCount).toBe(beforeCount);

    expect(() => { wRot.commands.spawn("spark", { x: Number.NaN }); }).toThrow(RangeError);
    expect(() => { wRot.commands.spawn("spark", { yaw: Number.POSITIVE_INFINITY }); }).toThrow(RangeError);
    expect(() => { wRot.commands.spawn("spark", badOwnerOpts); }).toThrow(RangeError);
    expect(wRot.commands.count).toBe(0);

    // 4. IntentScheduler.push validates finite analog x/y/magnitude
    const sched = makeIntentScheduler();
    for (const bad of [
      lit({ kind: "analog", axisId: "move", x: Number.NaN, y: 0, magnitude: 1 }),
      lit({ kind: "analog", axisId: "move", x: 0, y: Number.POSITIVE_INFINITY, magnitude: 1 }),
      lit({ kind: "analog", axisId: "move", x: 0, y: 0, magnitude: Number.NEGATIVE_INFINITY }),
    ]) {
      expect(() => {
        sched.push({ tick: simTick(0), controller: controllerId(1), seq: seqNo(0), intent: bad });
      }).toThrow(RangeError);
    }
    expect(sched.size).toBe(0);

    // 5. Deleted API checks (CommandQueue.clear, IntentScheduler.clear, CueQueue.emitContacts)
    expect("clear" in wRot.commands).toBe(false);
    expect("clear" in wRot.intents).toBe(false);
    expect("emitContacts" in wRot.cues).toBe(false);
    expect("keyAt" in wRot.cues).toBe(true);
    expect("triggerAt" in wRot.cues).toBe(true);

    wRot.cues.emit({ binding: cueBinding("on_event", "k", "vfx.k"), source: src });
    expect("targets" in wRot.cues.read(0).payload).toBe(false);
  });

  test("TagLeasePool per-entity intrusive index & free-list reuse keeps revocation isolated and StateHash canonical", () => {
    const act = defineAction({
      id: "charge",
      duration: 5,
      grantTags: ["active"],
      windows: [{ key: "w", fromTick: 0, toTick: 3, grantTags: ["windowed"] }],
    });
    const build = (order: readonly [number, number]) => {
      const w = makeWorld({
        plugins: [
          Plugin.make({
            id: "lease_iso",
            tags: ["active", "windowed", "halted"],
            tagEdges: [["windowed", "active"]],
            interactionRules: [{ when: "halted", target: "active", kind: "cancels" }],
            actions: [act],
          }),
        ],
      });
      const e1 = w.spawn();
      const e2 = w.spawn();
      const pair = [e1, e2];
      const first = pair[order[0]];
      const second = pair[order[1]];
      if (first !== undefined) w.actions.start(first, "charge", simTick(0));
      if (second !== undefined) w.actions.start(second, "charge", simTick(0));
      w.step(); // both enter window (leases created in opposite order!)
      return { w, e1, e2 };
    };

    const runA = build([0, 1]);
    const runB = build([1, 0]);
    expect(runA.w.snapshot().stateHash).toBe(runB.w.snapshot().stateHash);

    // Cancelling e1 revokes ONLY e1's leases, leaves e2 untouched, and recycles slots cleanly
    runA.w.addTag(runA.e1, "halted", { ticks: 1 });
    expect(runA.w.actions.isActive(runA.e1)).toBe(false);
    expect(runA.w.tags.has(runA.e1, "active")).toBe(false);
    expect(runA.w.actions.isActive(runA.e2)).toBe(true);
    expect(runA.w.tags.has(runA.e2, "windowed")).toBe(true);

    // Re-acquiring on e1 after halted expires (added at tick 1 with ticks: 1 -> expires at tick 2) reuses freed slots cleanly
    runA.w.step(); // tick 1 -> 2 (halted still active during tick 1)
    expect(runA.w.tags.has(runA.e1, "halted")).toBe(true);
    runA.w.step(); // tick 2 -> 3 (expireDue(2) expires halted)
    expect(runA.w.tags.has(runA.e1, "halted")).toBe(false);
    runA.w.actions.start(runA.e1, "charge", runA.w.clock.tick);
    expect(runA.w.tags.has(runA.e1, "active")).toBe(true);
  });
});

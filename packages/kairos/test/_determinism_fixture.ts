// Shared Bun (JSC) + Node (V8) full-World determinism fixture for v0.4.0 (timed tags, path patches, 5-op effects, Prefab, CommandQueue, bufferTicks, 3D point).

import { controllerId, lit, seqNo, simTick } from "../src/protocol/ids.ts";
import { detAtan2, detCos, detSin } from "../src/protocol/math.ts";
import { phaseMask } from "../src/protocol/phase.ts";
import { compileProfile, defineAction, definePatch } from "../src/sim/actions.ts";
import { Col, Component, Transform } from "../src/sim/columns.ts";
import { Event } from "../src/sim/events.ts";
import { StateMachine } from "../src/sim/fsm.ts";
import { Plugin } from "../src/sim/plugin.ts";
import { definePrefab, part } from "../src/sim/prefab.ts";
import { System } from "../src/sim/system.ts";
import { makeWorld } from "../src/sim/world.ts";

const Orbit = Component.define("orbit", { speed: Col.f64, contacts: Col.u32, owner: Col.entity });
const PingEvent = Event.define("ping", { actor: Col.entity, count: Col.u32 });
const DroneFsm = StateMachine.define({
  id: "drone",
  states: lit(["patrol", "charge"]),
  phase: 3,
  transitions: [
    { from: "patrol", to: "charge", minTicks: 2, when: { all: ["held"] } },
    { from: "*", to: "patrol", minTicks: 1, when: { none: ["held"] } },
  ],
});
const ORBIT_QUERY = { all: [Transform, Orbit] };
const NEAR_SHAPE = lit({ shape: "sphere", radius: 2.5 });
const SPAWN_ALPHA_OPTS = lit({ x: -1.5, y: 0, z: 0.5, yaw: 0.25 });
const SPAWN_BETA_OPTS = lit({ x: 1.5, y: 0, z: -0.5, yaw: -0.25 });

const spawnBetaSystem = System.define({
  id: "spawn_beta",
  phase: 2,
  owns: [],
  reads: [],
  run(w): void {
    if (w.clock.tick === 12) w.commands.spawn("drone", SPAWN_BETA_OPTS);
  },
});

const spawnAlphaSystem = System.define({
  id: "spawn_alpha",
  phase: 2,
  owns: [],
  reads: [],
  run(w): void {
    if (w.clock.tick === 12) w.commands.spawn("drone", SPAWN_ALPHA_OPTS);
    if (w.clock.tick === 15 && w.entityCount > 0) {
      const q = w.query(ORBIT_QUERY);
      if (q.count > 0) {
        const ent = q.entityAt(0);
        if (!w.actions.isActive(ent)) w.actions.start(ent, "pulse", w.clock.tick);
      }
    }
  },
});

const orbitSystem = System.define({
  id: "orbit_step",
  phase: 1,
  owns: [Transform.fields.x, Transform.fields.z, Transform.fields.yaw, Orbit.fields.contacts, PingEvent],
  reads: [Transform.fields.y, Orbit.fields.speed],
  run(w): void {
    const xCol = w.write(Transform.fields.x);
    const zCol = w.write(Transform.fields.z);
    const yawCol = w.write(Transform.fields.yaw);
    const cCol = w.write(Orbit.fields.contacts);
    const spCol = w.read(Orbit.fields.speed);
    const rng = w.clock.stream("orbit");
    const p0 = phaseMask(0);
    const q = w.query(ORBIT_QUERY);
    for (let i = 0; i < q.count; i += 1) {
      const s = q.slotAt(i);
      const ent = q.entityAt(i);
      const yaw = yawCol.get(s) + spCol.get(s) * w.clock.fixedDt + rng.nextFloat() * 0.01;
      const nx = xCol.get(s) + detSin(yaw) * 0.25;
      const nz = zCol.get(s) + detCos(yaw) * 0.25;
      xCol.set(s, nx);
      zCol.set(s, nz);
      yawCol.set(s, detAtan2(nx, nz));
      const near = w.queryEntityContacts(ent, NEAR_SHAPE, p0);
      cCol.set(s, near.count);
      if (near.count > 0) w.emit(PingEvent, { actor: ent, count: near.count });
    }
  },
});

export function runSharedWorldHashes(ticks = 30): number[] {
  const pulse = defineAction({
    id: "pulse",
    duration: 6,
    gate: { none: ["locked", "halted"] },
    grantTags: ["active"],
    params: { radius: 2.0 },
    effects: [{ op: "tag", target: "source", tag: "locked", ticks: 8 }],
    windows: [
      {
        key: "w",
        fromTick: 1,
        toTick: 4,
        grantTags: ["windowed"],
        volume: { shape: "sphere", radius: 2.0 },
        limitPerTarget: 1,
        effects: [{ op: "add", target: "target", field: Orbit.fields.contacts, value: { base: 1, terms: [{ of: "source", stat: "rate", mul: 0 }] } }],
      },
    ],
  });

  const dronePrefab = definePrefab({
    id: "drone",
    components: [part(Orbit, { speed: 1.2 }), part(DroneFsm.component, { state: DroneFsm.state.patrol, ticks: 0 })],
    tags: ["moving", { tag: "fresh", ticks: 5 }],
    stats: { raw: 10, rate: 2.5 },
    phase: phaseMask(0),
    ownerField: Orbit.fields.owner,
  });

  const plugin = Plugin.make({
    id: "det.shared",
    tags: ["moving", "active", "windowed", "halted", "locked", "fresh", "boosted", "held"],
    tagEdges: [["windowed", "active"]],
    interactionRules: [{ when: "halted", target: "active", kind: "cancels" }],
    stats: [
      { name: "raw", base: 10 },
      { name: "rate", base: 2.5 },
    ],
    statEdges: [{ from: "raw", to: "rate" }],
    conversions: [{ from: "raw", to: "rate", ratio: 0.25 }],
    actions: [pulse],
    prefabs: [dronePrefab],
    events: [PingEvent],
    fsms: [DroneFsm],
    inputs: { holds: [{ action: "hold_ch", tag: "held" }] },
    cues: [
      { on: "on_window", key: "w", cueId: "vfx.win" },
      { on: "on_tag_enter", key: "locked", cueId: "vfx.lock" },
    ],
    components: [Orbit],
    systems: [orbitSystem, spawnBetaSystem, spawnAlphaSystem],
  });

  const w = makeWorld({ seed: 1337, fixedDt: 1 / 60, defaultBufferTicks: 3, plugins: [plugin] });
  const boosted = compileProfile(
    [pulse],
    [
      definePatch({
        id: "p1",
        target: "pulse",
        phase: 10,
        patch: (a) => ({
          ...a,
          duration: a.duration + 2,
          windows: a.windows.map((win) =>
            win.key === "w" && win.volume?.shape === "sphere"
              ? { ...win, volume: { ...win.volume, radius: win.volume.radius * 1.5 } }
              : win,
          ),
        }),
      }),
    ],
    {
      tags: ["boosted"],
      modifiers: [{ source: "p_passive", stat: "rate", kind: "inc", value: 0.2 }],
    },
    w.tagGraph,
  );

  for (let i = 0; i < 6; i += 1) {
    const e = w.spawnPrefab("drone", { x: i * 0.5, z: 0, yaw: 0 });
    const s = w.slotOf(e);
    if (s !== undefined) w.write(Orbit.fields.speed).set(s, 0.5 + i * 0.3);
    if (i % 2 === 0) w.setProfile(e, boosted);
    w.possess(controllerId(i + 1), e);
    w.intents.push({
      tick: simTick(i * 2),
      controller: controllerId(i + 1),
      seq: seqNo(0),
      bufferTicks: 4,
      intent: lit({ kind: "discrete", actions: ["pulse"], pressed: true, point: { x: i, y: 0, z: 2 } }),
    });
    w.intents.push({
      tick: simTick(i * 2 + 1),
      controller: controllerId(i + 1),
      seq: seqNo(1),
      intent: lit({ kind: "discrete", actions: ["hold_ch"], pressed: true }),
    });
    w.intents.push({
      tick: simTick(i * 2 + 6),
      controller: controllerId(i + 1),
      seq: seqNo(2),
      intent: lit({ kind: "discrete", actions: ["hold_ch"], pressed: false }),
    });
  }

  const hashes: number[] = [];
  for (let t = 0; t < ticks; t += 1) {
    w.step();
    hashes.push(w.snapshot().stateHash);
  }
  return hashes;
}

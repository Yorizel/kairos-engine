// Shared Bun (JSC) + Node (V8) full-World determinism fixture (returns per-tick StateHash array).

import { controllerId, lit, seqNo, simTick, socketId } from "../src/protocol/ids.ts";
import { detAtan2, detCos, detSin } from "../src/protocol/math.ts";
import { phaseMask } from "../src/protocol/phase.ts";
import { compileProfile, defineAction, definePatch, PATCH_PHASE_BASE } from "../src/sim/actions.ts";
import { Col, Component, Transform } from "../src/sim/columns.ts";
import { Plugin } from "../src/sim/plugin.ts";
import { System } from "../src/sim/system.ts";
import { makeWorld } from "../src/sim/world.ts";

const Orbit = Component.define("orbit", { speed: Col.f64, contacts: Col.u32 });
const ORBIT_QUERY = { all: [Transform, Orbit] };
const NEAR_SHAPE = lit({ shape: "sphere", radius: 2.5 });

const orbitSystem = System.define({
  id: "orbit_step",
  phase: 1,
  owns: [Transform.fields.x, Transform.fields.z, Transform.fields.yaw, Orbit.fields.contacts],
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
    }
  },
});

export function runSharedWorldHashes(ticks = 30): number[] {
  const pulse = defineAction({
    id: "pulse",
    duration: 6,
    lockTicks: 4,
    grantTags: ["active"],
    windows: [{ key: "w", fromTick: 1, toTick: 4, grantTags: ["windowed"], limitPerTarget: 1 }],
  });
  const plugin = Plugin.make({
    id: "det.shared",
    tags: ["moving", "active", "windowed", "halted"],
    tagEdges: [["windowed", "active"]],
    interactionRules: [{ when: "halted", target: "active", kind: "cancels" }],
    stats: [
      { name: "raw", base: 10 },
      { name: "rate", base: 2.5 },
    ],
    statEdges: [{ from: "raw", to: "rate" }],
    conversions: [{ from: "raw", to: "rate", ratio: 0.25 }],
    actions: [pulse],
    components: [Orbit],
    systems: [orbitSystem],
  });

  const w = makeWorld({ seed: 1337, fixedDt: 1 / 60, plugins: [plugin] });
  const boosted = compileProfile([pulse], [definePatch({ id: "p1", actionId: "pulse", phase: PATCH_PHASE_BASE, durationDelta: 2 })]);
  const p0 = phaseMask(0);

  for (let i = 0; i < 6; i += 1) {
    const e = w.spawn();
    w.attach(e, Orbit);
    const s = w.slotOf(e);
    if (s !== undefined) {
      w.write(Transform.fields.x).set(s, i * 0.5);
      w.write(Orbit.fields.speed).set(s, 0.5 + i * 0.3);
    }
    w.spatial.setPhase(e, p0);
    w.spatial.setSocket(e, socketId("tip"), { x: 0, y: 0, z: 1 });
    void w.addTag(e, "moving");
    w.stats.addModifier(e, { source: "m", stat: "rate", kind: "inc", value: 0.1 * i });
    if (i % 2 === 0) w.actions.setProfile(e, boosted);
    w.possess(controllerId(i + 1), e);
    w.intents.push({
      tick: simTick(i * 2),
      controller: controllerId(i + 1),
      seq: seqNo(0),
      intent: lit({ kind: "discrete", actionId: "pulse", pressed: true }),
    });
  }

  const hashes: number[] = [];
  for (let t = 0; t < ticks; t += 1) {
    w.step();
    hashes.push(w.snapshot().stateHash);
  }
  return hashes;
}

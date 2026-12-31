import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { makeInputRouter } from "kairos/client/input";
import { makeSoundRecorder, mixSoundTrackPcm, renderSoundPcm, type SoundDef } from "kairos/client/sound";
import { makeTilemap2d } from "kairos/client-2d/tilemap";
import { makeNetClient, type NetClient } from "kairos/net/client";
import { makeNetHost, type NetPeer, type NetSession } from "kairos/net/host";
import { serveLanRoom } from "kairos/net/lan";
import { controllerId, lit, seqNo, simTick, stateHash } from "kairos/protocol/ids";
import { PHASE_ALL, phaseMask } from "kairos/protocol/phase";
import type { WorldState } from "kairos/protocol/state";
import { compileProfile, defineAction } from "kairos/sim/actions";
import { Col, Component, Transform } from "kairos/sim/columns";
import { Event as KairosEvent } from "kairos/sim/events";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld, type World } from "kairos/sim/world";
import { BufferImageSource } from "pixi.js";
import { extractShotAudio } from "../src/cli/shot.ts";
import { renderAppHtml } from "../src/cli/web.ts";
import { decodeClientMessage, decodeHostMessage, encodeNetMessage } from "../src/net/_codec.ts";

function estimatePitchHz(pcm: Float32Array, sr: number, targetHz: number): number {
  const start = Math.floor(sr * 0.08);
  const len = Math.min(Math.floor(sr * 0.35), pcm.length - start);
  const mag = (f: number): number => {
    const w = (Math.PI * 2 * f) / sr;
    const acc = { re: 0, im: 0 };
    for (let i = 0; i < len; i += 1) {
      const win = 0.5 - 0.5 * Math.cos((Math.PI * 2 * i) / (len - 1));
      const x = (pcm[start + i] ?? 0) * win;
      acc.re += x * Math.cos(w * i);
      acc.im -= x * Math.sin(w * i);
    }
    return Math.hypot(acc.re, acc.im);
  };
  const best = { f: targetHz, m: -1 };
  for (let step = -40; step <= 40; step += 1) {
    const f = targetHz * Math.pow(2, (step * 0.25) / 1200);
    const m = mag(f);
    if (m > best.m) { best.m = m; best.f = f; }
  }
  return best.f;
}

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
const waitMs = (ms: number): Promise<void> => new Promise((ok) => { setTimeout(ok, ms); });
const pump = (rounds: number, fn: () => void): Promise<void> =>
  Array.from({ length: rounds }, (_, i) => i).reduce<Promise<void>>(
    (chain) => chain.then(() => waitMs(12)).then(fn),
    Promise.resolve(),
  );

function walkStaticImports(entryPath: string, visited = new Set<string>(), external = new Set<string>()): ReadonlySet<string> {
  const abs = resolve(entryPath);
  if (visited.has(abs)) return external;
  visited.add(abs);
  const src = readFileSync(abs, "utf8");
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (spec === undefined) continue;
    if (spec.startsWith(".")) {
      const target = resolve(dirname(abs), spec);
      if (target.endsWith(".ts")) walkStaticImports(target, visited, external);
    } else {
      external.add(spec);
    }
  }
  return external;
}

const MoveComp = Component.define("NetMove", { vx: Col.f64, vz: Col.f64, mag: Col.f64, energy: Col.f64 });
const PulseEv = KairosEvent.define("NetPulse", { amt: Col.f64 });

const baseSwing = defineAction({
  id: "swing",
  duration: 14,
  grantTags: ["busy"],
  windows: [{ key: "active", fromTick: 2, toTick: 9, grantTags: ["wind"] }],
  effects: [{ op: "tag", target: "source", tag: "hot", ticks: 20 }],
  statModifiers: [{ stat: "speed", kind: "inc", value: 0.25, source: "swing_mod" }],
});

const fastProfile = compileProfile(
  [baseSwing],
  [{ id: "halve", target: "swing", phase: 1, patch: (a) => ({ ...a, duration: 7, windows: a.windows.map((w) => ({ ...w, toTick: Math.min(w.toTick, 6) })) }) }],
  { tags: ["swift"], modifiers: [{ stat: "speed", kind: "flat", value: 2, source: "swift_p" }] },
);

const StepMoveSys = System.define({
  id: "net.move",
  phase: 10,
  owns: [Transform.fields.x, Transform.fields.z, MoveComp.fields.energy, PulseEv],
  reads: [MoveComp.fields.vx, MoveComp.fields.vz, MoveComp.fields.mag],
  run(v): void {
    const q = v.query({ all: [Transform, MoveComp] });
    const xs = v.write(Transform.fields.x);
    const zs = v.write(Transform.fields.z);
    const en = v.write(MoveComp.fields.energy);
    const vx = v.read(MoveComp.fields.vx);
    const vz = v.read(MoveComp.fields.vz);
    const rng = v.clock.stream("jitter");
    for (let i = 0; i < q.count; i += 1) {
      const sl = q.slotAt(i);
      const ent = q.entityAt(i);
      const spd = v.stats.get(ent, "speed");
      const n = (rng.nextFloat() - 0.5) * 0.01;
      xs.set(sl, xs.get(sl) + vx.get(sl) * spd * 0.05 + n);
      zs.set(sl, zs.get(sl) + vz.get(sl) * spd * 0.05);
      en.set(sl, en.get(sl) + (v.tags.has(ent, "guard") ? 0.5 : 0.1));
    }
    if (v.clock.tick % 5 === 0) v.emit(PulseEv, { amt: v.clock.tick });
  },
});

function makeTestPlugin() {
  return Plugin.make({
    id: "v15_coop",
    tags: ["busy", "wind", "hot", "guard", "swift", "stun"],
    interactionRules: [{ kind: "cancels", when: "stun", target: "busy" }],
    stats: [{ name: "speed", base: 4 }],
    actions: [baseSwing],
    profiles: [fastProfile],
    prefabs: [{ id: "actor", components: [{ component: MoveComp, values: { vx: 0, vz: 0, mag: 0, energy: 1 } }] }],
    inputs: {
      holds: [{ action: "hold_guard", tag: "guard" }],
      axes: [{ axisId: "move", x: MoveComp.fields.vx, y: MoveComp.fields.vz, magnitude: MoveComp.fields.mag }],
    },
    events: [PulseEv],
    components: [MoveComp],
    systems: [StepMoveSys],
  });
}

const testSession: NetSession = {
  join(world, ctrl): void {
    const ent = world.spawnPrefab("actor", { x: ctrl * 3, y: 0, z: 0 });
    world.possess(ctrl, ent);
  },
  leave(world, ctrl): void {
    const ent = world.intents.possession.entityOf(ctrl);
    if (ent !== 0 && world.isAlive(ent)) world.despawn(ent);
  },
};

function createCoopWorld(seed = 77): World {
  return makeWorld({ plugins: [makeTestPlugin()], seed, defaultBufferTicks: 4 });
}

function wireInMemoryPeer(host: ReturnType<typeof makeNetHost>, client: NetClient) {
  const toHost: string[] = [];
  const toClient: string[] = [];
  const closed = { value: false };
  const peer: NetPeer = {
    send: (d) => { if (!closed.value) toClient.push(d); },
    close(): void { closed.value = true; },
  };
  return {
    peer,
    toHost,
    toClient,
    flush(): void {
      for (const m of toHost.splice(0)) host.receive(peer, m);
      for (const m of toClient.splice(0)) client.receive(m);
    },
    sendFromClient: (d: string): void => { toHost.push(d); },
  };
}

describe("v0.15.0: world.save/restore, Codec Security, Deterministic NetHost/NetClient & Real LAN WebSocket", () => {
  test("Step 0/Isolation: kairos/protocol/state, protocol/net, and net/* have ZERO three or pixi.js imports", () => {
    const srcRoot = resolve(import.meta.dir, "../src");
    for (const rel of ["protocol/state.ts", "protocol/net.ts", "net/_codec.ts", "net/_apply.ts", "net/host.ts", "net/client.ts", "net/lan.ts"]) {
      const deps = walkStaticImports(join(srcRoot, rel));
      const leaked = Array.from(deps).filter((d) => d === "three" || d.startsWith("three/") || d === "pixi.js" || d.startsWith("pixi.js/"));
      expect(leaked).toEqual([]);
    }
  });

  test("Step 2 & 4 Gate: stale-lease StateHash fix + full JSON world.save()/world.restore() bit-identical from tick 120->180 (fresh & dirty worlds) + TagLease revocation", () => {
    // 1. Stale lease regression: two worlds differing only in a stale action lease MUST have DIFFERENT stateHashes!
    const wLeaseA = createCoopWorld(5);
    const wLeaseB = createCoopWorld(5);
    const eA = wLeaseA.spawnPrefab("actor");
    const eB = wLeaseB.spawnPrefab("actor");
    wLeaseA.tryStart(eA, "swing");
    wLeaseA.tags.clearBit(eA, wLeaseA.tagGraph.bitOf("busy")); // makes action's busy lease stale while action stays active!
    wLeaseB.tryStart(eB, "swing");
    expect(wLeaseA.snapshot().stateHash).not.toBe(wLeaseB.snapshot().stateHash);

    // 2. Full stress gate: run rich simulation (open window, swapped profile, timed tag, stat mods, RNG stream, buffered intent, hold, spatial phase, pending events) to tick 120,
    //    JSON round-trip world.save(), restore into BOTH a fresh world AND a dirty world, then step ALL 3 with identical inputs to tick 180 checking stateHash EVERY tick!
    const src = createCoopWorld(99);
    const c1 = controllerId(1);
    const c2 = controllerId(2);
    testSession.join(src, c1);
    testSession.join(src, c2);
    const ent1 = src.intents.possession.entityOf(c1);
    const ent2 = src.intents.possession.entityOf(c2);
    if (ent1 === 0 || ent2 === 0) throw new Error("missing entities");

    src.spatial.setPhase(ent1, phaseMask(3));
    const extLease = src.addTag(ent1, "hot", { ticks: 40 });
    expect(extLease?.revoked).toBe(false);

    const driveTick = (w: World, t: number): void => {
      if (t === 10) w.intents.push({ tick: simTick(t), controller: c1, seq: seqNo(t), intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 } });
      if (t === 20) w.intents.push({ tick: simTick(t), controller: c1, seq: seqNo(t), intent: { kind: "discrete", actions: lit(["hold_guard"]), pressed: true } });
      if (t === 115) w.intents.push({ tick: simTick(t), controller: c1, seq: seqNo(t), intent: { kind: "discrete", actions: lit(["swing"]), pressed: true }, bufferTicks: 6 });
      if (t === 116) w.setProfile(ent1, fastProfile); // active 14-tick swing now outlives swapped 7-tick fastProfile!
      if (t === 118) w.intents.push({ tick: simTick(t), controller: c1, seq: seqNo(t), intent: { kind: "discrete", actions: lit(["swing"]), pressed: true }, bufferTicks: 5 }); // buffered intent!
      if (t === 125) w.intents.push({ tick: simTick(t), controller: c2, seq: seqNo(t), intent: { kind: "discrete", actions: lit(["swing"]), pressed: true } });
      if (t === 140) w.intents.push({ tick: simTick(t), controller: c1, seq: seqNo(t), intent: { kind: "discrete", actions: lit(["hold_guard"]), pressed: false } });
      w.step();
    };

    for (let t = 0; t < 120; t += 1) driveTick(src, t);

    const wireJson = JSON.stringify(src.save());
    const parsedState: WorldState = JSON.parse(wireJson);

    // Restore into a FRESH world AND a DIRTY world (with extra entities, rolled RNG, modified stats/tags!)
    const fresh = createCoopWorld(1); // deliberately different initial seed!
    const dirty = createCoopWorld(42);
    for (let i = 0; i < 10; i += 1) dirty.spawnPrefab("actor", { x: i * 10, y: 0, z: i });
    dirty.clock.stream("jitter").nextFloat();
    dirty.step();
    dirty.step();

    fresh.restore(parsedState);
    dirty.restore(parsedState);
    expect(fresh.snapshot().stateHash).toBe(src.snapshot().stateHash);
    expect(dirty.snapshot().stateHash).toBe(src.snapshot().stateHash);

    // External TagLease created before restore MUST become revoked on restore!
    src.restore(parsedState);
    expect(extLease?.revoked).toBe(true);

    // Compare StateHash at EVERY SINGLE TICK from 120 -> 180!
    for (let t = 120; t < 180; t += 1) {
      driveTick(src, t);
      driveTick(fresh, t);
      driveTick(dirty, t);
      const h = src.snapshot().stateHash;
      expect(fresh.snapshot().stateHash).toBe(h);
      expect(dirty.snapshot().stateHash).toBe(h);
    }
  });

  test("Step 5 Codec security: rejects malformed JSON, oversized >16KB, 1e999/NaN, and normalizes -0 to +0", () => {
    expect(() => decodeClientMessage("{bad")).toThrow(RangeError);
    expect(() => decodeClientMessage("x".repeat(20_000))).toThrow(RangeError);
    expect(() => decodeClientMessage('{"t":"intent","intent":{"kind":"analog","axisId":"m","x":1e999,"y":0,"magnitude":1}}')).toThrow();
    expect(() => decodeHostMessage("{bad")).toThrow(RangeError);

    const negZeroRaw = encodeNetMessage({ t: "intent", intent: { kind: "analog", axisId: "move", x: -0, y: -0, magnitude: 0 } });
    const dec = decodeClientMessage(negZeroRaw);
    expect(dec.t).toBe("intent");
    if (dec.t === "intent" && dec.intent.kind === "analog") {
      expect(Object.is(dec.intent.x, 0)).toBe(true);
      expect(Object.is(dec.intent.y, 0)).toBe(true);
    }
  });

  test("Step 6 In-Memory 3-Peer NetHost/NetClient: mid-action drop-in, leave-while-holding + simultaneous join on same tick, forced desync -> automatic resync", () => {
    const hostWorld = createCoopWorld(33);
    const host = makeNetHost({ world: hostWorld, session: testSession, build: "v15", hashEvery: 5 });

    const w1 = createCoopWorld(33);
    const w2 = createCoopWorld(33);
    const w3 = createCoopWorld(33);

    const link1: { send: (d: string) => void } = { send(): void {} };
    const link2: { send: (d: string) => void } = { send(): void {} };
    const link3: { send: (d: string) => void } = { send(): void {} };

    const cl1 = makeNetClient({ world: w1, session: testSession, build: "v15", send: (d) => { link1.send(d); } });
    const cl2 = makeNetClient({ world: w2, session: testSession, build: "v15", send: (d) => { link2.send(d); } });
    const cl3 = makeNetClient({ world: w3, session: testSession, build: "v15", send: (d) => { link3.send(d); } });

    const p1 = wireInMemoryPeer(host, cl1); link1.send = p1.sendFromClient;
    const p2 = wireInMemoryPeer(host, cl2); link2.send = p2.sendFromClient;
    const p3 = wireInMemoryPeer(host, cl3); link3.send = p3.sendFromClient;

    // Peer 1 & Peer 2 join at tick 0
    cl1.open(); cl2.open();
    p1.flush(); p2.flush();
    host.step();
    p1.flush(); p2.flush();
    cl1.advance(); cl2.advance();
    expect(cl1.status).toBe("ready");
    expect(cl2.status).toBe("ready");

    // Peer 1 starts holding guard & swinging; run 15 ticks
    cl1.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: true });
    cl1.submit({ kind: "discrete", actions: lit(["swing"]), pressed: true });
    for (let i = 0; i < 15; i += 1) {
      p1.flush(); p2.flush();
      host.step();
      p1.flush(); p2.flush();
      cl1.advance(); cl2.advance();
    }
    expect(w1.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);
    expect(w2.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);

    // CRITICAL RACE TEST: Peer 1 disconnects while holding guard IN THE EXACT SAME TICK that Peer 3 drops in mid-match!
    host.disconnect(p1.peer);
    cl3.open();
    p3.flush();
    for (let i = 0; i < 10; i += 1) {
      p2.flush(); p3.flush();
      host.step();
      p2.flush(); p3.flush();
      cl2.advance(); cl3.advance();
    }
    expect(cl3.status).toBe("ready");
    expect(hostWorld.intents.possession.entityOf(cl1.controller === 0 ? controllerId(1) : cl1.controller)).toBe(0);
    expect(w2.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);
    expect(w3.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);

    // FORCED DESYNC RECOVERY TEST: corrupt Client 2's Transform.x -> hash mismatch triggers automatic resync -> recovers exact StateHash!
    const e2 = w2.intents.possession.entityOf(cl2.controller === 0 ? controllerId(2) : cl2.controller);
    const s2 = e2 !== 0 ? w2.slotOf(e2) : undefined;
    if (s2 !== undefined) w2.write(Transform.fields.x).set(s2, 9999);
    expect(w2.snapshot().stateHash).not.toBe(hostWorld.snapshot().stateHash);

    for (let i = 0; i < 12; i += 1) {
      p2.flush(); p3.flush();
      host.step();
      p2.flush(); p3.flush();
      cl2.advance(); cl3.advance();
    }
    expect(cl2.desyncs).toBeGreaterThanOrEqual(1);
    expect(cl2.resyncs).toBeGreaterThanOrEqual(1);
    expect(cl2.status).toBe("ready");
    expect(w2.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);
    expect(w3.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);
    host.closeAll();
  });

  test("Step 7 Real localhost WebSocket LAN (serveLanRoom on port 0): 2 clients + mid-match drop-in Client 3 converge to bit-identical StateHash + clean disconnect", async () => {
    const hostWorld = createCoopWorld(123);
    const host = makeNetHost({ world: hostWorld, session: testSession, build: "lan-1", hashEvery: 5 });
    const lan = serveLanRoom({ host, hostname: "127.0.0.1", port: 0, fixedDtSec: 1 / 120 });

    const connectWs = (world: World): Promise<{ readonly client: NetClient; readonly ws: WebSocket }> =>
      new Promise((ok, fail) => {
        const ws = new WebSocket(lan.url);
        const client = makeNetClient({ world, session: testSession, build: "lan-1", send: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); } });
        ws.addEventListener("open", () => { client.open(); ok({ client, ws }); }, { once: true });
        ws.addEventListener("message", (ev) => { if (typeof ev.data === "string") client.receive(ev.data); });
        ws.addEventListener("error", () => { fail(new Error("WebSocket error")); }, { once: true });
      });

    const wA = createCoopWorld(123);
    const wB = createCoopWorld(123);
    const wC = createCoopWorld(123);

    try {
      const a = await connectWs(wA);
      const b = await connectWs(wB);
      await pump(12, () => { a.client.advance(); b.client.advance(); });
      expect(a.client.status).toBe("ready");
      expect(b.client.status).toBe("ready");
      a.client.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: true });
      b.client.submit({ kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 });

      await pump(10, () => { a.client.advance(); b.client.advance(); });

      // Client C drops in mid-match over real localhost WebSocket!
      const c = await connectWs(wC);
      await pump(15, () => { a.client.advance(); b.client.advance(); c.client.advance(); });
      expect(c.client.status).toBe("ready");

      // Disconnect Client A cleanly while holding guard, let B & C settle, then stop LAN server and compare!
      a.ws.close();
      await pump(10, () => { b.client.advance(); c.client.advance(); });
      lan.stop();
      await waitMs(30);
      while (b.client.advance() > 0) { /* drain remaining queued bundles */ }
      while (c.client.advance() > 0) { /* drain remaining queued bundles */ }

      expect(wB.clock.tick).toBe(hostWorld.clock.tick);
      expect(wC.clock.tick).toBe(hostWorld.clock.tick);
      expect(wB.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);
      expect(wC.snapshot().stateHash).toBe(hostWorld.snapshot().stateHash);
      expect(wB.intents.possession.entityOf(a.client.controller === 0 ? controllerId(1) : a.client.controller)).toBe(0);
      expect(b.client.desyncs).toBe(0);
      expect(c.client.desyncs).toBe(0);
      b.ws.close();
      c.ws.close();
    } finally {
      lan.stop();
    }
  });

  test("v0.15.0 adversarial regressions (#1..#6 + SHOULD-FIXes): FIFO burst/flood safety, poisoned World recovery via restore, strict nested WorldState Schema, host.idle & DO wake-up zero ghosts, runtime stats.addConversion save/restore, fixedDt mismatch & axis bounds", () => {
    // #1 & #2: 3 peers sending 200 release+press intents each NEVER exceeds IntentScheduler 512 cap, AND strict FIFO preserves press -> release order (no stuck button!)
    const hw = createCoopWorld(50);
    const host = makeNetHost({ world: hw, session: testSession, build: "b", maxPeers: 20, hashEvery: 5 });
    const peers = Array.from({ length: 3 }, () => {
      const cw = createCoopWorld(50);
      const out: { send: (d: string) => void } = { send(): void {} };
      const cl = makeNetClient({ world: cw, session: testSession, build: "b", send: (d) => { out.send(d); } });
      const lk = wireInMemoryPeer(host, cl);
      out.send = lk.sendFromClient;
      cl.open();
      lk.flush();
      return { cw, cl, lk };
    });
    host.step();
    for (const p of peers) { p.lk.flush(); p.cl.advance(); }

    // Burst 40 analog intents + press hold_guard + release hold_guard on Peer 0, AND 200 releases on Peers 1 & 2!
    for (let i = 0; i < 40; i += 1) peers[0]?.cl.submit({ kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 });
    peers[0]?.cl.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: true });
    peers[0]?.cl.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: false });
    for (let i = 0; i < 200; i += 1) {
      peers[1]?.cl.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: false });
      peers[2]?.cl.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: false });
    }
    for (const p of peers) p.lk.flush();
    for (let t = 0; t < 10; t += 1) {
      host.step();
      for (const p of peers) { p.lk.flush(); p.cl.advance(); }
    }
    expect(host.peerCount).toBe(3); // #1: zero crash/kick!
    const ent0 = hw.intents.possession.entityOf(controllerId(1));
    expect(ent0 !== 0 && hw.tags.has(ent0, "guard")).toBe(false); // #2: FIFO preserved press -> release (NOT stuck down!)
    host.closeAll();

    // #3: World poisoned by a throw inside step() refuses step()/save(), AND a NetClient that throws inside step() auto-resyncs & heals via welcome restore!
    const bomb = { armed: false };
    const BombSys = System.define({
      id: "v15.bomb",
      phase: 5,
      owns: [],
      reads: [],
      run(): void { if (bomb.armed) throw new Error("boom"); },
    });
    const bombPlugin = Plugin.make({ id: "b", systems: [BombSys] });
    const wb = makeWorld({ plugins: [bombPlugin], seed: 7 });
    const goodState = wb.save();
    bomb.armed = true;
    expect(() => { wb.step(); }).toThrow("boom");
    expect(() => { wb.step(); }).toThrow(/poisoned|unhandled step error/u);
    expect(() => wb.save()).toThrow(/poisoned/u);
    bomb.armed = false;
    wb.restore(goodState); // heals poisoned World!
    wb.step();
    expect(wb.clock.tick).toBe(simTick(1));

    // End-to-end NetClient auto-resync after a client-only step() throw!
    const hostBombW = makeWorld({ plugins: [bombPlugin], seed: 7 });
    const clientBombW = makeWorld({ plugins: [bombPlugin], seed: 7 });
    const noopSess: NetSession = { join(): void {}, leave(): void {} };
    const hostBomb = makeNetHost({ world: hostBombW, session: noopSess, build: "bm", hashEvery: 5 });
    const linkBomb: { send: (d: string) => void } = { send(): void {} };
    const clBomb = makeNetClient({ world: clientBombW, session: noopSess, build: "bm", send: (d) => { linkBomb.send(d); } });
    const pBomb = wireInMemoryPeer(hostBomb, clBomb); linkBomb.send = pBomb.sendFromClient;
    clBomb.open(); pBomb.flush();
    hostBomb.step(); pBomb.flush(); clBomb.advance();
    expect(clBomb.status).toBe("ready");
    hostBomb.step(); pBomb.flush();
    bomb.armed = true; // client throws on step(), poisons clientBombW, triggers resync!
    clBomb.advance();
    bomb.armed = false;
    expect(clBomb.status).toBe("resyncing");
    expect(clBomb.resyncs).toBe(1);
    expect(clBomb.lastError).toBeInstanceOf(Error);
    for (let i = 0; i < 6; i += 1) { pBomb.flush(); hostBomb.step(); pBomb.flush(); clBomb.advance(); }
    expect(clBomb.status).toBe("ready");
    expect(clBomb.lastError).toBeUndefined();
    expect(clientBombW.clock.tick).toBe(hostBombW.clock.tick);
    expect(clientBombW.snapshot().stateHash).toBe(hostBombW.snapshot().stateHash);
    hostBomb.closeAll();

    // #4: Corrupt nested WorldState (stats: [null]) is rejected by Schema BEFORE touching world.restore() + TagLease revoked even on failed restore!
    expect(() => decodeHostMessage(JSON.stringify({ t: "welcome", controller: 1, state: { ...goodState, stats: [null] } }))).toThrow();
    const wFail = createCoopWorld(9);
    const ef = wFail.spawnPrefab("actor");
    const leaseF = wFail.addTag(ef, "hot");
    expect(leaseF?.revoked).toBe(false);
    const badHashState: WorldState = { ...wFail.save(), hash: stateHash((wFail.snapshot().stateHash ^ 1) >>> 0) };
    expect(() => { wFail.restore(badHashState); }).toThrow(/hash verification failed/u);
    expect(leaseF?.revoked).toBe(true); // epoch bumped BEFORE mutation!

    // #5: host.idle stays false until pending leaves drain (zero ghost entities on DO hibernation/wake-up & no controller ID reuse!)
    const hDo = createCoopWorld(21);
    const hostDo = makeNetHost({ world: hDo, session: testSession, build: "do" });
    const cDo = createCoopWorld(21);
    const linkDo: { send: (d: string) => void } = { send(): void {} };
    const clDo = makeNetClient({ world: cDo, session: testSession, build: "do", send: (d) => { linkDo.send(d); } });
    const pDo = wireInMemoryPeer(hostDo, clDo); linkDo.send = pDo.sendFromClient;
    clDo.open(); pDo.flush();
    hostDo.step();
    expect(hostDo.idle).toBe(false);
    hostDo.disconnect(pDo.peer);
    expect(hostDo.peerCount).toBe(0);
    expect(hostDo.idle).toBe(false); // pending leave NOT drained yet!
    hostDo.step();
    expect(hostDo.idle).toBe(true); // now safe to save for DO hibernation!
    expect(hDo.entityCount).toBe(0); // zero ghost entities!

    // Waking a fresh NetHost over a saved world that still had a possessed controller drains it cleanly & advances nextCtrl past it!
    const hWake = createCoopWorld(21);
    testSession.join(hWake, controllerId(4));
    const wakeHost = makeNetHost({ world: hWake, session: testSession, build: "do" });
    expect(wakeHost.idle).toBe(false);
    wakeHost.step();
    expect(hWake.entityCount).toBe(0); // orphan cleaned!
    const cNew = createCoopWorld(21);
    const linkNew: { send: (d: string) => void } = { send(): void {} };
    const clNew = makeNetClient({ world: cNew, session: testSession, build: "do", send: (d) => { linkNew.send(d); } });
    const pNew = wireInMemoryPeer(wakeHost, clNew); linkNew.send = pNew.sendFromClient;
    clNew.open(); pNew.flush();
    wakeHost.step(); pNew.flush(); clNew.advance();
    expect(clNew.controller).toBe(controllerId(5)); // strictly > 4 (never reused!)

    // #6: Runtime stats.addConversion() survives world.save() / world.restore() with bit-identical StateHash!
    const wConvA = makeWorld({
      plugins: [Plugin.make({ id: "cv", stats: [{ name: "a", base: 10 }, { name: "b", base: 0 }], statEdges: [{ from: "a", to: "b" }] })],
    });
    const ec = wConvA.spawn();
    wConvA.stats.addConversion({ from: "a", to: "b", ratio: 0.5, source: "runtime_conv" });
    expect(wConvA.stats.get(ec, "b")).toBeCloseTo(5, 5);
    const convSnap: WorldState = JSON.parse(JSON.stringify(wConvA.save()));
    const wConvB = makeWorld({
      plugins: [Plugin.make({ id: "cv", stats: [{ name: "a", base: 10 }, { name: "b", base: 0 }], statEdges: [{ from: "a", to: "b" }] })],
    });
    wConvB.restore(convSnap);
    expect(wConvB.stats.get(ec, "b")).toBeCloseTo(5, 5);
    expect(wConvB.snapshot().stateHash).toBe(wConvA.snapshot().stateHash);

    // SHOULD-FIXes: fixedDt mismatch rejected at hello + analog axis x=999 rejected by codec!
    const w20 = makeWorld({ plugins: [makeTestPlugin()], fixedDt: 1 / 20 });
    const h20 = makeNetHost({ world: w20, session: testSession, build: "dt" });
    const closeReason = { code: 0 };
    const badDtPeer: NetPeer = { send(): void {}, close(code): void { closeReason.code = code ?? 0; } };
    h20.receive(badDtPeer, encodeNetMessage({ t: "hello", v: 1, build: "dt", fingerprint: w20.fingerprint, fixedDt: 1 / 60 }));
    expect(closeReason.code).toBe(4001);
    expect(() => decodeClientMessage(JSON.stringify({ t: "intent", intent: { kind: "analog", axisId: "move", x: 999, y: 0, magnitude: 1 } }))).toThrow();

    // Signed PhaseMask regression (`PHASE_ALL & ~phaseMask(3)` -> -9, `phaseMask(31) | phaseMask(1)` -> -2147483646) through encode -> decodeHostMessage -> restore!
    const wMaskSrc = createCoopWorld(64);
    const em1 = wMaskSrc.spawnPrefab("actor");
    const em2 = wMaskSrc.spawnPrefab("actor");
    wMaskSrc.spatial.setPhase(em1, PHASE_ALL & ~phaseMask(3));
    wMaskSrc.spatial.setPhase(em2, phaseMask(31) | phaseMask(1));
    const welcomeWire = encodeNetMessage({ t: "welcome", controller: controllerId(1), state: wMaskSrc.save() });
    const decodedWelcome = decodeHostMessage(welcomeWire);
    expect(decodedWelcome.t).toBe("welcome");
    const wMaskDst = createCoopWorld(1);
    if (decodedWelcome.t === "welcome") wMaskDst.restore(decodedWelcome.state);
    expect(wMaskDst.spatial.phaseOf(em1)).toBe((PHASE_ALL & ~phaseMask(3)) >>> 0);
    expect(wMaskDst.spatial.phaseOf(em2)).toBe((phaseMask(31) | phaseMask(1)) >>> 0);
    expect(wMaskDst.snapshot().stateHash).toBe(wMaskSrc.snapshot().stateHash);
  });

  test("v0.15.1 surgical fixes: #1 web shell #app CSS, #2 karplus <1 cent tuning & modal non-clipping & biquad fast-path, #3 SoundBank<->shot 1:1 parity, #4 DiscreteBinding.value, #5 serveLanRoom >16KB payload, #6 tilemap zero BindGroup warning & preview2d renderer", async () => {
    // #1: cli/web.ts default HTML shell keeps #app fixed/transparent/pointer-events:none AND isolates body with body>canvas at z-index:-1 so canvas NEVER covers #app HUD!
    const html = renderAppHtml({ title: "Test", entry: "src/main.ts", outDir: "dist", lang: "en", port: 5173 });
    expect(html).not.toContain("html,body,#app{");
    expect(html).toContain("body{isolation:isolate;}");
    expect(html).toContain(":where(#app){position:fixed;inset:0;");
    expect(html).toContain("background:transparent;pointer-events:none;");
    expect(html).toContain(":where(#app>*){pointer-events:auto;}");
    expect(html).toContain(":where(body>canvas){position:fixed;inset:0;z-index:-1;}");

    // #2a: Karplus-Strong fractional all-pass tuning < 1 cent at BOTH 24 kHz and 44.1 kHz!
    for (const sr of [24_000, 44_100]) {
      for (const freq of [220, 440, 659.255, 880]) {
        const pcm = renderSoundPcm(
          { layers: [{ karplus: { freq, damping: 0.05, brightness: 0.9 }, duration: 0.5, rise: 0, decay: 0, sustain: 1, release: 0, gain: 1 }] },
          sr,
          7,
        );
        const measured = estimatePitchHz(pcm, sr, freq);
        const cents = Math.abs(1200 * Math.log2(measured / freq));
        expect(cents).toBeLessThan(1.0);
      }
    }

    // #2b: Modal exciteNoise stays scale-invariant across mode amp scales & never clips 1.0! + #2c: Biquad constant-cutoff matches cutTo===cutFrom bit-identically!
    const modalBig = renderSoundPcm(
      {
        layers: [{
          modal: { modes: [{ freq: 440, amp: 1, decaySec: 0.2 }, { freq: 880, amp: 0.8, decaySec: 0.15 }], exciteNoise: 2.5 },
          duration: 0.15, rise: 0, decay: 0, sustain: 1, release: 0, gain: 1,
        }],
      },
      24_000,
      3,
    );
    const modalScaled = renderSoundPcm(
      {
        layers: [{
          modal: { modes: [{ freq: 440, amp: 0.05, decaySec: 0.2 }, { freq: 880, amp: 0.04, decaySec: 0.15 }], exciteNoise: 2.5 },
          duration: 0.15, rise: 0, decay: 0, sustain: 1, release: 0, gain: 1,
        }],
      },
      24_000,
      3,
    );
    const modalPeak = modalBig.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(modalPeak).toBeGreaterThan(0.1);
    expect(modalPeak).toBeLessThanOrEqual(1.0);
    expect(Array.from(modalBig)).toEqual(Array.from(modalScaled)); // scale-invariant!

    const bqA = renderSoundPcm({ layers: [{ osc: { wave: "sawtooth", freqFrom: 220 }, filter: { type: "lowpass", cutFrom: 900, q: 1.5 }, duration: 0.08 }] }, 22_050, 9);
    const bqB = renderSoundPcm({ layers: [{ osc: { wave: "sawtooth", freqFrom: 220 }, filter: { type: "lowpass", cutFrom: 900, cutTo: 900, q: 1.5 }, duration: 0.08 }] }, 22_050, 9);
    expect(Array.from(bqA)).toEqual(Array.from(bqB));

    // #3: 1:1 parity SoundBank <-> kairos shot (buses, masterGain, reverbTimeSec, seed + deterministic pitchJitter/gainJitter in mixSoundTrackPcm)
    const defs: Readonly<Record<string, SoundDef>> = {
      pluck: {
        bus: "sfx",
        minGapSec: 0.05,
        pitchJitter: 0.15,
        gainJitter: 0.25,
        reverbSend: 0.4,
        layers: [{ osc: { wave: "sine", freqFrom: 440 }, duration: 0.08, rise: 0, sustain: 1, release: 0, gain: 0.5 }],
      },
      pure: {
        pitchJitter: 0,
        gainJitter: 0,
        layers: [{ osc: { wave: "sine", freqFrom: 330 }, duration: 0.08, rise: 0, sustain: 1, release: 0, gain: 0.5 }],
      },
    };
    const rec = makeSoundRecorder(defs, {
      buses: { sfx: { gain: 0.5, hpfHz: 100 }, master: { gain: 0.8 } },
      masterGain: 0.75,
      reverbTimeSec: 0.9,
      seed: 42,
    });
    rec.play("pluck", { gain: 0.9 });
    rec.play("pluck", { gain: 0.9 }); // dropped by minGapSec (matches live SoundBank!)
    rec.advance(0.06);
    rec.play("pluck", { gain: 0.9 }); // allowed after 0.06 >= 0.05!
    rec.advance(0.09);
    const track = rec.toTrack(22_050);
    expect(track.events.length).toBe(2);
    expect(track.buses?.sfx?.gain).toBe(0.5);
    expect(track.buses?.sfx?.hpfHz).toBe(100);
    expect(track.masterGain).toBe(0.75);
    expect(track.reverbTimeSec).toBe(0.9);
    expect(track.seed).toBe(42);

    const extracted = extractShotAudio({ audio: track });
    expect(extracted?.buses?.sfx?.gain).toBe(0.5);
    expect(extracted?.masterGain).toBe(0.75);
    expect(extracted?.reverbTimeSec).toBe(0.9);
    expect(extracted?.seed).toBe(42);

    const mixSeed1A = mixSoundTrackPcm(defs, [{ id: "pluck", atSec: 0 }], 0.12, { sampleRate: 22_050, seed: 11, masterGain: 0.8 });
    const mixSeed1B = mixSoundTrackPcm(defs, [{ id: "pluck", atSec: 0 }], 0.12, { sampleRate: 22_050, seed: 11, masterGain: 0.8 });
    const mixSeed2 = mixSoundTrackPcm(defs, [{ id: "pluck", atSec: 0 }], 0.12, { sampleRate: 22_050, seed: 99, masterGain: 0.8 });
    const mixQuiet = mixSoundTrackPcm(defs, [{ id: "pure", atSec: 0 }], 0.1, { sampleRate: 22_050, seed: 5, masterGain: 0.25 });
    const mixLoud = mixSoundTrackPcm(defs, [{ id: "pure", atSec: 0 }], 0.1, { sampleRate: 22_050, seed: 5, masterGain: 0.75 });
    const mixDefault = mixSoundTrackPcm(defs, [{ id: "pure", atSec: 0 }], 0.1, { sampleRate: 22_050, seed: 5 });
    const mix85 = mixSoundTrackPcm(defs, [{ id: "pure", atSec: 0 }], 0.1, { sampleRate: 22_050, seed: 5, masterGain: 0.85 });
    expect(Array.from(mixDefault.left)).toEqual(Array.from(mix85.left)); // default masterGain === 0.85 matches live SoundBank!
    expect(Array.from(mixSeed1A.left)).toEqual(Array.from(mixSeed1B.left)); // deterministic!
    expect(Array.from(mixSeed1A.left)).not.toEqual(Array.from(mixSeed2.left)); // jitter applied!
    const peakQ = mixQuiet.left.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const peakL = mixLoud.left.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peakL / Math.max(1e-6, peakQ)).toBeCloseTo(3, 1); // masterGain scales cleanly!

    // #4: DiscreteBinding & GamepadButtonBinding carry optional `value` payload without manual keydown handlers!
    const router = makeInputRouter({
      controller: controllerId(1),
      discrete: [{ code: "Digit3", actions: ["pick_card"], value: 2, bufferTicks: 4 }],
      gamepad: { index: 0, buttons: [{ button: 0, actions: ["pick_card"], value: 7 }] },
    });
    router.setKey("Digit3", true, simTick(5));
    router.setKey("Digit3", false, simTick(6));
    router.pollGamepad(simTick(7), { axes: [], buttons: [{ pressed: true }] });
    const drained: Array<{ readonly pressed: boolean; readonly value?: number }> = [];
    router.drain((env) => {
      if (env.intent.kind === "discrete") drained.push({ pressed: env.intent.pressed, ...(env.intent.value === undefined ? {} : { value: env.intent.value }) });
    });
    expect(drained).toEqual([
      { pressed: true, value: 2 },
      { pressed: false, value: 2 },
      { pressed: true, value: 7 },
    ]);

    // #5: serveLanRoom default maxPayloadLength (1 MB) handles large (> 24 KB) welcome snapshots cleanly over real localhost WS & rejects NaN/Infinity!
    const bigHostWorld = createCoopWorld(77);
    for (let i = 0; i < 450; i += 1) bigHostWorld.spawnPrefab("actor", { x: i + 0.123456, y: 0, z: i * 0.5 + 0.654321 });
    expect(JSON.stringify(bigHostWorld.save()).length).toBeGreaterThan(24_000);
    const bigHost = makeNetHost({ world: bigHostWorld, session: testSession, build: "big-1", hashEvery: 4 });
    expect(() => serveLanRoom({ host: bigHost, port: 0, maxPayloadLength: Number.NaN })).toThrow(RangeError);
    expect(() => serveLanRoom({ host: bigHost, port: 0, maxPayloadLength: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    const bigLan = serveLanRoom({ host: bigHost, hostname: "127.0.0.1", port: 0, fixedDtSec: 1 / 120 });
    const bigClientWorld = createCoopWorld(1);
    try {
      const conn = await new Promise<{ readonly client: NetClient; readonly ws: WebSocket }>((ok, fail) => {
        const ws = new WebSocket(bigLan.url);
        const client = makeNetClient({ world: bigClientWorld, session: testSession, build: "big-1", send: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); } });
        ws.addEventListener("open", () => { client.open(); ok({ client, ws }); }, { once: true });
        ws.addEventListener("message", (ev) => { if (typeof ev.data === "string") client.receive(ev.data); });
        ws.addEventListener("error", () => { fail(new Error("WebSocket error")); }, { once: true });
      });
      await pump(10, () => { conn.client.advance(); });
      expect(conn.client.status).toBe("ready");
      bigLan.stop();
      await waitMs(25);
      while (conn.client.advance() > 0) { /* drain */ }
      expect(bigClientWorld.snapshot().stateHash).toBe(bigHostWorld.snapshot().stateHash);
      conn.ws.close();
    } finally {
      bigLan.stop();
    }

    // #6: tilemap.dispose() & atlas-first / view-first teardown detach shader BindGroup BEFORE TextureSource emits "change" (0 BindGroup warnings!) + preview.ts passes kr.renderer!
    const fakeGpuRenderer = { name: "webgpu" };
    // Order A: normal dispose then atlas.destroy
    const a1 = new BufferImageSource({ resource: new Uint8Array(16 * 16 * 4).fill(255), width: 16, height: 16, format: "rgba8unorm" });
    const t1 = makeTilemap2d({ cols: 2, rows: 2, tileSize: 16, atlas: a1, tiles: new Uint16Array([1, 1, 1, 1]) });
    t1.attach(fakeGpuRenderer);
    expect(a1.listeners("change").length).toBeGreaterThan(0);
    t1.dispose();
    expect(a1.listeners("change").length).toBe(0);
    a1.destroy();

    // Order B: atlas destroyed BEFORE tm.dispose -> "destroy" detaches shader BEFORE "change" fires!
    const a2 = new BufferImageSource({ resource: new Uint8Array(16 * 16 * 4).fill(255), width: 16, height: 16, format: "rgba8unorm" });
    const t2 = makeTilemap2d({ cols: 2, rows: 2, tileSize: 16, atlas: a2, tiles: new Uint16Array([1, 1, 1, 1]) });
    t2.attach(fakeGpuRenderer);
    a2.destroy();
    expect(a2.listeners("change").length).toBe(0);
    t2.dispose();

    // Order C: view destroyed by parent Container BEFORE tm.dispose (the exact order in preview/stage teardown!)
    const a3 = new BufferImageSource({ resource: new Uint8Array(16 * 16 * 4).fill(255), width: 16, height: 16, format: "rgba8unorm" });
    const t3 = makeTilemap2d({ cols: 2, rows: 2, tileSize: 16, atlas: a3, tiles: new Uint16Array([1, 1, 1, 1]) });
    t3.attach(fakeGpuRenderer);
    t3.view.destroy();
    expect(a3.listeners("change").length).toBe(0);
    a3.destroy();
    t3.dispose();

    const previewSrc = readFileSync(resolve(import.meta.dir, "../src/cli/preview.ts"), "utf8");
    expect(previewSrc).toContain("view2d(kr.renderer)");
  });
});

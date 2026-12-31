import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { makeVfx } from "kairos/client/vfx";
import { makeNetClient, type NetClient } from "kairos/net/client";
import { makeDurableRoom, type DurableRoomSocket, type DurableRoomState, type DurableRoomStorage } from "kairos/net/do";
import { makeNetHost, type NetPeer, type NetSession } from "kairos/net/host";
import { serveLanRoom } from "kairos/net/lan";
import { makeLobby } from "kairos/net/lobby";
import { lit } from "kairos/protocol/ids";
import { Col, Component, Transform } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { System } from "kairos/sim/system";
import { makeWorld, type World } from "kairos/sim/world";
import { DataTexture, InstancedMesh, MeshBasicNodeMaterial, PerspectiveCamera, Scene } from "three/webgpu";
import { decodeWorldState, encodeNetMessage } from "../src/net/_codec.ts";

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

const VelComp = Component.define("DoVel", { vx: Col.f64, vz: Col.f64, mag: Col.f64, score: Col.f64 });
const DoStepSys = System.define({
  id: "v16.move",
  phase: 10,
  owns: [Transform.fields.x, Transform.fields.z, VelComp.fields.score],
  reads: [VelComp.fields.vx, VelComp.fields.vz],
  run(v): void {
    const q = v.query({ all: [Transform, VelComp] });
    const xs = v.write(Transform.fields.x);
    const zs = v.write(Transform.fields.z);
    const sc = v.write(VelComp.fields.score);
    const vx = v.read(VelComp.fields.vx);
    const vz = v.read(VelComp.fields.vz);
    for (let i = 0; i < q.count; i += 1) {
      const sl = q.slotAt(i);
      xs.set(sl, xs.get(sl) + vx.get(sl) * 0.2);
      zs.set(sl, zs.get(sl) + vz.get(sl) * 0.2);
      sc.set(sl, sc.get(sl) + 1);
    }
  },
});

const onlinePlugin = Plugin.make({
  id: "v16_online",
  tags: ["guard"],
  components: [VelComp],
  prefabs: [{ id: "actor", components: [{ component: VelComp, values: { vx: 0, vz: 0, mag: 0, score: 0 } }] }],
  inputs: {
    holds: [{ action: "hold_guard", tag: "guard" }],
    axes: [{ axisId: "move", x: VelComp.fields.vx, y: VelComp.fields.vz, magnitude: VelComp.fields.mag }],
  },
  systems: [DoStepSys],
});

const onlineSession: NetSession = {
  join(world, ctrl): void {
    const ent = world.spawnPrefab("actor", { x: ctrl * 2, y: 0, z: 0 });
    world.possess(ctrl, ent);
  },
  leave(world, ctrl): void {
    const ent = world.intents.possession.entityOf(ctrl);
    if (ent !== 0 && world.isAlive(ent)) world.despawn(ent);
  },
};

function makeOnlineWorld(seed = 55, fixedDt = 1 / 120): World {
  return makeWorld({ plugins: [onlinePlugin], seed, fixedDt });
}

interface PairedSocket extends DurableRoomSocket {
  readonly closedCodes: number[];
  readonly inbox: string[];
  onData: (data: string) => void;
}

function makeMemoryStorage(): DurableRoomStorage & { readonly map: Map<string, unknown>; alarmAt: number | undefined } {
  const map = new Map<string, unknown>();
  const box: DurableRoomStorage & { readonly map: Map<string, unknown>; alarmAt: number | undefined } = {
    map,
    alarmAt: undefined,
    get(key: string): Promise<unknown> { return Promise.resolve(map.get(key)); },
    put(key: string, value: unknown): Promise<void> { map.set(key, structuredClone(value)); return Promise.resolve(); },
    delete(key: string): Promise<boolean> { return Promise.resolve(map.delete(key)); },
    setAlarm(atMs: number): Promise<void> { box.alarmAt = atMs; return Promise.resolve(); },
  };
  return box;
}

function makeSocketPair(): readonly [PairedSocket, PairedSocket] {
  const aState = { readyState: 1 };
  const bState = { readyState: 1 };
  const a: PairedSocket = {
    get readyState(): number { return aState.readyState; },
    closedCodes: [],
    inbox: [],
    onData(): void {},
    send(data): void { if (bState.readyState === 1) { b.inbox.push(data); b.onData(data); } },
    close(code = 1000): void { aState.readyState = 3; a.closedCodes.push(code); bState.readyState = 3; },
  };
  const b: PairedSocket = {
    get readyState(): number { return bState.readyState; },
    closedCodes: [],
    inbox: [],
    onData(): void {},
    send(data): void { if (aState.readyState === 1) { a.inbox.push(data); a.onData(data); } },
    close(code = 1000): void { bState.readyState = 3; b.closedCodes.push(code); aState.readyState = 3; },
  };
  return [a, b];
}

function makeDoState(name: string, storage: DurableRoomStorage): DurableRoomState & { readonly sockets: DurableRoomSocket[] } {
  const sockets: DurableRoomSocket[] = [];
  return {
    id: { name },
    sockets,
    storage,
    acceptWebSocket(s): void { sockets.push(s); },
    getWebSockets(): ReadonlyArray<DurableRoomSocket> { return sockets.filter((s) => s.readyState !== 3); },
  };
}

describe("v0.16.0: Phase 3 Online Multiplayer (kairos/net/do, lobby, ping/pong RTT & VFX soft default)", () => {
  test("Isolation: ALL kairos/protocol/* and kairos/net/* modules load ZERO bytes of three or pixi.js", () => {
    const srcRoot = resolve(import.meta.dir, "../src");
    for (const rel of ["protocol/net.ts", "protocol/state.ts", "net/_apply.ts", "net/_codec.ts", "net/_pump.ts", "net/host.ts", "net/client.ts", "net/lan.ts", "net/do.ts", "net/lobby.ts"]) {
      const deps = walkStaticImports(join(srcRoot, rel));
      const leaked = Array.from(deps).filter((d) => d === "three" || d.startsWith("three/") || d === "pixi.js" || d.startsWith("pixi.js/"));
      expect(leaked).toEqual([]);
    }
  });

  test("RTT ping/pong: real localhost WebSocket measures client.rttMs > 0, enforces 1-in-flight/1Hz throttle, ping flood close 4004 & peerTimeoutTicks 4008", async () => {
    // 1. Unit checks: missing nowMs throws, unauthenticated ping closes 4003, >8 pings closes 4004, silent peer closes 4008
    const hw = makeOnlineWorld(9);
    const host = makeNetHost({ world: hw, session: onlineSession, build: "rtt-1", peerTimeoutTicks: 4 });
    const cw = makeOnlineWorld(9);
    const noClockClient = makeNetClient({ world: cw, session: onlineSession, build: "rtt-1", send(): void {} });
    expect(() => { noClockClient.ping(); }).toThrow(RangeError);

    const closedCodes: number[] = [];
    const badPeer: NetPeer = { send(): void {}, close(code): void { closedCodes.push(code ?? 0); } };
    host.receive(badPeer, encodeNetMessage({ t: "ping", ts: 10 }));
    expect(closedCodes).toEqual([4003]);

    // Authenticated flood (>8 pings before step) closes with 4004
    const floodCodes: number[] = [];
    const pongs: string[] = [];
    const floodPeer: NetPeer = { send(d): void { pongs.push(d); }, close(code): void { floodCodes.push(code ?? 0); } };
    host.receive(floodPeer, encodeNetMessage({ t: "hello", v: 2, build: "rtt-1", fingerprint: hw.fingerprint, fixedDt: hw.clock.fixedDt }));
    for (let i = 0; i < 9; i += 1) host.receive(floodPeer, encodeNetMessage({ t: "ping", ts: i }));
    expect(pongs.length).toBe(8);
    expect(floodCodes).toEqual([4004]);

    // Silent peer timeout closes with 4008 after peerTimeoutTicks
    const quietCodes: number[] = [];
    const quietPeer: NetPeer = { send(): void {}, close(code): void { quietCodes.push(code ?? 0); } };
    host.receive(quietPeer, encodeNetMessage({ t: "hello", v: 2, build: "rtt-1", fingerprint: hw.fingerprint, fixedDt: hw.clock.fixedDt }));
    for (let t = 0; t < 5; t += 1) host.step();
    expect(quietCodes).toEqual([4008]);
    host.closeAll();

    // 2. Real localhost WebSocket RTT measurement via serveLanRoom!
    const lanWorld = makeOnlineWorld(12, 1 / 120);
    const lanHost = makeNetHost({ world: lanWorld, session: onlineSession, build: "rtt-lan", hashEvery: 5 });
    const lan = serveLanRoom({ host: lanHost, hostname: "127.0.0.1", port: 0, fixedDtSec: 1 / 120 });
    const clientWorld = makeOnlineWorld(12, 1 / 120);
    try {
      const conn = await new Promise<{ readonly client: NetClient; readonly ws: WebSocket }>((ok, fail) => {
        const ws = new WebSocket(lan.url);
        const client = makeNetClient({
          world: clientWorld,
          session: onlineSession,
          build: "rtt-lan",
          nowMs: () => performance.now(),
          send: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); },
        });
        ws.addEventListener("open", () => { client.open(); ok({ client, ws }); }, { once: true });
        ws.addEventListener("message", (ev) => { if (typeof ev.data === "string") client.receive(ev.data); });
        ws.addEventListener("error", () => { fail(new Error("WebSocket error")); }, { once: true });
      });
      await pump(6, () => { conn.client.advance(); conn.client.ping(); });
      expect(conn.client.status).toBe("ready");
      expect(conn.client.rttMs).toBeGreaterThan(0);
      expect(conn.client.rttMs).toBeLessThan(200);
      conn.ws.close();
    } finally {
      lan.stop();
    }
  });

  test("makeDurableRoom full hibernation + instance destruction + wake-up lifecycle: exact StateHash restored, onPeers reported & alarm() cleanup", async () => {
    const storage = makeMemoryStorage();
    const peerReports: Array<{ readonly code: string; readonly peers: number }> = [];
    const errors: unknown[] = [];
    const createdPairs: Array<readonly [PairedSocket, PairedSocket]> = [];

    const GameRoom = makeDurableRoom<{ readonly tag: string }>({
      world: () => makeOnlineWorld(77, 1 / 120),
      session: onlineSession,
      build: "do-1",
      maxPeers: 4,
      checkpointSec: 0.25,
      retainMs: 60_000,
      peerTimeoutSec: 30,
      onPeers: (_env, code, peers) => { peerReports.push({ code, peers }); return Promise.resolve(); },
      onError: (err) => { errors.push(err); },
      createPair: () => {
        const pair = makeSocketPair();
        createdPairs.push(pair);
        return pair;
      },
    });

    const upgradeReq = { headers: { get: (n: string) => (n.toLowerCase() === "upgrade" ? "websocket" : null) } };
    const plainReq = { headers: { get: () => null } };

    // === INSTANCE 1: 2 clients join, play >= 60 ticks, then leave -> DO hibernates & saves WorldState ===
    const state1 = makeDoState("ABC234", storage);
    const room1 = new GameRoom(state1, { tag: "env1" });
    expect((await room1.fetch(plainReq)).status).toBe(426);

    const connectClient = async (room: InstanceType<typeof GameRoom>, world: World) => {
      const idx = createdPairs.length;
      const res = await room.fetch(upgradeReq);
      expect(res.status).toBe(101);
      const pair = createdPairs[idx];
      if (pair === undefined) throw new Error("missing pair");
      const [clientSock, serverSock] = pair;
      const client = makeNetClient({
        world,
        session: onlineSession,
        build: "do-1",
        nowMs: () => performance.now(),
        send: (d) => { room.webSocketMessage(serverSock, d); },
      });
      clientSock.onData = (d) => { client.receive(d); };
      client.open();
      return { client, clientSock, serverSock };
    };

    const w1 = makeOnlineWorld(77, 1 / 120);
    const w2 = makeOnlineWorld(77, 1 / 120);
    const c1 = await connectClient(room1, w1);
    const c2 = await connectClient(room1, w2);
    c1.client.submit({ kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 });
    c2.client.submit({ kind: "discrete", actions: lit(["hold_guard"]), pressed: true });

    // Let DO timer run > 60 ticks!
    await pump(55, () => { c1.client.advance(); c2.client.advance(); });
    expect(w1.clock.tick).toBeGreaterThanOrEqual(60);
    expect(w1.snapshot().stateHash).toBe(w2.snapshot().stateHash);

    // Both clients disconnect -> DO drains leaves, stops timer, saves WorldState to storage!
    room1.webSocketClose(c1.serverSock);
    room1.webSocketClose(c2.serverSock);
    expect(c1.serverSock.closedCodes).toContain(1000);
    await waitMs(40);
    expect(storage.map.has("kairos.world")).toBe(true);
    expect(storage.alarmAt).toBeDefined();
    expect(peerReports.some((r) => r.code === "ABC234" && r.peers === 2)).toBe(true);
    expect(peerReports.some((r) => r.code === "ABC234" && r.peers === 0)).toBe(true);

    // Record exact saved WorldState hash before destroying DO Instance 1!
    const savedBeforeSleep = decodeWorldState(storage.map.get("kairos.world"));
    const verifyWorld = makeOnlineWorld(1, 1 / 120);
    verifyWorld.restore(savedBeforeSleep);
    expect(verifyWorld.snapshot().stateHash).toBe(savedBeforeSleep.hash);
    expect(verifyWorld.entityCount).toBe(0); // zero ghosts saved!

    // === INSTANCE 2: Brand-new DO constructed from scratch over the same storage (simulates real CF eviction & wake!) ===
    const state2 = makeDoState("ABC234", storage);
    const room2 = new GameRoom(state2, { tag: "env2" });
    const w3 = makeOnlineWorld(1, 1 / 120);
    const c3 = await connectClient(room2, w3);
    // Capture c3's welcome state directly before stepping to prove bit-exact StateHash restored across DO destruction!
    const c3WelcomeHash = { value: 0 };
    const origOnData = c3.clientSock.onData;
    c3.clientSock.onData = (d) => {
      const parsed: unknown = JSON.parse(d);
      if (typeof parsed === "object" && parsed !== null && "t" in parsed && parsed.t === "welcome" && "state" in parsed) {
        c3WelcomeHash.value = decodeWorldState(parsed.state).hash;
      }
      origOnData(d);
    };
    await pump(10, () => { c3.client.advance(); });
    expect(c3.client.status).toBe("ready");
    expect(c3WelcomeHash.value).toBe(savedBeforeSleep.hash);
    expect(w3.clock.tick).toBeGreaterThan(savedBeforeSleep.clock.tick);
    expect(w3.entityCount).toBe(1); // zero ghost entities from c1 & c2!

    // alarm() while active MUST re-arm (NOT delete saved world!)
    const prevAlarm = storage.alarmAt ?? 0;
    await waitMs(5);
    await room2.alarm();
    expect(storage.map.has("kairos.world")).toBe(true);
    expect((storage.alarmAt ?? 0) >= prevAlarm).toBe(true);

    // Disconnect Client 3 -> idle -> alarm() deletes saved world cleanly!
    room2.webSocketClose(c3.serverSock);
    await waitMs(40);
    await room2.alarm();
    expect(storage.map.has("kairos.world")).toBe(false);
    expect(errors).toEqual([]);
  });

  test("makeLobby: 6-char readable codes, listRooms/findRoom/touch/quickJoin reservation, pruneExpired & save/restore", () => {
    const clock = { ms: 1_000, rng: 100 };
    const nextBits = (): number => { clock.rng = (clock.rng * 1664525 + 1013904223) >>> 0; return clock.rng; };
    const lobby = makeLobby({ maxPlayers: 3, nowMs: () => clock.ms, randomU32: nextBits, liveMs: 90_000, ttlMs: 300_000 });

    const rA = lobby.createRoom({ name: "  Vale\u0007 Co-op  " });
    const rB = lobby.createRoom({ name: "Nautilus" });
    const rPriv = lobby.createRoom({ name: "Secret", open: false });

    expect(rA.name).toBe("Vale Co-op");
    expect(rA.code).toMatch(/^[2-9A-HJ-NP-Z]{6}$/u); // omits 0/O/1/I
    expect(lobby.listRooms().map((r) => r.code)).toEqual([rA.code, rB.code]); // hides private
    expect(lobby.findRoom(rPriv.code.toLowerCase())?.name).toBe("Secret");

    // quickJoin picks fullest open room with space & reserves seats across concurrent calls!
    lobby.touch(rB.code, 2);
    expect(lobby.quickJoin()?.code).toBe(rB.code); // rB goes 2 -> 3 (now full!)
    expect(lobby.quickJoin()?.code).toBe(rA.code); // next caller spills to rA (0 -> 1)!
    expect(lobby.quickJoin()?.code).toBe(rA.code); // rA 1 -> 2
    expect(lobby.quickJoin()?.code).toBe(rA.code); // rA 2 -> 3 (all full!)
    expect(lobby.quickJoin()).toBeUndefined();

    // Aging past liveMs hides from listRooms; never-touched rA expires at liveMs while touched rB stays findable until ttlMs!
    lobby.touch(rB.code, 2);
    clock.ms += 100_000;
    expect(lobby.listRooms()).toEqual([]);
    expect(lobby.findRoom(rA.code)).toBeUndefined(); // never-touched expires at liveMs (anti-flood!)
    expect(lobby.findRoom(rB.code)?.code).toBe(rB.code); // touched stays findable until ttlMs!

    // Save & restore into fresh Lobby instance!
    const restored = makeLobby({ maxPlayers: 3, nowMs: () => clock.ms, randomU32: nextBits, liveMs: 90_000, ttlMs: 300_000, saved: lobby.save() });
    expect(restored.findRoom(rB.code)?.code).toBe(rB.code);

    // Aging past ttlMs -> pruneExpired removes all stale entries!
    clock.ms += 250_000;
    expect(restored.pruneExpired()).toBe(3);
    expect(restored.findRoom(rB.code)).toBeUndefined();
  });

  test("vfx.ts default burst tex is 'soft', explicit tex:'quad' is untextured, warm() matches, and mesh rejects 'quad'", async () => {
    const scene = new Scene();
    const vfx = makeVfx({ scene, seed: 3 });

    // Default burst (no tex) -> uses built-in "soft" radial DataTexture (NOT untextured square!)
    vfx.play([{ kind: "burst", count: 4, speed: 2, life: 0.3, size: [0.3, 0.1], color: 0xffaa00 }], { x: 0, y: 0, z: 0 });
    const meshesAfterSoft = scene.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
    expect(meshesAfterSoft.length).toBe(1);
    const softMat = meshesAfterSoft[0]?.material;
    expect(softMat instanceof MeshBasicNodeMaterial && softMat.map !== null).toBe(true);

    // Explicit tex:"quad" -> creates a separate untextured square batch (map === null)!
    vfx.play([{ kind: "burst", count: 2, speed: 1, life: 0.2, size: [0.2, 0.1], color: 0xffffff, tex: "quad" }], { x: 1, y: 0, z: 0 });
    const meshesAfterQuad = scene.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
    expect(meshesAfterQuad.length).toBe(2);
    const quadMat = meshesAfterQuad[1]?.material;
    expect(quadMat instanceof MeshBasicNodeMaterial && quadMat.map === null).toBe(true);

    // warm() uses the exact same burstTex keys -> zero extra batches created!
    await vfx.warm({}, scene, new PerspectiveCamera(), [
      [{ kind: "burst", count: 1, speed: 1, life: 0.1, size: [0.2, 0.1], color: 0xff0000 }],
      [{ kind: "burst", count: 1, speed: 1, life: 0.1, size: [0.2, 0.1], color: 0xff0000, tex: "quad" }],
    ]);
    expect(scene.children.filter((c) => c instanceof InstancedMesh).length).toBe(2);

    // tex:"quad" on mesh op MUST still throw + custom texture key "quad" rejected!
    expect(() => {
      vfx.play([{ kind: "mesh", geo: "ring", radius: 1, grow: [1, 2], life: 0.2, color: 0xffffff, tex: "quad" }], { x: 0, y: 0, z: 0 });
    }).toThrow(RangeError);
    expect(() => makeVfx({ scene, textures: { quad: new DataTexture(new Uint8Array(4), 1, 1) } })).toThrow(RangeError);
    vfx.dispose();
  });

  test("v0.16.0 adversarial regressions (#1-#4 + dropped ping): helloTimeoutMs closes silent sockets, sync throw in onPeers never kills room, alarm() preserves world during arriving socket, checkpoint refreshes alarm & dropped ping recovers after 5s", async () => {
    const storage = makeMemoryStorage();
    const errors: unknown[] = [];
    const pairs: Array<readonly [PairedSocket, PairedSocket]> = [];
    const alarmCalls: number[] = [];
    const trackedStorage: DurableRoomStorage = {
      get: (k) => storage.get(k),
      put: (k, v, o) => storage.put(k, v, o),
      delete: (k) => storage.delete(k),
      setAlarm: (atMs, o) => { alarmCalls.push(atMs); return storage.setAlarm(atMs, o); },
    };
    const throwOnPeers = { armed: false };

    const HardenedRoom = makeDurableRoom<Record<string, never>>({
      world: () => makeOnlineWorld(88, 1 / 120),
      session: onlineSession,
      build: "hard-1",
      maxPeers: 2,
      checkpointSec: 1,
      retainMs: 30_000,
      helloTimeoutMs: 70,
      onPeers: () => { if (throwOnPeers.armed) throw new Error("sync_onPeers_boom"); },
      onError: (err) => { errors.push(err); },
      createPair: () => {
        const pair = makeSocketPair();
        pairs.push(pair);
        return pair;
      },
    });

    const upgradeReq = { headers: { get: (n: string) => (n.toLowerCase() === "upgrade" ? "websocket" : null) } };
    const st = makeDoState("DEF567", trackedStorage);
    const room = new HardenedRoom(st, {});

    // #1 & #3: Silent socket opens (no hello!), alarm() fires while open -> MUST NOT wipe saved world, then helloTimeoutMs closes silent socket with 4008!
    await storage.put("kairos.world", makeOnlineWorld(88, 1 / 120).save());
    expect((await room.fetch(upgradeReq)).status).toBe(101);
    const silentServer = pairs[0]?.[1];
    if (silentServer === undefined) throw new Error("missing silent socket");
    await room.alarm();
    expect(storage.map.has("kairos.world")).toBe(true); // #3: world preserved for arriving socket!
    await waitMs(95);
    expect(silentServer.closedCodes).toContain(4008); // #1: silent pre-hello socket timed out even with timer stopped!

    // #2: Synchronous throw inside onPeers MUST go to onError and NOT kill the live room or delete kairos.world!
    throwOnPeers.armed = true;
    const idx = pairs.length;
    expect((await room.fetch(upgradeReq)).status).toBe(101);
    const pair = pairs[idx];
    if (pair === undefined) throw new Error("missing pair");
    const [clientSock, serverSock] = pair;
    const cw = makeOnlineWorld(88, 1 / 120);
    const cl = makeNetClient({ world: cw, session: onlineSession, build: "hard-1", send: (d) => { room.webSocketMessage(serverSock, d); } });
    clientSock.onData = (d) => { cl.receive(d); };
    cl.open();
    await pump(8, () => { cl.advance(); });
    expect(cl.status).toBe("ready"); // room stayed alive despite sync throw in onPeers!
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(storage.map.has("kairos.world")).toBe(true);

    // #4: Checkpoint refreshes alarm via setAlarm(..., { allowUnconfirmed: true })!
    throwOnPeers.armed = false;
    const alarmsBefore = alarmCalls.length;
    await pump(95, () => { cl.advance(); }); // > 1s of ticks triggers checkpointSec: 1
    expect(alarmCalls.length).toBeGreaterThan(alarmsBefore);
    room.webSocketClose(serverSock);
    await waitMs(40);

    // Dropped/unanswered ping expires after 5s so client.ping() never wedges permanently!
    const fakeClock = { ms: 1000 };
    const sentPings: string[] = [];
    const dropClient = makeNetClient({
      world: makeOnlineWorld(1),
      session: onlineSession,
      build: "p",
      nowMs: () => fakeClock.ms,
      send: (d) => { if (d.includes('"ping"')) sentPings.push(d); },
    });
    dropClient.open();
    dropClient.ping(); // sent at 1000ms (never answered!)
    fakeClock.ms = 3000;
    dropClient.ping(); // still within 5000ms in-flight window -> suppressed
    expect(sentPings.length).toBe(1);
    fakeClock.ms = 6500;
    dropClient.ping(); // > 5000ms -> stale ping expired, fresh ping sent!
    expect(sentPings.length).toBe(2);
  });
});

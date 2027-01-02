import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  makeClient,
  makeDurableRoom,
  makeHost,
  makeRoomDirectory,
  makeViewClient,
  NetProjectionError,
  serveRoom,
  type DurableRoomSocket,
  type DurableRoomState,
  type NetPeer,
  type NetSession,
} from "kairos/net";
import { Col, defineComponent, defineEvent, definePlugin, defineSystem, makeWorld, simTick, type World } from "kairos/sim";

function makeNetWorld(seed = 1): World {
  const Counter = defineComponent("ctr", { ticks: Col.u32 });
  const sys = defineSystem({
    id: "inc",
    writes: [Counter.fields.ticks],
    run(v): void {
      const q = v.query({ all: [Counter] });
      const c = v.write(Counter.fields.ticks);
      for (let i = 0; i < q.count; i += 1) c.set(q.slotAt(i), c.get(q.slotAt(i)) + 1);
    },
  });
  return makeWorld({ seed, plugins: [definePlugin({ id: "net_p", components: [Counter], systems: [sys] })], schedule: [sys] });
}

function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const start = Date.now();
    const t = setInterval(() => {
      if (cond()) { clearInterval(t); resolvePromise(); return; }
      if (Date.now() - start >= timeoutMs) { clearInterval(t); rejectPromise(new Error("Timed out waiting for condition")); }
    }, 10);
  });
}

const makeInMemorySocket = (): DurableRoomSocket => ({ readyState: 1, send() {}, close() {} });

describe("kairos/net: makeHost, makeClient, RTT ping/pong, serveRoom LAN, makeDurableRoom & makeRoomDirectory", () => {
  test("Host <-> Client lockstep sync, RTT ping/pong, and auto-resync keep identical StateHash", () => {
    const session: NetSession = {
      join(w, ctrl) { const e = w.spawn(); w.possess(ctrl, e); },
      leave(w, ctrl) { const e = w.intents.possession.entityOf(ctrl); if (e !== 0) w.despawn(e); },
    };
    const hostW = makeNetWorld(9);
    const clientW = makeNetWorld(9);
    const host = makeHost({ world: hostW, session, build: "v0.19", hashEvery: 2 });

    let now = 100;
    const clientBox: { cur?: ReturnType<typeof makeClient> } = {};
    const peer: NetPeer = {
      send: (d) => { now += 12; clientBox.cur?.receive(d); },
      close: () => {},
    };
    const client = makeClient({
      world: clientW,
      session,
      build: "v0.19",
      nowMs: () => now,
      send: (d) => { host.receive(peer, d); },
    });
    clientBox.cur = client;

    client.open();
    client.ping();
    expect(client.rttMs).toBeGreaterThan(0);

    for (let i = 0; i < 6; i += 1) {
      host.step();
      client.advance();
    }
    expect(client.status).toBe("ready");
    expect(clientW.stateHash()).toBe(hostW.stateHash());
  });

  test("serveRoom LAN WebSocket server boots & shuts down cleanly", () => {
    const host = makeHost({ world: makeNetWorld(1), session: { join() {}, leave() {} }, build: "v0.19" });
    const srv = serveRoom({ host, port: 0, hostname: "127.0.0.1" });
    expect(srv.port).toBeGreaterThan(0);
    expect(srv.url).toContain("ws://127.0.0.1:");
    srv.stop();
  });

  test("makeDurableRoom WebSocket hibernation + makeRoomDirectory room codes & quickJoin", async () => {
    const sockets: DurableRoomSocket[] = [];
    const store = new Map<string, unknown>();
    const state: DurableRoomState = {
      id: { name: "ABC234" },
      acceptWebSocket: (s) => { sockets.push(s); },
      getWebSockets: () => sockets,
      storage: {
        get: async (k) => store.get(k),
        put: async (k, v) => { store.set(k, v); },
        delete: async (k) => store.delete(k),
        setAlarm: async () => {},
      },
    };
    const RoomClass = makeDurableRoom({
      world: () => makeNetWorld(3),
      session: { join() {}, leave() {} },
      build: "v0.19",
      onError: (e) => { throw e; },
      createPair: () => [makeInMemorySocket(), makeInMemorySocket()],
    });
    const room = new RoomClass(state, {});
    const res = await room.fetch({ headers: { get: (n) => (n.toLowerCase() === "upgrade" ? "websocket" : null) } });
    expect(res.status).toBe(101);
    expect(sockets.length).toBe(1);

    let t = 1000;
    let r = 0x55aa_1234;
    const dir = makeRoomDirectory({ maxPlayers: 4, nowMs: () => t, randomU32: () => { r = (r + 0x9e37_79b9) >>> 0; return r; } });
    const created = dir.createRoom({ name: "Squad A", open: true });
    expect(created.code.length).toBe(6);
    dir.touch(created.code, 2);
    t += 100;
    expect(dir.quickJoin()?.code).toBe(created.code);
  });

  test("seat-filtered view projection over real LAN WebSocket + Durable Object: zero secret leaks, filtered events, send-failure leave, reconnect & DO storage preservation", async () => {
    const Secret = defineComponent("secret", { code: Col.u32 });
    const PingEv = defineEvent("ping_ev", { owner: Col.u32, val: Col.u32 });
    const emitSys = defineSystem({
      id: "emit_sec",
      writes: [PingEv],
      reads: [Secret.fields.code],
      run(v): void {
        const q = v.query({ all: [Secret] });
        const codes = v.read(Secret.fields.code);
        for (let i = 0; i < q.count; i += 1) {
          v.emit(PingEv, { owner: q.entityAt(i), val: codes.get(q.slotAt(i)) });
        }
      },
    });
    const makeSecretWorld = (): World =>
      makeWorld({
        seed: 11,
        plugins: [definePlugin({ id: "sec_p", components: [Secret], events: [PingEv], systems: [emitSys] })],
        schedule: [emitSys],
      });

    const SECRET_BY_SEAT: Record<number, number> = { 1: 111_999, 2: 222_888 };
    const leavesSeen: number[] = [];
    const session: NetSession = {
      join(w, ctrl) {
        const e = w.spawn();
        w.attach(e, Secret);
        const s = w.slotOf(e);
        if (s !== undefined) w.write(Secret.fields.code).set(s, SECRET_BY_SEAT[ctrl] ?? 777);
        w.possess(ctrl, e);
      },
      leave(w, ctrl) {
        leavesSeen.push(ctrl);
        const e = w.intents.possession.entityOf(ctrl);
        if (e !== 0) w.despawn(e);
      },
    };

    const ViewSchema = Schema.Struct({ seat: Schema.Finite, mySecret: Schema.Finite, totalEntities: Schema.Finite });
    const EvSchema = Schema.Struct({ val: Schema.Finite });
    const decodeView = Schema.decodeUnknownSync(ViewSchema);
    const decodeEvent = Schema.decodeUnknownSync(EvSchema);

    // #2: onEvents without decodeEvent throws RangeError eagerly!
    expect(() => makeViewClient({ build: "v0.20", send() {}, decodeView, onEvents() {} })).toThrow(RangeError);

    // 1. Real LAN WebSocket server with two thin clients -> verify raw wire frames for Seat 1 NEVER contain Seat 2's secret!
    const hostW = makeSecretWorld();
    const host = makeHost({
      world: hostW,
      session,
      build: "v0.20",
      view: {
        project(w, seat) {
          const ent = w.entityOf(seat);
          return { seat, mySecret: ent === 0 ? 0 : w.get(ent, Secret.fields.code), totalEntities: w.entityCount };
        },
        events(w, seat) {
          const mine = w.entityOf(seat);
          const ev = w.events(PingEv);
          const out: Array<{ readonly val: number }> = [];
          for (let i = 0; i < ev.count; i += 1) {
            if (ev.get("owner", i) === mine) out.push({ val: ev.get("val", i) });
          }
          return out;
        },
      },
    });
    const srv = serveRoom({ host, port: 0, hostname: "127.0.0.1", fixedDtSec: 0.01 });
    const rawSeat1: string[] = [];
    const rawSeat2: string[] = [];
    const evSeat1: Array<{ readonly val: number }> = [];
    const evSeat2: Array<{ readonly val: number }> = [];

    const connectThin = (rawLog: string[], evLog: Array<{ readonly val: number }>): Promise<{ ws: WebSocket; client: ReturnType<typeof makeViewClient<Schema.Schema.Type<typeof ViewSchema>, Schema.Schema.Type<typeof EvSchema>>> }> =>
      new Promise((resolvePromise, rejectPromise) => {
        const ws = new WebSocket(srv.url);
        const client = makeViewClient({
          build: "v0.20",
          send: (d) => { ws.send(d); },
          decodeView,
          decodeEvent,
          onEvents: (evs) => { for (const e of evs) evLog.push(e); },
        });
        ws.addEventListener("open", () => { client.open(); resolvePromise({ ws, client }); });
        ws.addEventListener("message", (m) => {
          const str = typeof m.data === "string" ? m.data : "";
          rawLog.push(str);
          client.receive(str);
        });
        ws.addEventListener("error", (err) => { rejectPromise(err); });
      });

    try {
      const c1 = await connectThin(rawSeat1, evSeat1);
      const c2 = await connectThin(rawSeat2, evSeat2);
      await waitFor(() => c1.client.status === "ready" && c2.client.status === "ready" && evSeat1.length >= 2 && evSeat2.length >= 2);
      expect(c1.client.status).toBe("ready");
      expect(c2.client.status).toBe("ready");
      expect(c1.client.view?.mySecret).toBe(111_999);
      expect(c2.client.view?.mySecret).toBe(222_888);
      // MUST-FIX #1 regression: live ProjectWorldView.entityCount getter updates as seats spawn (not frozen at 0)!
      expect(c1.client.view?.totalEntities).toBe(2);
      expect(c2.client.view?.totalEntities).toBe(2);
      // Zero secret leaks in ANY raw WebSocket frame!
      expect(rawSeat1.length).toBeGreaterThan(0);
      expect(rawSeat2.length).toBeGreaterThan(0);
      for (const frame of rawSeat1) {
        expect(frame).not.toContain("222888");
        expect(frame).not.toContain('"ecs"');
        expect(frame).not.toContain('"hash"');
      }
      for (const frame of rawSeat2) {
        expect(frame).not.toContain("111999");
        expect(frame).not.toContain('"ecs"');
        expect(frame).not.toContain('"hash"');
      }
      expect(evSeat1.every((e) => e.val === 111_999)).toBe(true);
      expect(evSeat2.every((e) => e.val === 222_888)).toBe(true);

      // Reconnect test: re-opening client accepts a lower tick (simulates DO waking from an older checkpoint!)
      c1.client.open();
      c1.client.receive(JSON.stringify({ t: "view", controller: 1, tick: 0, view: { seat: 1, mySecret: 111_999, totalEntities: 2 } }));
      expect(c1.client.status).toBe("ready");
      expect(c1.client.tick).toBe(simTick(0));

      c1.ws.close();
      c2.ws.close();
    } finally {
      srv.stop();
    }

    // 2. Send failure during a projected step -> peer is dropped and session.leave fires on next tick (no ghost entity!)
    leavesSeen.length = 0;
    const hostFail = makeHost({
      world: makeSecretWorld(),
      session,
      build: "v0.20",
      view: { project: (w, seat) => ({ seat, n: w.entityCount }) },
    });
    const badPeer: NetPeer = {
      send: () => { throw new Error("socket closed"); },
      close: () => {},
    };
    hostFail.receive(badPeer, JSON.stringify({ t: "hello", v: 2, mode: "view", build: "v0.20" }));
    hostFail.step(); // joins seat 1, sends -> throws -> queues leave for seat 1!
    expect(hostFail.peerCount).toBe(0);
    expect(hostFail.idle).toBe(false); // pending leave remains!
    hostFail.step(); // processes leave cleanly!
    expect(leavesSeen).toEqual([1]);
    expect(hostFail.idle).toBe(true);

    // #3: non-JSON-serializable view (e.g. { toJSON() {} }) throws NetProjectionError!
    const badJsonHost = makeHost({
      world: makeSecretWorld(),
      session,
      build: "v0.20",
      view: { project: () => ({ toJSON(): undefined { return undefined; } }) },
    });
    badJsonHost.receive({ send() {}, close() {} }, JSON.stringify({ t: "hello", v: 2, mode: "view", build: "v0.20" }));
    expect(() => badJsonHost.step()).toThrow(NetProjectionError);

    // 3. Throwing `view.project` inside makeDurableRoom MUST NOT wipe saved World from DO storage!
    const doStore = new Map<string, unknown>();
    const preSaved = makeSecretWorld().save();
    doStore.set("kairos.world", preSaved);
    const doSockets: DurableRoomSocket[] = [];
    const doErrors: unknown[] = [];
    const doState: DurableRoomState = {
      id: { name: "SEC999" },
      acceptWebSocket: (s) => { doSockets.push(s); },
      getWebSockets: () => doSockets,
      storage: {
        get: async (k) => doStore.get(k),
        put: async (k, v) => { doStore.set(k, v); },
        delete: async (k) => doStore.delete(k),
        setAlarm: async () => {},
      },
    };
    const BoomRoom = makeDurableRoom({
      world: makeSecretWorld,
      session,
      build: "v0.20",
      view: { project: () => { throw new Error("ui_projection_bug"); } },
      onError: (e) => { doErrors.push(e); },
      createPair: () => [makeInMemorySocket(), makeInMemorySocket()],
    });
    const room = new BoomRoom(doState, {});
    await room.fetch({ headers: { get: (n) => (n.toLowerCase() === "upgrade" ? "websocket" : null) } });
    const srvSock = doSockets[0];
    if (srvSock !== undefined) {
      room.webSocketMessage(srvSock, JSON.stringify({ t: "hello", v: 2, mode: "view", build: "v0.20" }));
    }
    await waitFor(() => doErrors.length > 0, 1500);
    expect(doErrors.length).toBeGreaterThan(0);
    expect(doErrors[0]).toBeInstanceOf(NetProjectionError);
    // Authoritative saved World survived the projection error!
    expect(doStore.has("kairos.world")).toBe(true);
  });
});

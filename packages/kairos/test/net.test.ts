import { describe, expect, test } from "bun:test";
import {
  makeClient,
  makeDurableRoom,
  makeHost,
  makeRoomDirectory,
  serveRoom,
  type DurableRoomSocket,
  type DurableRoomState,
  type NetPeer,
  type NetSession,
} from "kairos/net";
import { Col, defineComponent, definePlugin, defineSystem, makeWorld, type World } from "kairos/sim";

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
});

import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { Container } from "pixi.js";
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene } from "three/webgpu";
import { makePresenter, type CueContext, type CueEmission } from "kairos/client";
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
import { makeRgbaTexture, makeStage as makeStage2d } from "kairos/pixi";
import {
  Col,
  Transform,
  compileProfile,
  controllerId,
  defineAction,
  defineComponent,
  defineEvent,
  definePlugin,
  defineSystem,
  entityId,
  makeWorld,
  simTick,
  type World,
} from "kairos/sim";
import { makeStage as makeStage3d } from "kairos/three";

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

  test("end-to-end thin client WITHOUT World: makeHost({ view }) + ProjectWorldView.actions (deeply immutable) -> makeViewClient -> makePresenter(CueEmission[]) -> makeStage (3D + 2D)", () => {
    const Dash = defineAction({
      id: "dash",
      duration: 6,
      params: { speed: 12 },
      windows: [{ key: "active", fromTick: 0, toTick: 5 }],
      effects: [{ op: "cue", cueId: "fx.dash" }],
    });
    const p = definePlugin({
      id: "act_p",
      actions: [Dash],
      cues: [{ on: "on_window", key: "active", cueId: "fx.dash" }],
    });
    const hostW = makeWorld({ seed: 5, plugins: [p] });

    const session: NetSession = {
      join(w, ctrl) {
        const e = w.spawn();
        const s = w.slotOf(e);
        if (s !== undefined) {
          w.write(Transform.fields.x).set(s, ctrl * 4);
          w.write(Transform.fields.z).set(s, 2);
        }
        w.possess(ctrl, e);
        w.tryStart(e, "dash");
      },
      leave(w, ctrl) {
        const e = w.intents.possession.entityOf(ctrl);
        if (e !== 0) w.despawn(e);
      },
    };

    const ActorSchema = Schema.Struct({
      id: Schema.Finite,
      asset: Schema.String,
      x: Schema.Finite,
      y: Schema.Finite,
      z: Schema.Finite,
      yaw: Schema.Finite,
      action: Schema.String,
      actionGen: Schema.Finite,
      localTick: Schema.Finite,
    });
    const ViewSchema = Schema.Struct({ actors: Schema.Array(ActorSchema) });
    const CueSchema = Schema.Struct({
      cueId: Schema.String,
      trigger: Schema.Literals(["on_window", "on_tag_enter", "on_contact", "on_event"]),
      payload: Schema.Struct({
        source: Schema.Finite,
        target: Schema.optional(Schema.Finite),
        point: Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite }),
        normal: Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite }),
        key: Schema.String,
        tick: Schema.Finite,
      }),
    });

    let actionImmutableVerified = false;
    const host = makeHost({
      world: hostW,
      session,
      build: "v0.20.1",
      view: {
        project(w, seat) {
          const ent = w.entityOf(seat);
          if (ent === 0) return { actors: [] };
          const def = w.actions.activeDef(ent);
          // Prove runtime read-only actions facade, frozen ProjectWorldView & deeply frozen ActionDef!
          expect("start" in w.actions).toBe(false);
          expect("cancel" in w.actions).toBe(false);
          expect("advance" in w.actions).toBe(false);
          expect(Object.isFrozen(w)).toBe(true);
          expect(Object.isFrozen(def)).toBe(true);
          expect(Object.isFrozen(def?.params)).toBe(true);
          expect(Object.isFrozen(def?.windows)).toBe(true);
          actionImmutableVerified = true;
          return {
            actors: [{
              id: ent,
              asset: "hero",
              x: w.get(ent, Transform.fields.x),
              y: w.get(ent, Transform.fields.y),
              z: w.get(ent, Transform.fields.z),
              yaw: w.get(ent, Transform.fields.yaw),
              action: w.actions.activeAction(ent) ?? "",
              actionGen: w.actions.activeGen(ent),
              localTick: w.actions.localTick(ent) ?? 0,
            }],
          };
        },
        events(w) {
          const out: CueEmission[] = [];
          for (let i = 0; i < w.cues.count; i += 1) out.push(w.cues.read(i));
          return out;
        },
      },
    });

    // Client creates ZERO World! Only makeViewClient + makePresenter + makeStage (3D & 2D)!
    const scene3d = new Scene();
    const stage3d = makeStage3d({
      scene: scene3d,
      assets: [{ id: "hero", instances: 4 }],
      builders: { hero: () => new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0xffffff })) },
    });
    const root2d = new Container();
    const tex2d = makeRgbaTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const stage2d = makeStage2d({
      root: root2d,
      plane: "xz",
      pixelsPerMeter: 32,
      assets: [{ id: "hero", texture: tex2d }],
    });

    const cueTicks: number[] = [];
    const presenter = makePresenter({
      handlers: {
        ...stage3d.cues,
        flash2d: stage2d.cues.flash,
        record: (_spec: { readonly tag: string }, ctx: CueContext) => { cueTicks.push(ctx.tick); },
      },
      cues: {
        "fx.dash": [
          { kind: "flash", on: "source", color: 0xffaa00, intensity: 1.5 },
          { kind: "flash2d", on: "source", color: 0xffaa00, durationSec: 0.1 },
          { kind: "record", tag: "dash" },
        ],
      },
    });

    const decView = Schema.decodeUnknownSync(ViewSchema);
    const decCue = Schema.decodeUnknownSync(CueSchema);
    const thinBox: { cur?: ReturnType<typeof makeViewClient<Schema.Schema.Type<typeof ViewSchema>, CueEmission>> } = {};
    const peer: NetPeer = { send: (d) => { thinBox.cur?.receive(d); }, close: () => {} };
    const thin = makeViewClient({
      build: "v0.20.1",
      send: (d) => { host.receive(peer, d); },
      decodeView: decView,
      decodeEvent: (raw): CueEmission => {
        const d = decCue(raw);
        return {
          cueId: d.cueId,
          trigger: d.trigger,
          payload: {
            source: d.payload.source === 0 ? 0 : entityId(d.payload.source),
            ...(d.payload.target === undefined ? {} : { target: entityId(d.payload.target) }),
            point: d.payload.point,
            normal: d.payload.normal,
            key: d.payload.key,
            tick: simTick(d.payload.tick),
          },
        };
      },
      onView(v) {
        stage3d.capture();
        stage2d.capture();
        const actors3d = v.actors.map((a) => ({ id: entityId(a.id), asset: a.asset, x: a.x, y: a.y, z: a.z, yaw: a.yaw, tint: 0x88ccff }));
        const actors2d = v.actors.map((a) => ({ id: entityId(a.id), asset: a.asset, x: a.x, y: a.y, z: a.z, yaw: a.yaw, tint: 0x88ccff }));
        stage3d.projectActors(actors3d, 1, 1 / 60);
        stage2d.projectActors(actors2d, 1);
      },
      onEvents(cues) {
        presenter.present(cues);
      },
    });
    thinBox.cur = thin;

    thin.open();
    host.step();
    expect(actionImmutableVerified).toBe(true);
    expect(thin.status).toBe("ready");
    expect(thin.view?.actors[0]?.action).toBe("dash");
    expect(thin.view?.actors[0]?.actionGen).toBeGreaterThan(0);
    expect(stage3d.size).toBe(1);
    expect(stage2d.size).toBe(1);
    expect(cueTicks).toEqual([0]); // payload.tick (0) preserved even though post-step host tick is 1!

    // Move hero on server & step -> verify thin client updates smoothly with zero World!
    const ent = thin.controller === 0 ? 0 : hostW.intents.possession.entityOf(thin.controller);
    const s = ent === 0 ? undefined : hostW.slotOf(ent);
    if (s !== undefined) hostW.write(Transform.fields.x).set(s, 10);
    host.step();
    if (ent !== 0) expect(stage2d.sprite(ent)?.position.x).toBeCloseTo(320, 4);

    stage3d.dispose();
    stage2d.dispose();
    tex2d.destroy(true);

    // P1 #1 & v0.20.2 regressions: FieldHandles are frozen at birth so compiled actions preserve exact `===` identity,
    // while forged mutable handles are cloned+frozen without mutating the caller's object!
    const Meter = defineComponent("meter", { val: Col.f64 });
    expect(Object.isFrozen(Meter.fields.val)).toBe(true);
    const actWithField = defineAction({
      id: "charge",
      duration: 4,
      gate: { fields: [{ field: Meter.fields.val, min: 0 }] },
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
      effects: [{ op: "add", target: "source", field: Meter.fields.val, value: 1 }],
    });
    const prof = compileProfile([actWithField], []);
    const compiledCharge = prof.action("charge");
    const ef0 = compiledCharge.effects[0];
    expect(ef0?.op === "add" && ef0.field === Meter.fields.val).toBe(true);
    expect(compiledCharge.gate?.fields?.[0]?.field).toBe(Meter.fields.val);
    expect(Object.isFrozen(ef0)).toBe(true);
    const forgedHandle = { ...Meter.fields.val };
    const profForged = compileProfile([defineAction({ id: "forged", duration: 2, windows: [], effects: [{ op: "add", target: "source", field: forgedHandle, value: 1 }] })], []);
    expect(Object.isFrozen(forgedHandle)).toBe(false);
    const forgedEf = profForged.action("forged").effects[0];
    expect(forgedEf?.op === "add" && Object.isFrozen(forgedEf.field)).toBe(true);
    const pw = makeWorld({ seed: 1, plugins: [definePlugin({ id: "mp", components: [Meter], tags: ["buff"], actions: [actWithField], profiles: [prof] })] });
    const pe = pw.spawn();
    const profWithTag = compileProfile([actWithField], [], { tags: ["buff"] });
    pw.setProfile(pe, profWithTag);
    const hashBeforeBadProfile = pw.stateHash();
    // Spread, Object.create inherited-symbol fake, and plugin-registered spread all rejected BEFORE mutating previous tags/stateHash!
    expect(() => pw.setProfile(pe, { ...prof })).toThrow(/compileProfile/u);
    const protoFake: typeof prof = Object.freeze(Object.create(prof, { has: { value: () => false } }));
    expect(() => pw.setProfile(pe, protoFake)).toThrow(/compileProfile/u);
    expect(pw.tags.has(pe, "buff")).toBe(true);
    expect(pw.stateHash()).toBe(hashBeforeBadProfile);
    expect(() => makeWorld({ seed: 1, plugins: [definePlugin({ id: "bad_reg", components: [Meter], actions: [actWithField], profiles: [{ ...prof }] })] })).toThrow(/compileProfile/u);
    pw.setProfile(pe, prof);
  });

  test("v0.20.5 regression: makeHost preserves pre-existing AI/NPC possessions & makeDurableRoom reclaims ONLY orphaned network seats on wake-up", async () => {
    const aiCtrl1 = controllerId(10);
    const aiCtrl2 = controllerId(11);
    const leftCtrls: number[] = [];
    const session: NetSession = {
      join(w, ctrl) { const e = w.spawn(); w.possess(ctrl, e); },
      leave(w, ctrl) {
        leftCtrls.push(ctrl);
        const e = w.intents.possession.entityOf(ctrl);
        if (e !== 0) w.despawn(e);
      },
    };

    // (a) makeHost over a World with pre-existing AI possessions NEVER kills AI controllers!
    const wHost = makeWorld({ seed: 42 });
    const mob1 = wHost.spawn();
    const mob2 = wHost.spawn();
    wHost.possess(aiCtrl1, mob1);
    wHost.possess(aiCtrl2, mob2);

    const host = makeHost({ world: wHost, session, build: "v0.20.5", view: { project: (w, seat) => ({ seat, n: w.entityCount }) } });
    expect(host.idle).toBe(true);
    const p1: NetPeer = { send() {}, close() {} };
    host.receive(p1, JSON.stringify({ t: "hello", v: 2, mode: "view", build: "v0.20.5" }));
    host.step();
    // Network seat allocates past max existing controller (12), and BOTH AI mobs stay alive & possessed!
    expect(host.controllers).toEqual([controllerId(12)]);
    expect(host.seatedControllers).toEqual([controllerId(12)]);
    expect(wHost.isAlive(mob1)).toBe(true);
    expect(wHost.isAlive(mob2)).toBe(true);
    expect(wHost.intents.possession.entityOf(aiCtrl1)).toBe(mob1);
    expect(wHost.intents.possession.entityOf(aiCtrl2)).toBe(mob2);
    expect(leftCtrls).toEqual([]);

    host.disconnect(p1);
    expect(host.seatedControllers).toEqual([controllerId(12)]);
    host.step();
    expect(leftCtrls).toEqual([12]);
    expect(host.seatedControllers).toEqual([]);
    expect(wHost.isAlive(mob1)).toBe(true);
    expect(wHost.isAlive(mob2)).toBe(true);

    // (b) makeDurableRoom wake-up reclaims ONLY saved network seats ("kairos.seats"), leaving AI possessions intact!
    leftCtrls.length = 0;
    const savedW = makeWorld({ seed: 99 });
    const aiBoss = savedW.spawn();
    const aiBossCtrl = controllerId(5);
    savedW.possess(aiBossCtrl, aiBoss);
    const oldNetPlayer = savedW.spawn();
    const oldNetCtrl = controllerId(6);
    savedW.possess(oldNetCtrl, oldNetPlayer);

    const doStore = new Map<string, unknown>();
    doStore.set("kairos.world", savedW.save());
    doStore.set("kairos.seats", [oldNetCtrl]);

    const doSockets: DurableRoomSocket[] = [];
    const doState: DurableRoomState = {
      id: { name: "WAKE01" },
      acceptWebSocket: (s) => { doSockets.push(s); },
      getWebSockets: () => doSockets,
      storage: {
        get: async (k) => doStore.get(k),
        put: async (k, v) => { doStore.set(k, v); },
        delete: async (k) => doStore.delete(k),
        setAlarm: async () => {},
      },
    };
    let bossAliveAfterWake = false;
    let oldPlayerAliveAfterWake = true;
    const RoomClass = makeDurableRoom({
      world: () => makeWorld({ seed: 99 }),
      session,
      build: "v0.20.5",
      view: {
        project(w, seat) {
          bossAliveAfterWake = w.isAlive(aiBoss) && w.entityOf(aiBossCtrl) === aiBoss;
          oldPlayerAliveAfterWake = w.isAlive(oldNetPlayer);
          return { seat };
        },
      },
      onError: (e) => { throw e; },
      createPair: () => [makeInMemorySocket(), makeInMemorySocket()],
    });
    const room = new RoomClass(doState, {});
    await room.fetch({ headers: { get: (n) => (n.toLowerCase() === "upgrade" ? "websocket" : null) } });
    const sock = doSockets[0];
    if (sock !== undefined) {
      room.webSocketMessage(sock, JSON.stringify({ t: "hello", v: 2, mode: "view", build: "v0.20.5" }));
    }
    await waitFor(() => leftCtrls.length > 0, 2000);
    // Cleanly close socket so DO timer stops before test ends!
    if (sock !== undefined) room.webSocketClose(sock);
    await waitFor(() => leftCtrls.length >= 2, 2000);

    // ONLY orphaned network seat 6 (and then the newly joined seat 7) left — NEVER AI boss 5!
    expect(leftCtrls).toEqual([6, 7]);
    expect(bossAliveAfterWake).toBe(true);
    expect(oldPlayerAliveAfterWake).toBe(false);
    expect(doStore.get("kairos.seats")).toEqual([]);
  });
});

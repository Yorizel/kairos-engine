---
name: kairos-net
description: Build deterministic Co-op LAN and online multiplayer sessions with `kairos/net` (`makeHost`, `makeClient`, `makeViewClient`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`) in lockstep OR seat-filtered authoritative view projection mode with zero Three.js or PixiJS dependency.
---

# Kairos Net — Deterministic LAN & Online Multiplayer (`kairos/net`)

## Entrypoint Map
- `kairos/net`: `NET_PROTOCOL_VERSION`, `makeHost`, `makeClient`, `makeViewClient`, `NetProjectionError`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`, `type ProjectWorldView` — transport-agnostic lockstep OR seat-filtered authoritative view sync (`0` Three.js, `0` PixiJS).

## Architecture
- **Lockstep mode (default, `view` omitted):** `makeHost` runs the authoritative `World`, stamps incoming client intents, broadcasts `bundle` messages, and periodically verifies post-step `StateHash`. `makeClient` applies `welcome` snapshots (`world.restore()`), advances lockstep bundles, measures RTT via `ping()`/`pong`, and auto-resyncs on hash drift.
- **Seat-filtered authoritative projection mode (`makeHost({ view: { project, events? } })` + `makeViewClient`):** for hidden-information games (card hands/decks, RTS fog-of-war, secret inventories). The server runs the authoritative `World` and sends each seat ONLY its filtered view & filtered events over the wire — **NEVER `world.save()`, `hash`, or other seats' intents**. `makeViewClient` requires zero `World` / `WorldStateSchema`, validates incoming views with caller `decodeView` (e.g. `Schema.decodeUnknownSync(...)`), and delivers all tick events via `onEvents`. Always validate intent targets inside the authoritative sim (monotonic `EntityId`s reveal spawn counts if exposed directly).
- **Same host runs everywhere:** locally via `serveRoom` (Bun WebSocket LAN), or online via `makeDurableRoom` + `makeRoomDirectory` (Cloudflare Durable Objects — see `kairos-deploy`; `NetProjectionError` never wipes saved DO Worlds).

## Headless Lockstep + Seat-Filtered Thin-Client Verification
```ts
import { Schema } from "effect";
import { makeClient, makeHost, makeRoomDirectory, makeViewClient, type NetPeer, type NetSession } from "kairos/net";
import { Col, defineComponent, definePlugin, makeWorld } from "kairos/sim";

export function verifyNetHeadless(): void {
  const Secret = defineComponent("secret", { code: Col.u32 });
  const makeNetW = () => makeWorld({ seed: 7, plugins: [definePlugin({ id: "sec", components: [Secret] })] });
  const session: NetSession = {
    join(world, controller) {
      const e = world.spawn();
      world.attach(e, Secret);
      const s = world.slotOf(e);
      if (s !== undefined) world.write(Secret.fields.code).set(s, controller * 1000 + 42);
      world.possess(controller, e);
    },
    leave(world, controller) {
      const e = world.intents.possession.entityOf(controller);
      if (e !== 0) world.despawn(e);
    },
  };

  // 1. Lockstep mode
  const hostWorld = makeNetW();
  const clientWorld = makeNetW();
  const host = makeHost({ world: hostWorld, session, build: "v0.20" });
  const clientBox: { cur?: ReturnType<typeof makeClient> } = {};
  const peer: NetPeer = { send: (data) => { clientBox.cur?.receive(data); }, close: () => {} };
  const client = makeClient({ world: clientWorld, session, build: "v0.20", send: (data) => { host.receive(peer, data); } });
  clientBox.cur = client;
  client.open();
  host.step();
  client.advance();
  if (clientWorld.stateHash() !== hostWorld.stateHash()) throw new Error("Host/client StateHash diverged");

  // 2. Seat-filtered authoritative view projection mode (thin client, zero hidden state leaks!)
  const ViewSchema = Schema.Struct({ seat: Schema.Finite, secret: Schema.Finite });
  const viewHost = makeHost({
    world: makeNetW(),
    session,
    build: "v0.20",
    view: {
      project: (w, seat) => {
        const e = w.entityOf(seat);
        return { seat, secret: e === 0 ? 0 : w.get(e, Secret.fields.code) };
      },
    },
  });
  const thinBox: { cur?: ReturnType<typeof makeViewClient<Schema.Schema.Type<typeof ViewSchema>>> } = {};
  const viewPeer: NetPeer = { send: (data) => { thinBox.cur?.receive(data); }, close: () => {} };
  const thin = makeViewClient({
    build: "v0.20",
    decodeView: Schema.decodeUnknownSync(ViewSchema),
    send: (data) => { viewHost.receive(viewPeer, data); },
  });
  thinBox.cur = thin;
  thin.open();
  viewHost.step();
  if (thin.status !== "ready" || thin.view?.secret !== 1042) throw new Error("Expected projected seat view");

  let now = 1000;
  let rng = 0x1234_5678;
  const dir = makeRoomDirectory({
    maxPlayers: 4,
    nowMs: () => now,
    randomU32: () => { rng = (rng + 0x9e37_79b9) >>> 0; return rng; },
  });
  const room = dir.createRoom({ name: "Co-op 1", open: true });
  dir.touch(room.code, 1);
  now += 500;
  if (dir.findRoom(room.code)?.players !== 1) throw new Error("Expected 1 seated player in room directory");
}
```

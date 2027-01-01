---
name: kairos-net
description: Build deterministic Co-op LAN and online multiplayer sessions with `kairos/net` (`makeHost`, `makeClient`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`) over `world.save()`/`world.restore()` with zero Three.js or PixiJS dependency.
---

# Kairos Net — Deterministic LAN & Online Multiplayer (`kairos/net`)

## Entrypoint Map
- `kairos/net`: `NET_PROTOCOL_VERSION`, `makeHost`, `makeClient`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory` — transport-agnostic lockstep/snapshot sync (`0` Three.js, `0` PixiJS).

## Architecture
- **1 authoritative simulation:** `makeHost` runs the authoritative `World`, stamps incoming client intents, broadcasts `bundle` messages, and periodically verifies post-step `StateHash`.
- **1 client driver:** `makeClient` applies `welcome` snapshots (`world.restore()`), advances lockstep bundles, measures RTT via `ping()`/`pong`, and auto-resyncs on hash drift.
- **Same host runs everywhere:** locally via `serveRoom` (Bun WebSocket LAN), or online via `makeDurableRoom` + `makeRoomDirectory` (Cloudflare Durable Objects — see `kairos-deploy`).

## Headless In-Memory Host ↔ Client + Room Directory Verification
```ts
import { makeClient, makeHost, makeRoomDirectory, type NetPeer, type NetSession } from "kairos/net";
import { makeWorld } from "kairos/sim";

export function verifyNetHeadless(): void {
  const session: NetSession = {
    join(world, controller) {
      const e = world.spawn();
      world.possess(controller, e);
    },
    leave(world, controller) {
      const e = world.intents.possession.entityOf(controller);
      if (e !== 0) world.despawn(e);
    },
  };

  const hostWorld = makeWorld({ seed: 7 });
  const clientWorld = makeWorld({ seed: 7 });
  const host = makeHost({ world: hostWorld, session, build: "v0.19" });

  const clientBox: { cur?: ReturnType<typeof makeClient> } = {};
  const peer: NetPeer = {
    send: (data) => { clientBox.cur?.receive(data); },
    close: () => {},
  };
  const client = makeClient({
    world: clientWorld,
    session,
    build: "v0.19",
    send: (data) => { host.receive(peer, data); },
  });
  clientBox.cur = client;

  client.open();
  host.step();
  client.advance();
  if (clientWorld.stateHash() !== hostWorld.stateHash()) throw new Error("Host/client StateHash diverged");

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
